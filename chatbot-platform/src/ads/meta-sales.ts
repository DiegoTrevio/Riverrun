/**
 * Ventas a Meta: cuando un chat que llegó por un anuncio a WhatsApp termina en venta, Riverrun le avisa a Meta con un
 * evento Purchase (Conversions API para mensajes de negocio) por Zernio (`POST /whatsapp/conversions`). Así el anuncio
 * aprende a buscar compradores y no solo gente que escribe.
 *
 * Reglas:
 *  - APAGADO por defecto: sin `ad_conversion_settings.enabled` no se anota ni se manda nada. Al encenderlo solo cuentan
 *    las ventas desde ese momento.
 *  - Venta: la tarjeta del embudo de ese chat entró a una columna «ganado» (la misma señal del revisor de campañas y del
 *    Vendedor del equipo). Una sola vez por tarjeta.
 *  - Solo chats que llegaron por un anuncio (ad_referrals) en los 7 días antes de la venta, y solo por WhatsApp con la API
 *    oficial conectada en Zernio (Meta no recibe eventos de un WhatsApp conectado por código QR).
 *  - Meta acepta eventos de hasta 7 días: una venta más vieja se marca «omitida» con el motivo.
 *  - El id del evento es fijo por tarjeta (`riverrun-venta-<tarjeta>`): si llega dos veces, Meta lo cuenta una.
 *  - Solo se manda la cifra de la venta, la moneda y el chat; nada del cliente.
 */
import { hideProvider } from '../connection-name.js';
import { query, queryOne } from '../db.js';
import { logEvent } from '../logs.js';
import { clientForAccount, ZernioError, zernioEnabled } from '../channels/zernio.js';
import { ZernioBusyError } from '../channels/zernio-budget.js';

/** Meta solo acepta eventos de los últimos 7 días (y atribuye a clics de hasta 7 días antes). */
export const META_EVENT_DAYS = 7;
/** Ventas que se anotan y que se intentan mandar por negocio en cada vuelta. */
export const QUEUE_PER_RUN = 50;
export const SEND_PER_RUN = 20;
/** Intentos antes de darla por fallida, y cuánto se espera después de cada uno. */
export const MAX_ATTEMPTS = 5;
const BACKOFF_MINUTES = [15, 60, 240, 720];
const EVERY_MS = 10 * 60_000;

export interface MetaSalesSettings { enabled: boolean; enabled_at: Date | null; test_code: string; updated_at: Date | null }

export async function metaSalesSettings(accountId: string): Promise<MetaSalesSettings> {
  const r = await queryOne<MetaSalesSettings>(`SELECT enabled, enabled_at, test_code, updated_at FROM ad_conversion_settings WHERE account_id = $1`, [accountId]);
  return r ?? { enabled: false, enabled_at: null, test_code: '', updated_at: null };
}

export class MetaSalesError extends Error {}

/** Enciende o apaga el envío y guarda el código de prueba. Encenderlo de nuevo vuelve a contar desde ahora. */
export async function saveMetaSalesSettings(accountId: string, userId: string | null, b: { enabled?: boolean; test_code?: string }): Promise<MetaSalesSettings> {
  const before = await metaSalesSettings(accountId);
  const enabled = b.enabled ?? before.enabled;
  const testCode = (b.test_code ?? before.test_code).trim();
  if (!/^[A-Za-z0-9_-]{0,40}$/.test(testCode)) throw new MetaSalesError('El código de prueba de Meta solo lleva letras, números, guion y guion bajo (máximo 40).');
  await query(
    `INSERT INTO ad_conversion_settings (account_id, enabled, enabled_at, test_code, updated_by, updated_at)
     VALUES ($1, $2, CASE WHEN $2 THEN now() END, $3, $4, now())
     ON CONFLICT (account_id) DO UPDATE SET enabled = EXCLUDED.enabled, test_code = EXCLUDED.test_code, updated_by = EXCLUDED.updated_by, updated_at = now(),
       enabled_at = CASE WHEN EXCLUDED.enabled AND NOT ad_conversion_settings.enabled THEN now()
                         WHEN EXCLUDED.enabled THEN ad_conversion_settings.enabled_at ELSE NULL END`,
    [accountId, enabled, testCode, userId]);
  if (enabled !== before.enabled) {
    await logEvent({ level: enabled ? 'warn' : 'info', source: 'channel', accountId,
      message: enabled ? 'Se encendió «Mandar ventas a Meta»: las ventas de chats que llegaron por anuncios se le avisan a Meta.' : 'Se apagó «Mandar ventas a Meta».' }).catch(() => undefined);
  }
  return metaSalesSettings(accountId);
}

const WON = `EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.stages) = 'array' THEN p.stages ELSE '[]'::jsonb END) s
                      WHERE s->>'id' = pc.stage_id AND s->>'kind' = 'won')`;

/**
 * Anota las ventas nuevas de chats que llegaron por un anuncio: tarjetas que entraron a «ganado» desde que se encendió
 * (y en los últimos 7 días). El anuncio es el último que trajo el chat antes de la venta y en los 7 días previos.
 */
export async function queueSales(accountId: string, since: Date): Promise<number> {
  const rows = await query<{ id: string }>(
    `WITH won AS (
       SELECT pc.id AS card_id, pc.conversation_id, greatest(pc.value, 0) AS value, upper(left(coalesce(p.currency, ''), 3)) AS currency,
              pc.stage_entered_at AS won_at
         FROM pipeline_cards pc
         JOIN pipelines p ON p.id = pc.pipeline_id AND p.account_id = pc.account_id
        WHERE pc.account_id = $1 AND pc.conversation_id IS NOT NULL
          AND pc.stage_entered_at >= greatest($2::timestamptz, now() - make_interval(days => $4)) AND ${WON}
          AND NOT EXISTS (SELECT 1 FROM ad_conversions a WHERE a.card_id = pc.id)
        ORDER BY pc.stage_entered_at, pc.id
        LIMIT $3
     )
     INSERT INTO ad_conversions (account_id, card_id, conversation_id, platform_ad_id, value, currency, won_at)
     SELECT $1, w.card_id, w.conversation_id, r.platform_ad_id, w.value, w.currency, w.won_at
       FROM won w
       JOIN LATERAL (
         SELECT platform_ad_id FROM ad_referrals r
          WHERE r.account_id = $1 AND r.conversation_id = w.conversation_id
            AND r.first_at <= w.won_at AND r.last_at >= w.won_at - make_interval(days => $4)
          ORDER BY r.last_at DESC LIMIT 1
       ) r ON true
     ON CONFLICT (card_id) DO NOTHING
     RETURNING id`,
    [accountId, since, QUEUE_PER_RUN, META_EVENT_DAYS]);
  return rows.length;
}

interface Due {
  id: string; card_id: string; conversation_id: string; value: string; currency: string; won_at: Date; attempts: number;
  channel_type: string | null; platform: string | null; zernio_account: string | null; zernio_conversation: string | null;
}

/** Lo que Zernio dice que pasó con el evento. */
interface SendOutcome { ok: boolean; trace: string; error: string }

/** Quien manda de verdad (en pruebas se cambia por uno falso). */
export type ConversionSender = (accountId: string, body: Record<string, unknown>, idempotencyKey: string) => Promise<any>;
const zernioSender: ConversionSender = (accountId, body, key) =>
  clientForAccount(accountId, 'background').call<any>('POST', '/whatsapp/conversions', body, { idempotencyKey: key, timeoutMs: 30_000 });

const clip = (s: unknown, n = 300) => [...String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, n).join('');

/** Lo que respondió Zernio (200 solo dice que llegó a Meta: hay que ver eventsFailed y failures). */
export function readOutcome(r: any): SendOutcome {
  const failed = Number(r?.eventsFailed ?? 0);
  const received = Number(r?.eventsReceived ?? 0);
  const trace = clip(r?.traceId ?? '', 120);
  if (failed > 0 || received < 1) {
    const f = Array.isArray(r?.failures) ? r.failures[0] : null;
    return { ok: false, trace, error: clip(f?.message ?? f?.platformError?.message ?? 'Meta no aceptó el evento.') };
  }
  return { ok: true, trace, error: '' };
}

/** Qué hacer con un error de Zernio: reintentar más tarde o dejarla como omitida (no se arregla repitiendo). */
export function classifyError(e: unknown): { retry: boolean; error: string } {
  if (e instanceof ZernioBusyError) return { retry: true, error: 'La conexión con las redes estaba ocupada; se vuelve a intentar.' };
  if (e instanceof ZernioError) {
    const msg = clip(e.message.replace(/^Conexión [^→]*→ \d+: /, ''));
    if (e.status === 422 && /dataset/i.test(e.message)) {
      return { retry: true, error: 'Falta preparar Meta para recibir ventas: toca «Preparar Meta» en Anuncios.' };
    }
    if (e.status === 422 && /clid|click|ctwa/i.test(e.message)) return { retry: false, error: 'Meta no tiene el clic del anuncio de este chat.' };
    if (e.status === 429 || e.status === 409 || e.status === 402 || e.status >= 500) return { retry: true, error: `Conexión: ${msg}` };
    return { retry: false, error: `Conexión: ${msg}` };
  }
  return { retry: true, error: clip((e as any)?.message ?? e) };
}

async function mark(id: string, set: { status: string; error?: string; trace?: string; attempts?: number; nextMinutes?: number; test?: boolean }) {
  await query(
    `UPDATE ad_conversions SET status = $2, last_error = $3, trace_id = coalesce(nullif($4, ''), trace_id), attempts = coalesce($5, attempts),
            next_try_at = now() + make_interval(mins => $6), sent_at = CASE WHEN $2 = 'enviada' THEN now() ELSE sent_at END, test = coalesce($7, test)
      WHERE id = $1`,
    [id, set.status, set.error ?? '', set.trace ?? '', set.attempts ?? null, set.nextMinutes ?? 0, set.test ?? null]);
}

async function retryOrFail(id: string, attempt: number, error: string, trace = '') {
  if (attempt >= MAX_ATTEMPTS) await mark(id, { status: 'fallida', error, trace, attempts: attempt });
  else await mark(id, { status: 'pendiente', error, trace, attempts: attempt, nextMinutes: BACKOFF_MINUTES[attempt - 1] ?? 720 });
}

/** Manda a Meta las ventas pendientes que ya toca intentar. Devuelve cuántas quedaron enviadas en esta vuelta. */
export async function sendDue(accountId: string, settings: MetaSalesSettings, send: ConversionSender = zernioSender, now = new Date()): Promise<number> {
  const due = await query<Due>(
    `SELECT a.id, a.card_id::text, a.conversation_id, a.value::text, a.currency, a.won_at, a.attempts,
            ch.type AS channel_type, ch.config->>'platform' AS platform, nullif(ch.config->>'account_id', '') AS zernio_account,
            nullif(ct.external_id, '') AS zernio_conversation
       FROM ad_conversions a
       JOIN conversations c ON c.id = a.conversation_id AND c.account_id = a.account_id
       LEFT JOIN channels ch ON ch.id = c.channel_id AND ch.account_id = a.account_id
       LEFT JOIN contacts ct ON ct.id = c.contact_id AND ct.account_id = a.account_id
      WHERE a.account_id = $1 AND a.status = 'pendiente' AND a.next_try_at <= greatest($2::timestamptz, now())
      ORDER BY a.next_try_at, a.created_at LIMIT $3`,
    [accountId, now, SEND_PER_RUN]);
  let sent = 0;
  for (const d of due) {
    if (now.getTime() - new Date(d.won_at).getTime() > META_EVENT_DAYS * 86_400_000) {
      await mark(d.id, { status: 'omitida', error: `Pasaron más de ${META_EVENT_DAYS} días desde la venta: Meta ya no la acepta.` });
      continue;
    }
    if (d.channel_type !== 'zernio' || d.platform !== 'whatsapp' || !d.zernio_account || !d.zernio_conversation) {
      await mark(d.id, { status: 'omitida', error: 'El chat no es de WhatsApp con la API oficial (en Conexiones): Meta solo recibe ventas de esos chats.' });
      continue;
    }
    const attempt = d.attempts + 1;
    const body: Record<string, unknown> = {
      accountId: d.zernio_account,
      conversationId: d.zernio_conversation,
      eventName: 'Purchase',
      eventId: `riverrun-venta-${d.card_id}`,
      eventTime: Math.floor(new Date(d.won_at).getTime() / 1000),
      ...(Number(d.value) > 0 ? { value: Number(d.value) } : {}),
      ...(/^[A-Z]{3}$/.test(d.currency) ? { currency: d.currency } : {}),
      ...(settings.test_code ? { testCode: settings.test_code } : {}),
    };
    try {
      // La llave de idempotencia cambia por intento: Zernio repite la primera respuesta (aunque haya fallado) con la misma.
      const out = readOutcome(await send(accountId, body, `riverrun-venta-${d.card_id}-i${attempt}`));
      if (out.ok) {
        await mark(d.id, { status: 'enviada', trace: out.trace, attempts: attempt, test: !!settings.test_code });
        sent++;
      } else {
        await retryOrFail(d.id, attempt, `Meta: ${out.error}`, out.trace);
      }
    } catch (e) {
      const c = classifyError(e);
      if (c.retry) await retryOrFail(d.id, attempt, c.error);
      else await mark(d.id, { status: 'omitida', error: c.error, attempts: attempt });
    }
  }
  return sent;
}

/** Una vuelta para un negocio: anota las ventas nuevas y manda las que tocan. Nada si está apagado. */
export async function runMetaSales(accountId: string, send?: ConversionSender, now = new Date()): Promise<{ ran: boolean; queued: number; sent: number }> {
  const s = await metaSalesSettings(accountId);
  if (!s.enabled || !s.enabled_at) return { ran: false, queued: 0, sent: 0 };
  const queued = await queueSales(accountId, s.enabled_at);
  const sent = await sendDue(accountId, s, send, now);
  return { ran: true, queued, sent };
}

export async function runDueMetaSales(): Promise<number> {
  if (!zernioEnabled()) return 0;
  const rows = await query<{ account_id: string }>(
    `SELECT s.account_id FROM ad_conversion_settings s JOIN accounts a ON a.id = s.account_id WHERE s.enabled AND a.active`);
  let n = 0;
  for (const r of rows) {
    try {
      n += (await runMetaSales(r.account_id)).sent;
    } catch (e: any) {
      await logEvent({ level: 'warn', source: 'channel', message: `Ventas a Meta: ${e?.message ?? e}`, accountId: r.account_id }).catch(() => undefined);
    }
  }
  return n;
}

/** Cada 10 minutos (la primera vuelta unos minutos después de arrancar). */
export function startMetaSales(intervalMs = EVERY_MS) {
  const run = () => void runDueMetaSales().catch((e) => logEvent({ level: 'warn', source: 'channel', message: `Ventas a Meta: ${e?.message ?? e}` }));
  const first = setTimeout(run, 5 * 60_000);
  first.unref();
  const every = setInterval(run, intervalMs);
  every.unref();
  return () => { clearTimeout(first); clearInterval(every); };
}

/** Los WhatsApp con la API oficial (en Zernio) del negocio: los únicos que pueden mandar ventas a Meta. */
async function officialWhatsapps(accountId: string) {
  return query<{ id: string; name: string; zernio_account: string }>(
    `SELECT id, name, config->>'account_id' AS zernio_account FROM channels
      WHERE account_id = $1 AND type = 'zernio' AND config->>'platform' = 'whatsapp' AND coalesce(config->>'account_id', '') <> ''
      ORDER BY created_at`, [accountId]);
}

export type DatasetCall = (accountId: string, zernioAccount: string) => Promise<any>;
const zernioDataset: DatasetCall = (a, z) => clientForAccount(a, 'interactive').call<any>('POST', '/whatsapp/dataset', { accountId: z }, { timeoutMs: 60_000 });

/**
 * «Preparar Meta»: pide a Zernio el conjunto de datos de Meta ligado a cada WhatsApp oficial del negocio (lo necesita
 * para recibir ventas). Zernio lo crea una sola vez por cuenta de WhatsApp; repetirlo no cambia nada.
 */
export async function prepareMeta(accountId: string, call: DatasetCall = zernioDataset): Promise<{ name: string; ok: boolean; error?: string }[]> {
  const chans = await officialWhatsapps(accountId);
  if (!chans.length) throw new MetaSalesError('Conecta primero tu WhatsApp con la API oficial (Conexiones › WhatsApp Business).');
  const out: { name: string; ok: boolean; error?: string }[] = [];
  for (const c of chans) {
    try {
      await call(accountId, c.zernio_account);
      out.push({ name: c.name, ok: true });
    } catch (e: any) {
      const why = e instanceof ZernioError && /\b100\b|verif/i.test(e.message)
        ? 'Meta no lo permitió: revisa que tu negocio esté verificado en Meta Business y que WhatsApp esté ligado a tu página.'
        : clip(e?.message ?? e, 200);
      out.push({ name: c.name, ok: false, error: why });
    }
  }
  await logEvent({ level: 'info', source: 'channel', accountId, message: `Preparar Meta para recibir ventas: ${out.filter((x) => x.ok).length} de ${out.length} WhatsApp listos.` }).catch(() => undefined);
  return out;
}

/** Para la pantalla Anuncios: el interruptor, cuántas ventas van en cada estado y las últimas 20 (sin datos del cliente). */
export async function metaSalesOverview(accountId: string) {
  const [settings, chans, counts, recent] = await Promise.all([
    metaSalesSettings(accountId),
    officialWhatsapps(accountId),
    query<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM ad_conversions WHERE account_id = $1 GROUP BY status`, [accountId]),
    query<any>(
      `SELECT a.id, a.status, a.value::text, a.currency, a.won_at, a.sent_at, a.attempts, a.last_error, a.test, a.platform_ad_id,
              coalesce(nullif(d.name, ''), nullif(r.headline, ''), a.platform_ad_id) AS ad_name
         FROM ad_conversions a
         LEFT JOIN LATERAL (SELECT name FROM ad_whatsapp_drafts d WHERE d.account_id = a.account_id AND (d.platform_ad_id = a.platform_ad_id OR a.platform_ad_id = ANY(d.platform_ad_ids))
                             ORDER BY d.launched_at DESC NULLS LAST LIMIT 1) d ON true
         LEFT JOIN ad_referrals r ON r.conversation_id = a.conversation_id AND r.platform_ad_id = a.platform_ad_id
        WHERE a.account_id = $1 ORDER BY a.created_at DESC LIMIT 20`, [accountId]),
  ]);
  const by = Object.fromEntries(counts.map((c) => [c.status, c.n]));
  return {
    settings: { enabled: settings.enabled, enabled_at: settings.enabled_at, test_code: settings.test_code },
    available: zernioEnabled(),
    whatsapps: chans.map((c) => c.name),
    counts: { pendiente: by.pendiente ?? 0, enviada: by.enviada ?? 0, fallida: by.fallida ?? 0, omitida: by.omitida ?? 0 },
    recent: recent.map((r) => ({ ...r, last_error: hideProvider(r.last_error ?? '') })),
  };
}
