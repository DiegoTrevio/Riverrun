import { z } from 'zod';
import { HttpError } from '../access.js';
import type { AiProvider } from '../ai/provider.js';
import { getSettings } from '../automation/store.js';
import { localParts, zonedToUtc } from '../automation/time.js';
import { networkOf } from '../channels/zernio.js';
import { dateStr } from '../dates.js';
import { exclusively, query, queryOne } from '../db.js';
import { logEvent } from '../logs.js';
import { fit, MAX_CAMPAIGN_POSTS, writeCampaign } from './campaign-ai.js';
import {
  type CampaignPublication, campaignPublications, createCampaignDrafts, deletePublication, logFactsConfirmed, POST_RULES, postableAccounts, unschedulePublication, updatePublication, validatePublication,
} from './posts.js';

/**
 * Campaña de redes: con un objetivo, una oferta y unas fechas se arman varias publicaciones como borradores con fecha.
 * El negocio las revisa, les pone foto o video y las programa todas juntas; aquí se ve cuáles salieron y qué falta.
 */

const DAY_MS = 86400_000;
const MAX_DAYS = 92;
/** Hasta cuándo se puede programar una publicación (el mismo tope de posts.ts). */
const MAX_AHEAD_DAYS = 366;

export const CampaignInputSchema = z.object({
  client_ref: z.string().uuid().optional(),
  /** Vacío: sale de lo que se quiere lograr. */
  name: z.string().trim().max(120).default(''),
  goal: z.string().trim().min(5, 'Escribe qué quieres lograr con la campaña').max(600),
  offer: z.string().trim().max(600).default(''),
  /** Cómo debe ser y qué no debe aparecer, solo en esta campaña. Lo de siempre va en Identidad. */
  guidelines: z.string().trim().max(1000).default(''),
  starts_on: dateStr('Elige cuándo empieza'),
  ends_on: dateStr('Elige cuándo termina'),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Elige la hora'),
  posts: z.number().int().min(2, 'Una campaña lleva al menos 2 publicaciones').max(MAX_CAMPAIGN_POSTS, `Una campaña lleva hasta ${MAX_CAMPAIGN_POSTS} publicaciones`),
  accounts: z.array(z.string().uuid()).min(1, 'Elige al menos una red').max(20),
});
export type CampaignInput = z.infer<typeof CampaignInputSchema>;

/** Nombre corto a partir del objetivo: su primera frase, sin partir palabras. */
export function nameFromGoal(goal: string): string {
  const first = goal.split(/[\n!?]|\.(?=\s|$)/).map((x) => x.trim()).find(Boolean) ?? goal.trim();
  return fit(first, 60);
}

const dayNumber = (d: string) => Date.parse(`${d}T00:00:00Z`) / DAY_MS;
const dayText = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);

/** Reparte `n` publicaciones entre las dos fechas, la primera el primer día y la última el último. */
export function spreadDays(from: string, to: string, n: number): string[] {
  const start = dayNumber(from);
  const span = dayNumber(to) - start;
  return Array.from({ length: n }, (_, i) => dayText(start + (n === 1 ? 0 : Math.round((i * span) / (n - 1)))));
}

interface CampaignRow { id: string; account_id: string; name: string; goal: string; offer: string; guidelines: string; starts_on: string; ends_on: string; created_at: string }
const COLUMNS = `c.id, c.account_id, c.name, c.goal, c.offer, c.guidelines, to_char(c.starts_on, 'YYYY-MM-DD') AS starts_on, to_char(c.ends_on, 'YYYY-MM-DD') AS ends_on, c.created_at`;

async function loadCampaign(accountId: string, id: string): Promise<CampaignRow> {
  const c = await queryOne<CampaignRow>(`SELECT ${COLUMNS} FROM social_campaigns c WHERE c.id = $1 AND c.account_id = $2`, [id, accountId]);
  if (!c) throw new HttpError(404, 'Campaña no encontrada');
  return c;
}

/** Una a la vez por negocio (o por campaña): dos clics no la escriben ni la programan dos veces. */
async function alone<T>(name: string, busy: string, fn: () => Promise<T>): Promise<T> {
  const r = await exclusively(name, fn);
  if (!r.ran) throw new HttpError(409, busy);
  return r.value;
}
const BUSY = 'Esta campaña se está programando; espera un momento';

/* ------------------------------ Crear ------------------------------ */

/** Cada campaña aparta una conexión a la base mientras escribe la IA: pocas a la vez, para no dejar sin conexiones a lo demás. */
const MAX_WRITING = 3;
let writing = 0;
async function writingSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (writing >= MAX_WRITING) throw new HttpError(503, 'Se están escribiendo varias campañas en este momento; inténtalo en un minuto');
  writing++;
  try { return await fn(); } finally { writing--; }
}

/** Revisa fechas y redes antes de gastar en la IA. */
async function checkInput(accountId: string, input: CampaignInput, tz: string) {
  const days = dayNumber(input.ends_on) - dayNumber(input.starts_on) + 1;
  if (days < 1) throw new HttpError(400, 'La campaña termina antes de empezar');
  if (days > MAX_DAYS) throw new HttpError(400, 'Una campaña dura hasta 3 meses');
  if (days < input.posts) throw new HttpError(400, `Las publicaciones no caben en esas fechas (una por día, son ${days} días): alarga las fechas o pide menos`);
  if (zonedToUtc(input.starts_on, input.time, tz).getTime() < Date.now() + 5 * 60_000) throw new HttpError(400, 'La primera publicación ya pasó: elige otra fecha u hora de inicio');
  if (zonedToUtc(input.ends_on, input.time, tz).getTime() > Date.now() + MAX_AHEAD_DAYS * DAY_MS) throw new HttpError(400, 'Se puede programar hasta un año adelante: elige fechas más cercanas');
  const ids = [...new Set(input.accounts)];
  const accounts = await postableAccounts(accountId, ids);
  if (accounts.length !== ids.length) throw new HttpError(400, 'Una de las redes elegidas no está conectada o no permite publicaciones');
  return accounts;
}

export async function createCampaign(ai: AiProvider, accountId: string, userId: string | null, raw: CampaignInput) {
  const input = { ...raw, name: raw.name || nameFromGoal(raw.goal) };
  const { timezone: tz } = await getSettings(accountId);
  const accounts = await checkInput(accountId, input, tz);
  return writingSlot(() => alone(`social-campaign:${accountId}`, 'Ya se está escribiendo una campaña; espera a que termine', async () => {
    const same = input.client_ref ? await queryOne<{ id: string }>(`SELECT id FROM social_campaigns WHERE account_id = $1 AND client_ref = $2`, [accountId, input.client_ref]) : null;
    if (same) return getCampaign(accountId, same.id);
    const posts = await writeCampaign(ai, accountId, input, input.posts, [...new Set(accounts.map((a) => networkName(a.platform)))]);
    const dates = spreadDays(input.starts_on, input.ends_on, posts.length);
    const drafts = posts.map((p, i) => ({
      input: {
        text: p.text, date: dates[i], time: input.time,
        targets: accounts.map((a) => {
          const rule = POST_RULES[a.platform];
          const limit = rule?.warnAbove ?? rule?.max ?? Infinity;
          return {
            social_account_id: a.id,
            // La versión corta, en cada red donde el texto general no cabe.
            text: [...p.text].length > limit ? p.short_text : null,
            options: rule?.title && p.title ? { title: p.title } : {},
          };
        }),
      },
      plan: { visual: p.visual, review: p.review, rules: p.rules },
    }));
    const id = await createCampaignDrafts(accountId, userId, drafts, async (client) => (await client.query<{ id: string }>(
      `INSERT INTO social_campaigns (account_id, client_ref, name, goal, offer, starts_on, ends_on, created_by, guidelines) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [accountId, input.client_ref ?? null, input.name, input.goal, input.offer, input.starts_on, input.ends_on, userId, input.guidelines])).rows[0].id);
    await logEvent({ level: 'info', source: 'admin', message: `Campaña de redes creada: «${input.name}» (${posts.length} publicaciones en borrador)`, accountId });
    return getCampaign(accountId, id);
  }));
}

/* ------------------------------ Ver ------------------------------ */

const networkName = (platform: string) => networkOf(platform)?.label ?? platform;

/** Lo que falta para poder programar un borrador (vacío: está listo) y lo que conviene saber antes de aprobarlo. */
function checkDraft(p: CampaignPublication): { missing: string[]; warnings: string[] } {
  const gone = p.targets.filter((t) => !t.social_account_id);
  if (gone.length) return { missing: [`Ya no está conectada: ${gone.map((t) => networkName(t.platform)).join(', ')}`], warnings: [] };
  const off = p.targets.filter((t) => !t.connected);
  if (off.length) return { missing: [`Vuelve a conectar en Redes sociales: ${off.map((t) => `${networkName(t.platform)}${t.username ? ` (@${t.username})` : ''}`).join(', ')}`], warnings: [] };
  const { errors, warnings } = validatePublication(
    { text: p.text, media: p.media, targets: p.targets.map((t) => ({ social_account_id: t.social_account_id!, text: t.text, options: t.options })) },
    p.targets.map((t) => ({ id: t.social_account_id!, platform: t.platform, username: t.username, display_name: '', zernio_account_id: '', via: p.via })));
  return {
    missing: [
      ...errors,
      ...(!p.scheduled_for ? ['Elige la fecha y la hora'] : Date.parse(p.scheduled_for) < Date.now() ? ['La fecha ya pasó: elige otra'] : []),
    ],
    warnings,
  };
}
/** Listo: no le falta nada y nadie tiene pendiente confirmar datos ni lineamientos de lo que escribió la IA. */
const isReady = (p: CampaignPublication) => p.status === 'borrador' && !p.plan.review.length && !p.plan.rules.length && !checkDraft(p).missing.length;

const inFlight = (status: string) => ['enviando', 'programada', 'publicando'].includes(status);
const isOut = (status: string) => ['publicada', 'parcial'].includes(status);

export async function listCampaigns(accountId: string) {
  const [{ timezone }, rows] = await Promise.all([getSettings(accountId), query<CampaignRow & { total: number; drafts: number; scheduled: number; published: number; failed: number; next_at: string | null }>(
    `SELECT ${COLUMNS}, count(p.id)::int AS total,
            count(p.id) FILTER (WHERE p.status = 'borrador')::int AS drafts,
            count(p.id) FILTER (WHERE p.status IN ('enviando', 'programada', 'publicando'))::int AS scheduled,
            count(p.id) FILTER (WHERE p.status IN ('publicada', 'parcial'))::int AS published,
            count(p.id) FILTER (WHERE p.status = 'fallida')::int AS failed,
            min(p.scheduled_for) FILTER (WHERE p.status = 'programada') AS next_at
       FROM social_campaigns c LEFT JOIN social_publications p ON p.campaign_id = c.id AND p.account_id = c.account_id
      WHERE c.account_id = $1 GROUP BY c.id ORDER BY c.created_at DESC LIMIT 50`, [accountId])]);
  return { max_posts: MAX_CAMPAIGN_POSTS, timezone, items: rows.map(({ account_id: _a, ...c }) => c) };
}

export async function getCampaign(accountId: string, id: string) {
  const c = await loadCampaign(accountId, id);
  const [{ timezone }, pubs, comments] = await Promise.all([
    getSettings(accountId),
    campaignPublications(accountId, id),
    // Comentarios de la gente en lo que ya salió (los que llegan a Comentarios).
    query<{ publication_id: string; n: number }>(
      `SELECT p.id AS publication_id, count(*)::int AS n
         FROM social_publications p
         JOIN social_publication_targets t ON t.publication_id = p.id AND t.platform_post_id <> ''
         JOIN social_comments m ON m.account_id = t.account_id AND m.social_account_id = t.social_account_id AND m.platform_post_id = t.platform_post_id
        WHERE p.account_id = $1 AND p.campaign_id = $2 AND NOT m.is_own AND m.status <> 'eliminado'
        GROUP BY p.id`, [accountId, id]),
  ]);
  const commentsOf = new Map(comments.map((m) => [m.publication_id, m.n]));
  const posts = pubs.map((p) => ({ ...p, ready: isReady(p), ...(p.status === 'borrador' ? checkDraft(p) : { missing: [], warnings: [] }), comments: commentsOf.get(p.id) ?? 0 }));
  const count = (f: (p: (typeof posts)[number]) => boolean) => posts.filter(f).length;
  return {
    id: c.id, name: c.name, goal: c.goal, offer: c.offer, guidelines: c.guidelines, starts_on: c.starts_on, ends_on: c.ends_on, created_at: c.created_at, timezone, posts,
    summary: {
      total: posts.length,
      ready: count((p) => p.ready),
      incomplete: count((p) => p.status === 'borrador' && !p.ready),
      scheduled: count((p) => inFlight(p.status)),
      published: count((p) => isOut(p.status)),
      failed: count((p) => p.status === 'fallida'),
      comments: posts.reduce((n, p) => n + p.comments, 0),
    },
  };
}

/* ------------------------------ Programar, detener, borrar ------------------------------ */

const inputOf = (p: CampaignPublication, tz: string) => {
  const at = p.scheduled_for ? localParts(new Date(p.scheduled_for), tz) : null;
  return {
    mode: 'schedule' as const, text: p.text, media: p.media, version: p.version, ...(at ? { date: at.date, time: at.time } : {}),
    targets: p.targets.filter((t) => t.social_account_id).map((t) => ({ social_account_id: t.social_account_id, text: t.text, options: t.options })),
  };
};

/** Aplica un cambio a cada publicación; la que no se pudo se queda como estaba y se dice por qué. */
async function eachPost(accountId: string, posts: CampaignPublication[], fn: (p: CampaignPublication) => Promise<unknown>) {
  let done = 0;
  const problems: { id: string; reason: string }[] = [];
  for (const p of posts) {
    try {
      await fn(p);
      done++;
    } catch (e) {
      // Una falla inesperada (se cortó la conexión) tampoco deja a las demás a medias: sobre todo al detener.
      if (!(e instanceof HttpError)) await logEvent({ level: 'warn', source: 'channel', message: `Campaña de redes: una publicación no se pudo cambiar: ${(e as Error)?.message ?? e}`, accountId });
      problems.push({ id: p.id, reason: e instanceof HttpError ? e.message : 'La red no respondió con una publicación; revisa cómo quedó en unos minutos' });
    }
  }
  return { done, problems };
}

/** Lo que la persona tenía en pantalla al aprobar: cada publicación con su versión. */
export const ApprovedSchema = z.object({ id: z.string().uuid(), version: z.number().int() });
type Approved = z.infer<typeof ApprovedSchema>;
const CHANGED = 'Una publicación cambió después de que la revisaste: recarga la página y léela otra vez antes de aprobarla';

/**
 * Programa los borradores listos. A los que les falta algo se quedan como borrador, con lo que les falta. Con `approved`
 * solo salen esos, y solo si siguen como la persona los leyó.
 */
export async function scheduleCampaign(accountId: string, userId: string | null, id: string, approved?: Approved[]) {
  const c = await loadCampaign(accountId, id);
  return alone(`social-campaign:${id}`, BUSY, async () => {
    const { timezone } = await getSettings(accountId);
    const drafts = (await campaignPublications(accountId, id)).filter((p) => p.status === 'borrador');
    const seen = approved && new Map(approved.map((a) => [a.id, a.version]));
    const wanted = drafts.filter((p) => !seen || seen.has(p.id));
    const changed = wanted.filter((p) => seen && seen.get(p.id) !== p.version);
    const ready = wanted.filter((p) => !changed.includes(p) && isReady(p));
    if (!ready.length && changed.length) throw new HttpError(409, CHANGED);
    if (!ready.length) throw new HttpError(409, drafts.length ? 'Todavía no hay publicaciones listas: completa lo que les falta' : 'Esta campaña no tiene borradores por programar');
    const { done, problems } = await eachPost(accountId, ready, (p) => updatePublication(accountId, userId, p.id, inputOf(p, timezone)));
    if (done) await logEvent({ level: 'info', source: 'admin', message: `Campaña de redes «${c.name}»: ${done} publicación(es) programada(s)`, accountId });
    return { scheduled: done, incomplete: drafts.filter((p) => !isReady(p)).length, problems: [...problems, ...changed.map((p) => ({ id: p.id, reason: CHANGED }))], campaign: await getCampaign(accountId, id) };
  });
}

/** Detiene lo que falta por salir: vuelve a borrador (con su fecha, texto y archivos) y se puede programar otra vez. */
export async function stopCampaign(accountId: string, id: string) {
  const c = await loadCampaign(accountId, id);
  return alone(`social-campaign:${id}`, BUSY, async () => {
    const posts = await campaignPublications(accountId, id);
    const waiting = posts.filter((p) => p.status === 'programada');
    // Lo que ya va en camino no se alcanza a detener: se dice, en lugar de dar todo por detenido.
    const leaving = posts.filter((p) => ['enviando', 'publicando'].includes(p.status)).map((p) => ({ id: p.id, reason: 'Una publicación ya se está enviando y no se puede detener' }));
    if (!waiting.length) throw new HttpError(409, 'Esta campaña no tiene publicaciones programadas');
    const { done, problems } = await eachPost(accountId, waiting, (p) => unschedulePublication(accountId, p.id));
    if (done) await logEvent({ level: 'info', source: 'admin', message: `Campaña de redes «${c.name}» detenida: ${done} publicación(es) volvieron a borrador`, accountId });
    return { stopped: done, problems: [...problems, ...leaving], campaign: await getCampaign(accountId, id) };
  });
}

/** Una persona confirmó los datos marcados de una publicación, tal como los leyó, o que la quiere así aunque no siga un lineamiento; queda en el registro quién y cuáles. */
export async function confirmFacts(accountId: string, userId: string | null, id: string, postId: string, version?: number) {
  await loadCampaign(accountId, id);
  const post = (await campaignPublications(accountId, id)).find((p) => p.id === postId && p.status === 'borrador');
  if (!post) throw new HttpError(404, 'Publicación no encontrada');
  if (version !== undefined && version !== post.version) throw new HttpError(409, CHANGED);
  const row = await queryOne(
    `UPDATE social_publications SET plan = plan - 'review' - 'rules', updated_at = now() WHERE id = $1 AND account_id = $2 AND status = 'borrador' AND version = $3 RETURNING id`, [postId, accountId, post.version]);
  if (!row) throw new HttpError(409, CHANGED);
  await logFactsConfirmed(accountId, userId, postId, post.plan.review);
  if (post.plan.rules.length) await logEvent({ level: 'info', source: 'admin', message: `Publicación: se aceptó aunque no siga un lineamiento: ${post.plan.rules.join('; ')}`.slice(0, 500), accountId, details: { publication: postId, user: userId } });
  return getCampaign(accountId, id);
}

/** Quita la campaña y sus borradores. Lo que ya salió se queda en Publicaciones. */
export async function deleteCampaign(accountId: string, id: string) {
  const c = await loadCampaign(accountId, id);
  return alone(`social-campaign:${id}`, BUSY, async () => {
    const posts = await campaignPublications(accountId, id);
    if (posts.some((p) => inFlight(p.status))) throw new HttpError(409, 'Primero detén la campaña: todavía tiene publicaciones por salir');
    for (const p of posts) if (p.status === 'borrador') await deletePublication(accountId, p.id);
    await query(`DELETE FROM social_campaigns WHERE id = $1 AND account_id = $2`, [id, accountId]);
    await logEvent({ level: 'info', source: 'admin', message: `Campaña de redes borrada: «${c.name}»`, accountId });
    return { ok: true };
  });
}
