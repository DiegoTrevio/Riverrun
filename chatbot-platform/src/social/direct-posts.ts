import { scheduleJob } from '../automation/store.js';
import { config } from '../config.js';
import { query, queryOne } from '../db.js';
import { logEvent } from '../logs.js';
import { decryptSecret } from '../secret.js';
import { publicMedia, type PostMedia } from './media.js';
import { metaGraph, MetaGraphError } from './meta-graph.js';
import { afterStatus, DIRECT_JOB, HELD, holdDirect, isPaused } from './posts.js';

/**
 * Publicaciones que salen directo por Meta (sin Zernio). La hora la lleva Riverrun: a su hora, un trabajo publica en cada
 * red y guarda en qué paso va, así que si el servidor se reinicia a la mitad se retoma sin repetir lo que ya salió. Lo que
 * Meta no confirmó no se vuelve a mandar solo: se avisa para revisarlo en la red.
 */

/** Más que lo que tarda la red más lenta (un carrusel de 10 con esperas de 60 s). */
const CLAIM_MIN = 15;
const WAIT_MS = 30_000;
const BUSY_MS = 60_000;
const REVIVE_MIN = 10;
/** Instagram prepara un video en minutos; pasado esto se da por fallado. */
const PREPARE_MS = 30 * 60_000;
const MAX_ATTEMPTS = 10;
const LATE_MS = 24 * 3600_000;

const DOUBT = 'Meta no confirmó si salió: revisa en la red antes de volver a publicarla';
const RECONNECT = 'La conexión con Meta venció o se retiró el permiso: vuelve a conectarla en Redes sociales';

interface State {
  /** Instagram: contenedor por publicar, y las piezas de un carrusel. */
  container?: string;
  children?: string[];
  since?: number;
  attempts?: number;
  /** Ya se pidió publicar: si esto quedó guardado y no hay resultado, pudo haber salido. */
  publishing?: boolean;
}
interface Target {
  id: string; platform: string; social_account_id: string | null; text_override: string | null; direct_state: State;
  external_id: string | null; access_token_enc: string | null;
}
interface Publication { id: string; account_id: string; status: string; text: string; media: PostMedia[]; scheduled_for: string | null }
type Step = { done: { id: string; url: string } } | { wait: true };
interface Ctx { external: string; token: string; text: string; media: PostMedia[]; state: State; save: (s: State) => Promise<void> }

const FIELDS = 'id, account_id, status, text, media, scheduled_for';
/**
 * La siguiente vuelta, sin `dedupe_key`: la vuelta actual sigue corriendo con esa llave, y si el servidor se cae el
 * programador la regresa a la cola (dos pendientes con la misma llave no se pueden).
 */
const again = (p: { id: string; account_id: string }, ms: number) =>
  scheduleJob({ account_id: p.account_id, type: DIRECT_JOB, payload: { publication_id: p.id }, run_at: new Date(Date.now() + ms) });

export async function runDirectPublication(payload: { publication_id?: string }): Promise<void> {
  const p = await queryOne<Publication>(
    `SELECT ${FIELDS} FROM social_publications WHERE id = $1 AND via = 'meta' AND status IN ('programada', 'publicando')`, [String(payload.publication_id ?? '')]);
  if (!p) return;
  if (p.status === 'programada') {
    const at = p.scheduled_for ? new Date(p.scheduled_for).getTime() : Date.now();
    if (at > Date.now() + 1000) { await again(p, at - Date.now()); return; }
    const reason = (await isPaused(p.account_id)) ? HELD
      : config.outbound.mode !== 'live' ? 'No salió porque la plataforma está en modo de prueba.'
      : Date.now() - at > LATE_MS ? 'No salió a su hora porque el servidor estuvo apagado. Elige otra fecha.' : '';
    if (reason) {
      if (!(await holdDirect(p.id, reason))) await again(p, BUSY_MS);
      return;
    }
  }
  const claimed = await queryOne<Publication>(
    `UPDATE social_publications SET status = 'publicando', busy_until = now() + make_interval(mins => $2), updated_at = now()
      WHERE id = $1 AND status IN ('programada', 'publicando') AND (busy_until IS NULL OR busy_until < now()) RETURNING ${FIELDS}`, [p.id, CLAIM_MIN]);
  // La está cambiando alguien, o el servidor se cayó publicándola y su turno todavía no vence.
  if (!claimed) { await again(p, BUSY_MS); return; }
  let waiting = false;
  try {
    const targets = await query<Target>(
      `SELECT t.id, t.platform, t.social_account_id, t.text_override, t.direct_state, c.external_id, c.access_token_enc
         FROM social_publication_targets t LEFT JOIN meta_publish_connections c ON c.social_account_id = t.social_account_id
        WHERE t.publication_id = $1 AND t.status IN ('pendiente', 'publicando') ORDER BY t.created_at, t.platform`, [p.id]);
    for (const t of targets) {
      await query(`UPDATE social_publications SET busy_until = now() + make_interval(mins => $2) WHERE id = $1`, [p.id, CLAIM_MIN]);
      if (await publishTarget(claimed, t)) waiting = true;
    }
    if (!waiting) await settle(p.id);
  } finally {
    await query(`UPDATE social_publications SET busy_until = NULL WHERE id = $1`, [p.id]);
  }
  if (waiting) await again(p, WAIT_MS);
}

/**
 * Lo que debió salir y ya no tiene quién lo saque (el trabajo se dio por fallado, p. ej. con la base caída): se vuelve a
 * poner en la cola. Sin esto se quedaría «programada» o «publicándose» para siempre.
 */
export async function reviveDirectPublications(): Promise<number> {
  const rows = await query<{ id: string; account_id: string }>(
    `SELECT p.id, p.account_id FROM social_publications p
      WHERE p.via = 'meta' AND (p.busy_until IS NULL OR p.busy_until < now()) AND p.updated_at < now() - make_interval(mins => $1)
        AND (p.status = 'publicando' OR (p.status = 'programada' AND p.scheduled_for < now() - make_interval(mins => $1)))
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.type = $2 AND j.status IN ('pending', 'running') AND j.payload->>'publication_id' = p.id::text)
      LIMIT 50`, [REVIVE_MIN, DIRECT_JOB]);
  for (const p of rows) await again(p, 0);
  return rows.length;
}

/** El estado de la publicación a partir del de sus redes; si alguna falló, avisa al equipo. */
async function settle(pubId: string) {
  await query(
    `UPDATE social_publications p SET updated_at = now(), status = s.status, published_at = CASE WHEN s.status <> 'fallida' THEN coalesce(p.published_at, now()) ELSE p.published_at END
       FROM (SELECT CASE WHEN bool_and(status = 'publicada') THEN 'publicada' WHEN bool_or(status = 'publicada') THEN 'parcial' ELSE 'fallida' END AS status
               FROM social_publication_targets WHERE publication_id = $1) s
      WHERE p.id = $1 AND p.status = 'publicando'`, [pubId]);
  await afterStatus(pubId);
}

/** Un paso de una red. Devuelve true si hay que volver en un momento. */
async function publishTarget(p: Publication, t: Target): Promise<boolean> {
  let state: State = t.direct_state ?? {};
  // La duda que viene de una vuelta anterior sigue hasta que Meta diga en qué quedó: un error al preguntar no la resuelve.
  let pendingDoubt = !!state.publishing;
  const save = async (s: State) => {
    state = s;
    pendingDoubt = false;
    await query(`UPDATE social_publications SET busy_until = now() + make_interval(mins => $2) WHERE id = $1`, [p.id, CLAIM_MIN]);
    await query(`UPDATE social_publication_targets SET status = 'publicando', direct_state = $2, updated_at = now() WHERE id = $1`, [t.id, JSON.stringify(s)]);
  };
  const fail = async (error: string, doubt = false) => {
    await query(`UPDATE social_publication_targets SET status = 'fallida', error = $2, direct_state = $3, updated_at = now() WHERE id = $1`,
      [t.id, error.slice(0, 500), JSON.stringify(doubt ? { doubt } : {})]);
    return false;
  };
  const token = t.access_token_enc ? decryptSecret(t.access_token_enc) : null;
  if (!t.external_id || !token) return state.publishing ? fail(DOUBT, true) : fail(t.social_account_id ? RECONNECT : 'Esta red ya no está conectada');
  try {
    const media = await publicMedia(p.account_id, p.media ?? [], { onlyJpeg: t.platform === 'instagram' });
    const ctx: Ctx = { external: t.external_id, token, text: (t.text_override ?? '').trim() ? t.text_override! : p.text, media, state, save };
    const r = await (t.platform === 'instagram' ? toInstagram(ctx) : toFacebook(ctx));
    if ('wait' in r) return true;
    await query(
      `UPDATE social_publication_targets SET status = 'publicada', platform_post_id = $2, url = $3, error = '', direct_state = '{}', published_at = now(), updated_at = now() WHERE id = $1`,
      [t.id, r.done.id, r.done.url]);
    return false;
  } catch (e) {
    if (!(e instanceof MetaGraphError)) {
      await logEvent({ level: 'error', source: 'channel', message: `Publicar directo con Meta: falla inesperada: ${(e as Error)?.message ?? e}`, accountId: p.account_id });
      return state.publishing ? fail(DOUBT, true) : fail('No se pudo publicar por una falla nuestra; vuelve a intentarlo');
    }
    if (e.authLost) await query(`UPDATE social_accounts SET status = 'needs_reconnect', down_since = coalesce(down_since, now()), updated_at = now() WHERE id = $1 AND via = 'meta'`, [t.social_account_id]);
    // Se pidió publicar y no se sabe qué pasó. El contenedor de Instagram dice si salió y se le pregunta después; Facebook no.
    const unknown = !!state.publishing && (e.uncertain || pendingDoubt);
    if (unknown && !state.container) return fail(DOUBT, true);
    const attempts = (state.attempts ?? 0) + 1;
    if (e.retryable && !e.authLost && attempts < MAX_ATTEMPTS) {
      // Un rechazo claro (p. ej. demasiadas llamadas) sí dice que no salió.
      await save({ ...state, attempts, publishing: unknown });
      return true;
    }
    return unknown ? fail(DOUBT, true) : fail(e.authLost ? RECONNECT : `Meta no aceptó la publicación: ${e.message}`);
  }
}

/* ------------------------------ Facebook ------------------------------ */

async function toFacebook({ external, token, text, media, state, save }: Ctx): Promise<Step> {
  // Se pidió publicar y el servidor se reinició antes de la respuesta: no hay a quién preguntarle, queda en duda.
  if (state.publishing) throw new MetaGraphError(DOUBT, 0);
  const auth = { access_token: token };
  const publish = async (path: string, params: Record<string, string>): Promise<Step> => {
    await save({ ...state, publishing: true });
    const r = await metaGraph('POST', `${external}/${path}`, { ...params, ...auth });
    const id = String(r.post_id ?? r.id ?? '');
    return { done: { id, url: id ? `https://www.facebook.com/${id}` : '' } };
  };
  const [first] = media;
  if (!first) return publish('feed', { message: text });
  if (first.type === 'video') return publish('videos', { file_url: first.url, description: text });
  if (media.length === 1) return publish('photos', { url: first.url, caption: text });
  const photos: string[] = [];
  for (const m of media) photos.push(String((await metaGraph('POST', `${external}/photos`, { url: m.url, published: 'false', ...auth })).id));
  return publish('feed', { message: text, ...Object.fromEntries(photos.map((id, i) => [`attached_media[${i}]`, JSON.stringify({ media_fbid: id })])) });
}

/* ------------------------------ Instagram ------------------------------ */

/** Instagram descarga los archivos a un contenedor, lo prepara y después se publica. */
async function toInstagram({ external, token, text, media, state, save }: Ctx): Promise<Step> {
  const auth = { access_token: token };
  const create = async (params: Record<string, string>) => String((await metaGraph('POST', `${external}/media`, { ...params, ...auth })).id);
  const statusOf = async (id: string): Promise<string> => {
    const r = await metaGraph('GET', id, { fields: 'status_code,status', ...auth });
    const code = String(r.status_code ?? '');
    if (code === 'ERROR' || code === 'EXPIRED') throw new MetaGraphError(String(r.status ?? '') || 'Instagram no pudo preparar los archivos', 400);
    return code;
  };
  const since = state.since ?? Date.now();
  const wait = (): Step => {
    if (Date.now() - since > PREPARE_MS) throw new MetaGraphError('Instagram tardó demasiado en preparar los archivos', 400);
    return { wait: true };
  };

  let s: State = { ...state, since };
  if (!s.container) {
    let params: Record<string, string>;
    if (media.length > 1) {
      if (!s.children) {
        const children: string[] = [];
        for (const m of media) children.push(await create({ is_carousel_item: 'true', ...(m.type === 'video' ? { media_type: 'VIDEO', video_url: m.url } : { image_url: m.url }) }));
        s = { ...s, children };
        await save(s);
      }
      for (const id of s.children!) if ((await statusOf(id)) !== 'FINISHED') return wait();
      params = { media_type: 'CAROUSEL', children: s.children!.join(',') };
    } else {
      const [m] = media;
      if (!m) throw new MetaGraphError('Instagram necesita una foto o un video', 400);
      params = m.type === 'video' ? { media_type: 'REELS', video_url: m.url } : { image_url: m.url };
    }
    s = { ...s, container: await create({ ...params, caption: text }) };
    await save(s);
  }
  const container = s.container!;
  const status = await statusOf(container);
  // Salió, aunque la respuesta se haya perdido: no se repite.
  if (status === 'PUBLISHED') return { done: { id: '', url: '' } };
  if (status !== 'FINISHED') return wait();
  await save({ ...s, publishing: true });
  const id = String((await metaGraph('POST', `${external}/media_publish`, { creation_id: container, ...auth })).id ?? '');
  const link = await metaGraph('GET', id, { fields: 'permalink', ...auth }).catch(() => null);
  return { done: { id, url: String(link?.permalink ?? '') } };
}
