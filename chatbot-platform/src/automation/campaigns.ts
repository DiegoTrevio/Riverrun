import { messageQuota } from '../billing/limits.js';
import { logEvent } from '../logs.js';
import type { ChatService } from '../service.js';
import * as astore from './store.js';
import { query, queryOne, withTransaction } from '../db.js';
import { addDays, localParts, nextOpen, zonedToUtc } from './time.js';
import type { OutboundResult } from './outbound.js';
import { OwnershipLost } from '../engine/coordination.js';
import * as store from '../store/index.js';
import { emailCampaignProblem, emailDailyCap } from '../channels/email-campaign.js';

type Campaign = astore.Campaign;

/** Campañas: envío programado a un segmento, espaciado para no parecer spam (y no arriesgar el número). */
export class Campaigns {
  constructor(private chat: ChatService) {}

  /** Programa (o inicia ya) una campaña. */
  async launch(campaignId: string) {
    const c = await astore.getCampaign(campaignId);
    if (!c) throw new Error('Campaña no encontrada');
    if (!['draft', 'scheduled'].includes(c.status)) throw new Error('La campaña ya se envió o se canceló');
    if (c.kind === 'sequence') {
      const seq = c.sequence_id ? await astore.getSequence(c.sequence_id) : null;
      if (!seq || seq.account_id !== c.account_id) throw new Error('El flujo de la campaña ya no existe');
      if (!seq.active) throw new Error(`El flujo "${seq.name}" está desactivado: actívalo antes de enviarlo`);
    } else if (!c.message.trim() && !c.image_id) throw new Error('La campaña no tiene mensaje');
    const channel = await store.getChannel(c.channel_id);
    if (channel?.type === 'email') {
      const problem = emailCampaignProblem(channel, c);
      if (problem) throw new Error(problem);
      for (const extra of c.channel_ids ?? []) {
        const ch = await store.getChannel(extra);
        const p = ch ? emailCampaignProblem(ch, c) : 'Uno de los canales adicionales ya no existe.';
        if (p) throw new Error(p);
      }
    }
    if (c.scheduled_at && new Date(c.scheduled_at).getTime() > Date.now() + 30_000) {
      await astore.setCampaignStatus(c.id, 'scheduled');
      await astore.scheduleJob({ account_id: c.account_id, type: 'campaign_start', payload: { campaign_id: c.id }, run_at: new Date(c.scheduled_at), dedupe_key: `campaign:${c.id}` });
      return { status: 'scheduled' as const };
    }
    return this.start(c.id);
  }

  /** Arma la lista de destinatarios y programa cada envío a ritmo constante. */
  async start(campaignId: string) {
    const c = await astore.getCampaign(campaignId);
    if (!c || !['draft', 'scheduled'].includes(c.status)) return { status: c?.status ?? 'cancelled' };
    // Se reclama de forma atómica: dos clics (o un reintento) no programan dos veces cada mensaje.
    const claimed = await queryOne<{ id: string }>(`UPDATE campaigns SET status = 'sending' WHERE id = $1 AND status IN ('draft', 'scheduled') RETURNING id`, [c.id]);
    if (!claimed) return { status: 'sending' };
    try {
      return await this.startClaimed(c);
    } catch (e) {
      // Si se canceló mientras se armaba, se queda cancelada.
      await query(`UPDATE campaigns SET status = 'draft', updated_at = now() WHERE id = $1 AND status = 'sending'`, [c.id]);
      throw e;
    }
  }

  /** Una campaña programada no pudo salir a su hora (cupo del plan, canal, flujo apagado): se avisa; quedó en borrador. */
  async startFailed(campaignId: string, error: string) {
    const c = await astore.getCampaign(campaignId);
    if (!c || !['draft', 'scheduled'].includes(c.status)) return;
    await astore.setCampaignStatus(c.id, 'draft');
    await this.chat.automator.alertTeam(c.account_id, {
      title: '⚠️ Una campaña programada no salió', roles: ['admin'], kind: 'alert', link: `#/automation/campaigns/${c.id}`,
      body: `La campaña "${c.name}" no se envió a su hora y quedó en borrador${error ? `: ${error.slice(0, 300)}` : ''}`,
    });
  }

  private async startClaimed(c: Campaign) {
    const settingsNow = await astore.getSettings(c.account_id);
    const audience = await astore.campaignAudience(c, 100000, { requireConsent: settingsNow.consent.require_for_campaigns });
    const quota = await messageQuota(c.account_id);
    // Un flujo son tantos mensajes por persona como pasos tiene.
    const perPerson = c.kind === 'sequence' && c.sequence_id ? ((await astore.getSequence(c.sequence_id))?.steps.length ?? 1) : 1;
    if (quota.remaining !== null && audience.length * perPerson > quota.remaining) {
      throw new Error(`Tu plan permite ${quota.remaining.toLocaleString('es-MX')} mensajes más este mes y esta campaña son ${(audience.length * perPerson).toLocaleString('es-MX')} (${audience.length.toLocaleString('es-MX')} destinatarios${perPerson > 1 ? ` × ${perPerson} mensajes del flujo` : ''}). Reduce el segmento o cambia de plan.`);
    }
    const gapMs = Math.ceil(60_000 / Math.max(1, c.rate_per_minute));
    const settings = await astore.getSettings(c.account_id);
    const tz = settings.timezone;
    // Por correo, el tope del día es el del calentamiento del dominio (sube con los días en que ya se envió).
    const channel = await store.getChannel(c.channel_id);
    const isEmail = channel?.type === 'email';
    const numberCap = settings.sending.daily_cap_per_number;
    const cap = isEmail ? Math.min(numberCap || Infinity, await emailDailyCap(c.account_id)) : numberCap;
    // Cada número lleva su propio ritmo (con varios números la campaña termina antes sin acelerar ninguno) y, si hay tope
    // diario, lo que no cabe hoy pasa al día siguiente. Los ya enviados hoy por otras campañas cuentan para el tope, y
    // cada persona de un flujo cuenta como todos sus mensajes (con un tope de 100 y un flujo de 4, 25 personas por día).
    const nextFree = new Map<string, Date>();
    const used = new Map<string, number>();
    const plan: { conversation_id: string; at: Date }[] = [];
    if (cap) {
      const midnight = zonedToUtc(localParts(new Date(), tz).date, '00:00', tz);
      for (const r of await astore.campaignSentSince(c.account_id, midnight)) used.set(`${r.channel_id}|${localParts(new Date(), tz).date}`, r.n);
    }
    for (const r of audience) {
      let at = nextFree.get(r.channel_id) ?? new Date();
      for (let guard = 0; guard < 400; guard++) {
        if (c.business_hours_only) at = nextOpen(settings.business_hours, settings.holidays, at, tz);
        if (!cap) break;
        const day = localParts(at, tz).date;
        const key = `${r.channel_id}|${day}`;
        const today = used.get(key) ?? 0;
        // Un flujo más largo que el tope entra solo en un día vacío (una persona ese día).
        if (today >= cap || (today > 0 && today + perPerson > cap)) {
          at = zonedToUtc(addDays(day, 1), '00:00', tz);
          continue;
        }
        used.set(key, today + perPerson);
        break;
      }
      plan.push({ conversation_id: r.conversation_id, at });
      nextFree.set(r.channel_id, new Date(at.getTime() + gapMs));
    }
    // Destinatarios y envíos en lotes y en una sola transacción: o queda toda la campaña programada o nada (y vuelve a
    // borrador). Cada envío lleva su llave: un reintento no programa dos veces a la misma persona.
    const live = await withTransaction(async (db) => {
      // Armar la lista puede tardar: si alguien la canceló mientras tanto, no se anota ningún envío.
      const now = await db.query(`SELECT 1 FROM campaigns WHERE id = $1 AND status = 'sending' FOR UPDATE`, [c.id]);
      if (!now.rowCount) return false;
      for (let i = 0; i < plan.length; i += 1000) {
        const part = plan.slice(i, i + 1000);
        const convs = part.map((p) => p.conversation_id);
        await db.query(`INSERT INTO campaign_recipients (campaign_id, conversation_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`, [c.id, convs]);
        await db.query(
          `INSERT INTO jobs (account_id, type, payload, run_at, dedupe_key)
           SELECT $1, 'campaign_send', jsonb_build_object('campaign_id', $2::text, 'conversation_id', conv), at, 'campaign_send:' || $2 || ':' || conv
           FROM unnest($3::text[], $4::timestamptz[]) AS t(conv, at)
           ON CONFLICT (dedupe_key) WHERE status = 'pending' AND dedupe_key IS NOT NULL
           DO UPDATE SET run_at = EXCLUDED.run_at, payload = EXCLUDED.payload`,
          [c.account_id, c.id, convs, part.map((p) => p.at)],
        );
      }
      return true;
    });
    if (!live) return { status: 'cancelled' as const, recipients: 0 };
    await astore.campaignStats(c.id);
    if (!audience.length) await astore.setCampaignStatus(c.id, 'sent');
    await logEvent({ level: 'info', source: 'engine', message: `Campaña "${c.name}" iniciada: ${audience.length} destinatarios`, accountId: c.account_id, channelId: c.channel_id });
    return { status: audience.length ? ('sending' as const) : ('sent' as const), recipients: audience.length };
  }

  async sendOne(payload: { campaign_id: string; conversation_id: string }, job: { attempts: number; last_error?: string } = { attempts: 1 }) {
    const c = await astore.getCampaign(payload.campaign_id);
    if (!c || c.status !== 'sending') return;
    // Un destinatario se envía una sola vez aunque haya tareas duplicadas. En un reintento, el «enviando» lo dejó un
    // proceso que se cayó antes de mandar algo (si ya había mandado, la tarea no se repite): se vuelve a tomar. Si el
    // intento anterior se cortó por tardar, su envío puede seguir vivo: no se manda otro.
    const retry = job.attempts > 1;
    const slow = !!job.last_error?.startsWith('job_timeout');
    const mine = await queryOne(`UPDATE campaign_recipients SET reason = 'enviando' WHERE campaign_id = $1 AND conversation_id = $2 AND status = 'pending' AND (reason = '' OR $3) RETURNING 1`, [c.id, payload.conversation_id, retry && !slow]);
    if (!mine) return retry ? this.sendFailed(payload) : undefined;
    const r = await this.deliver(c, payload.conversation_id).catch(async (e) => {
      // Se suelta para que el reintento de la tarea la tome (si alcanzó a salir algo, la tarea ya no se repite).
      await query(`UPDATE campaign_recipients SET reason = '' WHERE campaign_id = $1 AND conversation_id = $2 AND status = 'pending'`, [c.id, payload.conversation_id]);
      throw e;
    });
    await this.settle(c, payload.conversation_id, r.sent ? 'sent' : 'skipped', r.sent ? '' : r.reason);
  }

  /** No se pudo enviar y ya no se va a reintentar: consta como fallido y la campaña puede terminar. */
  async sendFailed(payload: { campaign_id: string; conversation_id: string }) {
    const c = await astore.getCampaign(payload.campaign_id);
    if (c?.status === 'sending') await this.settle(c, payload.conversation_id, 'failed', 'no se pudo confirmar el envío');
  }

  private async deliver(c: Campaign, conversationId: string): Promise<OutboundResult> {
    const isEmail = (await store.getChannel(c.channel_id))?.type === 'email';
    return c.kind === 'sequence' ? await this.startFlow(c, conversationId) : this.chat.outbound.send(conversationId, {
      text: c.message,
      imageId: c.image_id ?? undefined,
      source: 'campaign',
      // Una promoción no interrumpe una conversación que está atendiendo una persona.
      meta: { campaign_id: c.id },
      flowStep: c.flow_step,
      waTemplate: c.wa_template,
      email: isEmail ? { subject: c.subject } : undefined,
    });
  }

  /** Anota cómo le fue a una persona y, si era la última pendiente, cierra la campaña. */
  private async settle(c: Campaign, conversationId: string, outcome: 'sent' | 'skipped' | 'failed', reason: string) {
    const marked = await queryOne(
      `UPDATE campaign_recipients SET status = $3, reason = $4, sent_at = CASE WHEN $3 = 'sent' THEN now() ELSE NULL END
       WHERE campaign_id = $1 AND conversation_id = $2 AND (status = 'pending' OR $3 = 'sent') RETURNING 1`,
      [c.id, conversationId, outcome, reason],
    );
    if (!marked) return;
    // Se suma este envío a las estadísticas sin recontar toda la campaña. El contador puede quedar alto (un destinatario
    // que se borró, un proceso que se cayó entre los dos pasos): lo que decide si terminó es que no quede nadie pendiente.
    const pending = await astore.bumpCampaignStats(c.id, outcome);
    const done = pending === 0 || !(await queryOne(`SELECT 1 FROM campaign_recipients WHERE campaign_id = $1 AND status = 'pending' LIMIT 1`, [c.id]));
    const stats = done ? await astore.campaignStats(c.id) : null;
    if (stats && !stats.pending) {
      // Una que se canceló con un envío en camino sigue cancelada.
      if (!(await queryOne(`UPDATE campaigns SET status = 'sent', updated_at = now() WHERE id = $1 AND status = 'sending' RETURNING 1`, [c.id]))) return;
      await logEvent({ level: 'info', source: 'engine', message: `Campaña "${c.name}" terminada: ${stats.sent} enviados, ${stats.skipped} omitidos${stats.failed ? `, ${stats.failed} fallidos` : ''}`, accountId: c.account_id });
    }
  }

  /**
   * Flujo enviado a un grupo: la persona entra al flujo y su primer paso sale ya; los siguientes, a su hora y espaciados
   * por número al ritmo de la campaña.
   */
  private async startFlow(c: Campaign, conversationId: string): Promise<OutboundResult> {
    if (!c.sequence_id) return { sent: false, reason: 'el flujo de la campaña ya no existe' };
    let r: OutboundResult;
    try {
      const e = await this.chat.automator.enroll(c.sequence_id, conversationId, `campaña "${c.name}"`, { campaignId: c.id, paceMs: Math.ceil(60_000 / Math.max(1, c.rate_per_minute)), now: true });
      if (!e) return { sent: false, reason: 'ya estaba en este flujo' };
      r = 'result' in e ? e.result : { sent: true };
    } catch (err: any) {
      if (err instanceof OwnershipLost) throw err;
      r = { sent: false, reason: err?.message ?? String(err) };
    }
    // Si su primer mensaje no salió, la persona queda fuera del flujo (no lo recibe más tarde sin que conste).
    if (!r.sent) await query(`UPDATE sequence_enrollments SET status = 'stopped', stop_reason = $3, finished_at = now() WHERE campaign_id = $1 AND conversation_id = $2 AND status = 'active'`, [c.id, conversationId, r.reason.slice(0, 300)]);
    return r;
  }

  async cancel(campaignId: string) {
    const c = await astore.getCampaign(campaignId);
    if (!c || (['sent', 'cancelled'].includes(c.status) && c.kind !== 'sequence')) return;
    // Un flujo enviado a un grupo se detiene para todos, aunque la campaña ya haya terminado de inscribir.
    const flows = await query<{ id: string }>(`UPDATE sequence_enrollments SET status = 'stopped', stop_reason = 'campaña cancelada', finished_at = now() WHERE campaign_id = $1 AND status = 'active' RETURNING id`, [c.id]);
    for (const e of flows) await astore.cancelJobs('enrollment_id', e.id);
    // Una campaña de flujo ya enviada sigue como enviada: solo se detienen sus flujos.
    if (c.status === 'cancelled' || c.status === 'sent') return;
    await astore.setCampaignStatus(c.id, 'cancelled');
    await astore.cancelJobs('campaign_id', c.id);
    await query(`UPDATE campaign_recipients SET status = 'skipped', reason = 'campaña cancelada' WHERE campaign_id = $1 AND status = 'pending'`, [c.id]);
    await astore.campaignStats(c.id);
  }
}
