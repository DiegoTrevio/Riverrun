import crypto from 'node:crypto';
import { assertWithinLimit } from '../billing/limits.js';
import { isMetaPaymentError, META_WHATSAPP_BILLING } from '../billing/whatsapp-meta.js';
import { notifyUsers } from '../automation/store.js';
import { config } from '../config.js';
import { query, queryOne } from '../db.js';
import { recordConnectionState } from '../lifecycle.js';
import { logEvent } from '../logs.js';
import { countHit } from '../identity/rate-limit.js';
import * as store from '../store/index.js';
import type { Channel } from '../types.js';
import { eventAccountId, eventProfileId, networkOf } from './zernio.js';
import { handleTemplateStatus } from './zernio-templates.js';
import { trimSocialOverLimit } from './zernio-connect.js';
import { handleCommentEvent, handleReviewEvent } from '../social/engagement.js';
import { handlePostEvent } from '../social/posts.js';
import { notifyDown } from '../social/health.js';

/**
 * Eventos del webhook único de Zernio. Cada evento se guarda una sola vez por su id: Zernio reintenta hasta 7 veces con
 * el mismo id y un evento capturado no se puede volver a meter (la firma no lleva hora). Los mensajes se guardan al
 * momento (solo escriben en la base); lo demás (conexión, entregado, leído, fallido) va a una cola que se procesa
 * después, para responder a Zernio en menos de 5 s.
 */

/** Más viejo que esto no se acepta (y los ids se conservan este tiempo). */
export const EVENT_RETENTION_DAYS = 35;
const MESSAGE_EVENTS = new Set(['message.received', 'message.sent']);
const QUEUED_EVENTS = new Set([
  'account.connected', 'account.disconnected', 'message.failed', 'message.delivered', 'message.read', 'whatsapp.template.status_updated',
  'comment.received', 'review.new', 'review.updated',
  'post.scheduled', 'post.published', 'post.failed', 'post.partial', 'post.cancelled', 'post.platform.published', 'post.platform.failed', 'post.platform.deleted',
]);
const MAX_ATTEMPTS = 6;

/**
 * Id del evento: la huella del cuerpo firmado. La cabecera con el id no va firmada: con ella, el mismo evento repetido con
 * otro id en la cabecera se procesaba otra vez. Los reintentos de Zernio mandan el mismo cuerpo (misma huella).
 */
export function eventIdOf(_headers: Record<string, unknown>, body: any, rawBody?: Buffer): string {
  return `sha256:${crypto.createHash('sha256').update(rawBody ?? JSON.stringify(body ?? {})).digest('hex')}`;
}

/** Hora del evento según Zernio (null si no la trae). */
function eventTime(body: any): number | null {
  const t = Date.parse(String(body?.timestamp ?? body?.createdAt ?? body?.message?.sentAt ?? ''));
  return Number.isNaN(t) ? null : t;
}

/** Canales del evento: los de la cuenta de Zernio y, si el evento dice su perfil, solo los de ese perfil. */
export async function channelsForEvent(body: any): Promise<{ channels: Channel[]; otherProfile: boolean }> {
  const accountId = eventAccountId(body);
  if (!accountId) return { channels: [], otherProfile: false };
  const found = await query<{ id: string; profile: string }>(`SELECT id, coalesce(config->>'profile_id', '') AS profile FROM channels WHERE type = 'zernio' AND config->>'account_id' = $1`, [accountId]);
  const profile = eventProfileId(body);
  const rows = profile ? found.filter((r) => !r.profile || r.profile === profile) : found;
  const channels = (await Promise.all(rows.map((r) => store.getChannel(r.id)))).filter((c): c is Channel => !!c);
  return { channels, otherProfile: found.length > 0 && rows.length === 0 };
}

/** Negocio dueño del evento: por su canal, por la cuenta conectada o por el perfil de Zernio. */
async function tenantOf(body: any, channels: Channel[]): Promise<string | null> {
  if (channels[0]) return channels[0].account_id;
  const byAccount = await queryOne<{ account_id: string }>(`SELECT account_id FROM social_accounts WHERE zernio_account_id = $1`, [eventAccountId(body)]);
  if (byAccount) return byAccount.account_id;
  const profile = eventProfileId(body);
  if (!profile) return null;
  const byProfile = await queryOne<{ account_id: string }>(
    `SELECT account_id FROM zernio_profiles WHERE profile_id = $1 UNION SELECT id FROM accounts WHERE zernio_profile_id = $1 LIMIT 1`, [profile]);
  return byProfile?.account_id ?? null;
}

const seen = async (eventId: string) => !!(await queryOne(`SELECT 1 FROM zernio_events WHERE event_id = $1`, [eventId]));
const record = (eventId: string, body: any, accountId: string | null, state: 'pending' | 'done' | 'ignored', reason: string | null = null) =>
  query(`INSERT INTO zernio_events (event_id, event, zernio_account_id, account_id, payload, state, reason) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
    [eventId, String(body?.event ?? '').slice(0, 80), eventAccountId(body).slice(0, 200), accountId, JSON.stringify(state === 'pending' ? body : {}), state, reason]);

/**
 * Recibe un evento ya firmado. `deliverMessage` guarda los mensajes del canal (solo escribe en la base). Devuelve el
 * código HTTP para Zernio: si algo falla lanza el error y la ruta responde 503 (Zernio reintenta con el mismo id).
 */
export async function receiveZernioEvent(
  req: { headers: Record<string, unknown>; body: any; rawBody?: Buffer },
  deliverMessage: (channel: Channel) => Promise<void>,
  wake: () => void,
): Promise<number> {
  const body = req.body;
  const eventId = eventIdOf(req.headers, body, req.rawBody);
  if (await seen(eventId)) return 200;
  const event = String(body?.event ?? '');
  const at = eventTime(body);
  if (at !== null && Date.now() - at > EVENT_RETENTION_DAYS * 86400_000) {
    await logEvent({ level: 'warn', source: 'webhook', message: `Conexión: evento ${event} de hace más de ${EVENT_RETENTION_DAYS} días; se ignora (posible repetición)` });
    return 200;
  }
  const { channels, otherProfile } = await channelsForEvent(body);
  if (otherProfile) {
    await logEvent({ level: 'warn', source: 'webhook', message: `Conexión: evento ${event} de otro perfil (${eventProfileId(body)}) para la cuenta ${eventAccountId(body)}; se ignora` });
    await record(eventId, body, null, 'ignored', 'other_profile');
    return 200;
  }
  if (MESSAGE_EVENTS.has(event)) {
    if (!channels.length) {
      await logEvent({ level: 'info', source: 'webhook', message: `Conexión: evento ${event} de una cuenta sin canal (${eventAccountId(body)})` });
      await record(eventId, body, await tenantOf(body, channels), 'ignored', 'no_channel');
      return 200;
    }
    // Primero se guardan los mensajes; el id del evento se anota después (si falla, Zernio reintenta y la recepción
    // tampoco se duplica: inbound_receipts es único por mensaje).
    for (const channel of channels) await deliverMessage(channel);
    await record(eventId, body, channels[0].account_id, 'done');
    return 200;
  }
  if (!QUEUED_EVENTS.has(event)) {
    await record(eventId, body, await tenantOf(body, channels), 'ignored', 'unhandled');
    return 200;
  }
  await record(eventId, body, await tenantOf(body, channels), 'pending');
  wake();
  return 200;
}

/* ------------------------------ Lo que se procesa después ------------------------------ */

/** Conectada o desconectada. Una cuenta conectada fuera del panel (en Zernio) se adopta si su perfil es de un negocio. */
async function handleAccount(body: any, connected: boolean) {
  const { channels } = await channelsForEvent(body);
  const zid = eventAccountId(body);
  for (const ch of channels) {
    await recordConnectionState(ch, connected ? 'open' : 'close');
    const why = !connected && body?.account?.reason ? `: ${String(body.account.reason).slice(0, 200)}` : '';
    await logEvent({ level: connected ? 'info' : 'warn', source: 'channel', message: connected ? 'Conexión: la cuenta quedó conectada' : `Conexión: la cuenta se desconectó${why}; hay que volver a conectarla`, accountId: ch.account_id, channelId: ch.id });
  }
  const updated = await query<{ id: string; account_id: string; platform: string; username: string; display_name: string }>(
    `UPDATE social_accounts SET status = $2, updated_at = now(),
        down_since = CASE WHEN $2 = 'active' THEN NULL WHEN status = 'needs_reconnect' THEN coalesce(down_since, now()) ELSE now() END,
        down_notified_at = CASE WHEN $2 = 'active' THEN NULL ELSE down_notified_at END,
        health = CASE WHEN $2 = 'active' AND status <> 'active' THEN '{}'::jsonb ELSE health END
      WHERE zernio_account_id = $1 RETURNING id, account_id, platform, username, display_name`, [zid, connected ? 'active' : 'needs_reconnect']);
  // Una red sin canal de mensajes (LinkedIn, Google…) no tiene quién avise de su desconexión: se avisa aquí (una vez).
  if (!connected && !channels.length && updated.length) await notifyDown(updated[0].account_id, updated);
  if (!connected || updated.length || channels.length) return;
  const tenant = await tenantOf(body, channels);
  const platform = String(body?.account?.platform ?? '');
  if (!tenant || !networkOf(platform)) {
    await logEvent({ level: 'info', source: 'webhook', message: `Conexión: se conectó una cuenta (${zid}) de un perfil que no es de ningún negocio; no se adopta` });
    return;
  }
  // Sin lugar en el plan no se adopta: el retorno de la conexión la quita de Zernio y avisa al negocio.
  try {
    await assertWithinLimit(tenant, 'social_accounts');
  } catch {
    await logEvent({ level: 'info', source: 'webhook', message: `Conexión: se conectó una cuenta (${zid}), pero el plan del negocio no permite más redes; no se adopta`, accountId: tenant });
    return;
  }
  const adopted = await query(
    `INSERT INTO social_accounts (account_id, zernio_account_id, profile_id, platform, username, display_name, picture)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (zernio_account_id) DO NOTHING RETURNING id`,
    [tenant, zid, eventProfileId(body), platform, String(body?.account?.username ?? ''), String(body?.account?.displayName ?? body?.account?.name ?? ''), String(body?.account?.profilePicture ?? '')]);
  if (adopted.length) {
    try {
      await trimSocialOverLimit(tenant, zid);
    } catch {
      return;
    }
  }
  if (adopted.length) await logEvent({ level: 'info', source: 'channel', message: `Conexión: ${networkOf(platform)!.label} conectada desde el servicio de conexión${body?.account?.username ? ` (@${body.account.username})` : ''}; ya aparece en Conexiones`, accountId: tenant });
}

/** Ids con los que el evento nombra al mensaje (el de Zernio y el de la red). */
const messageIds = (body: any): string[] =>
  [...new Set([body?.message?.id, body?.message?.platformMessageId, body?.message?.messageId, body?.messageId, body?.data?.messageId].filter((x) => x != null && String(x)).map(String))];

/**
 * Meta rechazó un mensaje de WhatsApp porque la cuenta de WhatsApp Business del negocio no tiene cómo pagar: se avisa a
 * sus administradores con el enlace para poner la tarjeta en Meta, una vez al día por número.
 */
async function warnMetaPayment(channelIds: string[]) {
  const claimed = await query<{ id: string; account_id: string; label: string; previous: Date | null }>(
    `UPDATE social_accounts s SET meta_payment_issue_at = now()
       FROM (SELECT id, meta_payment_issue_at AS previous FROM social_accounts WHERE channel_id = ANY($1::uuid[]) FOR UPDATE) p
      WHERE s.id = p.id AND s.platform = 'whatsapp'
        AND (s.meta_payment_issue_at IS NULL OR s.meta_payment_issue_at < now() - interval '1 day')
      RETURNING s.id, s.account_id, coalesce(nullif(s.display_name, ''), nullif(s.username, ''), 'WhatsApp') AS label, p.previous`, [channelIds]);
  for (const r of claimed) {
    try {
      const admins = await query<{ id: string }>(`SELECT id FROM users WHERE account_id = $1 AND role = 'admin' AND active`, [r.account_id]);
      await notifyUsers(r.account_id, admins.map((a) => a.id), {
        title: 'WhatsApp: Meta pide un método de pago',
        body: `Meta no envió mensajes de ${r.label} porque tu cuenta de WhatsApp Business no tiene una tarjeta válida. Meta cobra los mensajes de WhatsApp directo a tu tarjeta: agrégala o actualízala en ${META_WHATSAPP_BILLING.payment_url}`,
        link: '#/conexiones',
        kind: 'channel',
      });
    } catch (e) {
      // No se pudo avisar: se suelta el día para que el reintento del evento sí avise.
      await query(`UPDATE social_accounts SET meta_payment_issue_at = $2 WHERE id = $1`, [r.id, r.previous]);
      throw e;
    }
    await logEvent({ level: 'warn', source: 'channel', message: `WhatsApp: Meta rechazó mensajes de ${r.label} por falta de método de pago; se avisó al negocio`, accountId: r.account_id });
  }
}

/** La red aceptó un mensaje y después avisó que no lo entregó: los administradores se enteran (un aviso por canal y hora). */
async function warnUndelivered(channel: Channel, conversationId: string) {
  if ((await countHit(`undelivered-channel:${channel.id}`, 3_600_000)) !== 1) return;
  const admins = await query<{ id: string }>(`SELECT id FROM users WHERE account_id = $1 AND role = 'admin' AND active`, [channel.account_id]);
  await notifyUsers(channel.account_id, admins.map((a) => a.id), {
    title: '⚠️ Un mensaje no le llegó a un cliente',
    body: `${channel.name}: la red no pudo entregar un mensaje. Abre la conversación para ver cuál y contáctalo por otro medio si hace falta. Puede haber otros clientes igual.`,
    link: `#/conversation/${conversationId}`,
    kind: 'channel',
  });
}

/** Entregado, leído o fallido: se marca en nuestro mensaje enviado (de los canales de ese negocio). */
async function handleMessageStatus(body: any, event: string) {
  const ids = messageIds(body);
  const { channels } = await channelsForEvent(body);
  if (!ids.length || !channels.length) return;
  const channelIds = channels.map((c) => c.id);
  if (event === 'message.failed') {
    const e = body?.error ?? body?.message?.error ?? {};
    const code = String(e?.code ?? e?.type ?? '').slice(0, 80);
    const why = String(e?.message ?? e?.title ?? '').slice(0, 300);
    const failed = await query<{ conversation_id: string; channel_id: string }>(
      `UPDATE messages m SET status = 'failed', meta = coalesce(m.meta, '{}'::jsonb) || jsonb_build_object('error_code', $3::text, 'error', $4::text)
         FROM conversations c WHERE c.id = m.conversation_id AND c.channel_id = ANY($1::uuid[]) AND m.direction = 'out' AND m.external_message_id = ANY($2::text[])
         RETURNING m.conversation_id, c.channel_id`,
      [channelIds, ids, code, why]);
    for (const ch of channels) {
      await logEvent({ level: 'warn', source: 'channel', message: `Conexión: un mensaje no se pudo entregar${why ? `: ${why}` : ''}${code ? ` (${code})` : ''}`, accountId: ch.account_id, channelId: ch.id });
    }
    if (isMetaPaymentError(code, why)) await warnMetaPayment(channelIds);
    else if (failed.length) await warnUndelivered(channels.find((c) => c.id === failed[0].channel_id)!, failed[0].conversation_id);
    return;
  }
  const column = event === 'message.read' ? 'read_at' : 'delivered_at';
  await query(
    `UPDATE messages m SET ${column} = coalesce(m.${column}, now())${column === 'read_at' ? ', delivered_at = coalesce(m.delivered_at, now())' : ''}
       FROM conversations c WHERE c.id = m.conversation_id AND c.channel_id = ANY($1::uuid[]) AND m.direction = 'out' AND m.external_message_id = ANY($2::text[])`,
    [channelIds, ids]);
}

export async function handleZernioEvent(event: string, body: any) {
  if (event === 'account.connected' || event === 'account.disconnected') return handleAccount(body, event === 'account.connected');
  if (event === 'message.failed' || event === 'message.delivered' || event === 'message.read') return handleMessageStatus(body, event);
  if (event === 'whatsapp.template.status_updated') return handleTemplateStatus(body);
  if (event === 'comment.received') return handleCommentEvent(body);
  if (event === 'review.new' || event === 'review.updated') return handleReviewEvent(body);
  if (event.startsWith('post.')) return handlePostEvent(event, body);
}

/** Cola de los eventos que no son mensajes: varios procesos no toman el mismo (SKIP LOCKED) y lo que falla se reintenta. */
export class ZernioEventQueue {
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private again = false;

  constructor(private handle = handleZernioEvent) {
    if (config.queue.role !== 'http') {
      this.timer = setInterval(() => this.wake(), config.queue.pollMs);
      this.timer.unref();
    }
  }

  wake() {
    if (this.stopped || config.queue.role === 'http') return;
    if (this.running) { this.again = true; return; }
    this.running = this.runDue()
      .catch((e) => console.warn(`[conexiones] Eventos pendientes conservados: ${e?.message ?? e}`))
      .finally(() => { this.running = undefined; if (this.again) { this.again = false; this.wake(); } });
  }

  async runDue() {
    while (!this.stopped) {
      const rows = await query<{ event_id: string; event: string; payload: any; attempts: number; account_id: string | null }>(
        `UPDATE zernio_events SET state = 'running', lease_until = now() + interval '5 minutes', attempts = attempts + 1
          WHERE event_id IN (SELECT event_id FROM zernio_events
                              WHERE (state = 'pending' AND run_at <= now()) OR (state = 'running' AND lease_until < now())
                              ORDER BY received_at LIMIT 20 FOR UPDATE SKIP LOCKED)
          RETURNING event_id, event, payload, attempts, account_id`);
      if (!rows.length) return;
      for (const row of rows) {
        if (this.stopped) return;
        try {
          await this.handle(row.event, row.payload);
          await query(`UPDATE zernio_events SET state = 'done', payload = '{}', lease_until = NULL, reason = NULL WHERE event_id = $1`, [row.event_id]);
        } catch (e: any) {
          const dead = row.attempts >= MAX_ATTEMPTS;
          const why = String(e?.message ?? e).slice(0, 300);
          await query(`UPDATE zernio_events SET state = $2, reason = $3, lease_until = NULL, run_at = now() + $4 * interval '1 second' WHERE event_id = $1`,
            [row.event_id, dead ? 'dead' : 'pending', why, Math.min(3600, 10 * 2 ** row.attempts)]);
          if (dead) await logEvent({ level: 'error', source: 'webhook', message: `Conexión: no se pudo procesar el evento ${row.event} tras ${row.attempts} intentos: ${why}`, accountId: row.account_id }).catch(() => undefined);
        }
      }
    }
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.running;
  }

  get size() {
    return this.running ? 1 : 0;
  }
}
