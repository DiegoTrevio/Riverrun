import { config } from '../config.js';
import { tick } from '../watchdog.js';
import { query, queryOne, withTransaction } from '../db.js';
import { logEvent } from '../logs.js';
import type { InboundMessage } from '../channels/types.js';
import type { Channel } from '../types.js';
import * as store from '../store/index.js';
import { maskSensitive } from './safety.js';
import { deepClean } from './text.js';
import { coordinated, DeliveryUncertain,detached } from './coordination.js';

/** Espera del reintento cuando la misma persona ya tiene otro mensaje detrás. */
const FOLLOWED_RETRY_MS=5000;

/** The HTTP acknowledgement follows this commit, never an unpersisted background promise. */
export class InboundQueue {
  private stopped=false;
  private timer?:NodeJS.Timeout;
  /** Clientes que se reciben a la vez: un audio lento de uno no hace esperar a los demás. */
  private lanes=new Set<Promise<void>>();
  /** Clientes (canal y persona) con una recepción en curso: los mensajes de una misma persona van en orden. */
  private busy=new Set<string>();
  private controls?:Promise<void>;
  private hints=new Set<number>();
  /** Llegó otra recepción mientras se procesaban las anteriores: se repasa al terminar, sin esperar al siguiente sondeo. */
  private again=false;
  constructor(private receive:(channel:Channel,msg:InboundMessage)=>Promise<unknown>,private failed:(channel:Channel)=>Promise<void>) {
    if(config.queue.role!=='http') {
      this.timer=setInterval(()=>this.wake(),config.queue.pollMs);this.timer.unref();
    }
  }
  async accept(channel:Channel,messages:InboundMessage[]) {
    if(this.stopped) throw new Error('La recepción está cerrada');
    const accepted=await withTransaction(async client=>{
      const inserted:{id:number;msg:InboundMessage}[]=[];
      for(const msg of messages) {
        const payload=deepClean({...msg,text:maskSensitive(msg.text),...(msg.quoted?{quoted:{...msg.quoted,text:maskSensitive(msg.quoted.text??'')}}:{})});
        const rows=(await client.query(`INSERT INTO inbound_receipts(channel_id,external_id,message_id,from_me,payload) VALUES($1,$2,$3,$4,$5)
          ON CONFLICT DO NOTHING RETURNING id`,[channel.id,msg.externalId,msg.messageId,msg.fromMe,JSON.stringify(payload)])).rows;
        inserted.push(...rows.map(r=>({id:r.id,msg})));
      }
      return inserted;
    });
    accepted.forEach(({id})=>this.hints.add(id));
    for(const {id,msg} of accepted) if(!msg.fromMe) await this.hurry(channel.id,msg.externalId,id);
    if(config.queue.role!=='http') setImmediate(()=>this.wake());
    return accepted.length;
  }
  /** La persona volvió a escribir: lo suyo que aguardaba un reintento se intenta ya, para que lo nuevo no espere de más.
   *  El último intento conserva su espera: insistir no agota los reintentos. Si esto falla, el mensaje ya quedó guardado. */
  private async hurry(channelId:string,externalId:string,id:number) {
    await query(`UPDATE inbound_receipts SET run_at=now() WHERE channel_id=$1 AND external_id=$2 AND NOT from_me
      AND id<$3 AND state='pending' AND run_at>now() AND attempts<$4`,[channelId,externalId,id,config.queue.attempts-1])
      .catch(e=>console.warn('[inbox] El reintento anterior conserva su espera:',String(e?.message??e).slice(0,200)));
  }
  private wake() {
    if(this.stopped) return;
    if(!this.controls) this.controls=detached(()=>this.runControls()).catch(()=>console.warn('[inbox] Control conservado para recuperación.')).finally(()=>{this.controls=undefined;});
    if(this.lanes.size>=config.queue.concurrency) {this.again=true;return;}
    const lane=detached(()=>this.runLane()).catch(()=>console.warn('[inbox] Recepciones conservadas; PostgreSQL no disponible.')).finally(()=>{this.lanes.delete(lane);if(this.again) {this.again=false;this.wake();}});
    this.lanes.add(lane);
  }
  /** Una línea de recepción: toma a la siguiente persona que nadie atiende hasta que no quede ninguna. */
  private async runLane() {
    // Lo que no se pudo tomar (otro proceso lo tiene o no hay lugar) espera a la siguiente vuelta.
    const skipped=new Set<string>();
    while(!this.stopped) {
      const taken=[...this.busy,...skipped];
      // Un mensaje espera a los anteriores de la misma persona, también si uno falló y aguarda su reintento.
      const row=await queryOne(`SELECT * FROM inbound_receipts r WHERE ((state='pending' AND run_at<=now()) OR (state='running' AND lease_until<now())) AND NOT from_me
        AND channel_id::text||':'||external_id<>ALL($1::text[])
        AND NOT EXISTS(SELECT 1 FROM inbound_receipts e WHERE e.channel_id=r.channel_id AND e.external_id=r.external_id AND NOT e.from_me AND e.id<r.id AND e.state IN ('pending','running'))
        ORDER BY id LIMIT 1`,[taken]);
      tick('inbox');
      if(!row||this.stopped) return;
      const person=`${row.channel_id}:${row.external_id}`;
      if(this.busy.has(person)) continue;
      this.busy.add(person);
      try {if(!await this.runRow(row)) skipped.add(person);} finally {this.busy.delete(person);}
    }
  }
  /** Lo que escribe el negocio desde su teléfono: va aparte y primero, para detener al asistente cuanto antes. */
  private async runControls() {
    if(this.stopped) return;
    const rows=await query(`SELECT * FROM inbound_receipts WHERE ((state='pending' AND run_at<=now()) OR (state='running' AND lease_until<now())) AND from_me ORDER BY id LIMIT 10`);
    tick('inbox');
    for(const row of rows) {
      tick('inbox');
      if(this.stopped) break;
      await this.runRow(row);
    }
  }
  private async runRow(row:any):Promise<boolean> {
    let missing=false;
    const r=await coordinated(`${row.from_me?'control':'inbound'}:${row.channel_id}:${row.external_id}`,`receipt:${row.id}`,async()=>{
      const receipt=await queryOne(`UPDATE inbound_receipts r SET state='running',lease_until=now()+interval '5 minutes',attempts=r.attempts+1
        FROM (SELECT state FROM inbound_receipts WHERE id=$1) o
        WHERE r.id=$1 AND ((r.state='pending' AND r.run_at<=now()) OR (r.state='running' AND r.lease_until<now())) RETURNING r.*,o.state='running' AS recovered`,[row.id]);
      if(!receipt) return;
      const channel=await store.getChannel(row.channel_id);
      if(!channel) {missing=true;return;}
      // Cada vez que se toma cuenta como intento, también si se retomó porque el proceso murió con ella en curso: una
      // recepción que tumba el proceso no se retoma para siempre.
      if(receipt.recovered&&receipt.attempts>config.queue.attempts) {
        await query(`UPDATE inbound_receipts SET state='dead',reason='recovered_too_often',lease_until=NULL WHERE id=$1`,[row.id]);
        await logEvent({level:'error',source:'system',message:'inbound_receipt_dead',accountId:channel.account_id,channelId:channel.id,details:{receipt_id:row.id,reason:'recovered_too_often',attempts:receipt.attempts}}).catch(()=>undefined);
        this.hints.delete(row.id);await this.failed(channel);
        return;
      }
      try {
        const prior=await queryOne(`SELECT m.meta FROM messages m JOIN conversations c ON c.id=m.conversation_id JOIN contacts ct ON ct.id=c.contact_id
          WHERE c.channel_id=$1 AND ct.external_id=$2 AND m.external_message_id=$3`,[channel.id,row.external_id,row.message_id]);
        if(prior?.meta?.receipt_ready===false) throw new DeliveryUncertain();
        await this.receive(channel,receipt.payload);
        await query(`UPDATE inbound_receipts SET state='done',payload='{}',lease_until=NULL,reason=NULL WHERE id=$1`,[row.id]);
        this.hints.delete(row.id);
      } catch(e:any) {
        if(!(e instanceof DeliveryUncertain)) await logEvent({level:'error',source:'system',message:'inbound_receipt_failed',accountId:channel.account_id,channelId:channel.id,details:{receipt_id:row.id,error:String(e?.message??e).slice(0,500)}}).catch(()=>undefined);
        const dead=e instanceof DeliveryUncertain||receipt.attempts>=config.queue.attempts;
        const delay=Math.min(config.queue.maxRetryMs,config.queue.retryMs*2**(receipt.attempts-1));
        // Con otro mensaje de la persona detrás se reintenta pronto; el último intento conserva la espera completa.
        const followedDelay=receipt.attempts<config.queue.attempts-1?Math.min(delay,FOLLOWED_RETRY_MS):delay;
        await query(`UPDATE inbound_receipts r SET state=$2,reason=$3,lease_until=NULL,run_at=now()+interval '1 millisecond'*CASE WHEN EXISTS(SELECT 1 FROM inbound_receipts n
          WHERE n.channel_id=r.channel_id AND n.external_id=r.external_id AND n.from_me=r.from_me AND n.id>r.id AND n.state='pending') THEN $5::float8 ELSE $4::float8 END WHERE r.id=$1`,
          [row.id,dead?'dead':'pending',e instanceof DeliveryUncertain?'receipt_interrupted':'receipt_processing',delay,followedDelay]);
        if(dead) {this.hints.delete(row.id);await this.failed(channel);}
      }
    },!row.from_me);
    return r.acquired&&!missing;
  }
  async stop() {this.stopped=true;clearInterval(this.timer);await Promise.allSettled([...this.lanes,this.controls]);this.hints.clear();}
  get size() {return this.hints.size+this.lanes.size+(this.controls?1:0);}
}
