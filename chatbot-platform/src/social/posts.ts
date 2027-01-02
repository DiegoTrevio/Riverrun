import crypto from 'node:crypto';
import { z } from 'zod';
import { dateStr } from '../dates.js';
import { HttpError } from '../access.js';
import * as astore from '../automation/store.js';
import { zonedToUtc } from '../automation/time.js';
import { ZernioBusyError } from '../channels/zernio-budget.js';
import { clientFor, clientForAccount, idOf, networkOf, ZernioError } from '../channels/zernio.js';
import { query, queryOne, withTransaction } from '../db.js';
import { unsupportedClaims } from '../engine/claims.js';
import { FactCorpus } from '../engine/text.js';
import { logEvent } from '../logs.js';
import { assertLive } from './engagement.js';
import { freshMedia, mediaGone, type PostMedia, validMediaToken } from './media.js';
import { unbackedOffers } from './offer-checks.js';
import { hideProvider } from '../connection-name.js';
import { placeholderIn, unbackedPromises } from './text-checks.js';

/**
 * Publicaciones en las redes (Zernio): el negocio escribe una vez, elige sus cuentas y publica ya o programa. Cada red
 * tiene su propio estado y enlace; Zernio avisa por el webhook (post.*) y, si no avisa, se le pregunta.
 */

/* ------------------------------ Reglas de cada red ------------------------------ */

export interface PostRule {
  /** Caracteres (grafemas) del texto. */
  max: number;
  /** Más que esto se avisa (X: 280 sin Premium). */
  warnAbove?: number;
  /** Foto o video obligatorio ('any') o un video ('video'). */
  mediaRequired?: 'any' | 'video';
  maxMedia?: number;
  noVideo?: boolean;
  /** Título propio de la red (YouTube, Pinterest, Reddit) y su largo. */
  title?: number;
  /** Enlace de destino (Pinterest). */
  link?: boolean;
}

/** Límites de la especificación de Zernio (v1.296.1); Zernio vuelve a validar al recibir la publicación. */
export const POST_RULES: Record<string, PostRule> = {
  twitter: { max: 25000, warnAbove: 280, maxMedia: 4 },
  bluesky: { max: 300, maxMedia: 4 },
  threads: { max: 500, maxMedia: 10 },
  instagram: { max: 2200, mediaRequired: 'any', maxMedia: 20 },
  facebook: { max: 63206, maxMedia: 10 },
  linkedin: { max: 3000, maxMedia: 20 },
  tiktok: { max: 2200, mediaRequired: 'any', maxMedia: 35 },
  youtube: { max: 5000, mediaRequired: 'video', maxMedia: 1, title: 100 },
  pinterest: { max: 800, mediaRequired: 'any', maxMedia: 1, title: 100, link: true },
  googlebusiness: { max: 1500, maxMedia: 1, noVideo: true },
  reddit: { max: 40000, title: 300 },
  telegram: { max: 4096, maxMedia: 10 },
};
/** Publicaciones por hora que salen en una cuenta; Zernio guarda las demás y las saca en cuanto se puede. */
const MAX_PER_HOUR = 25;
/** Lo programado no se cambia en sus últimos minutos (YouTube sube el video antes). */
const EDIT_MARGIN_MIN = (platform: string) => (platform === 'youtube' ? 20 : 2);

const graphemes = (t: string) => {
  try {
    return [...new Intl.Segmenter('es', { granularity: 'grapheme' }).segment(t)].length;
  } catch {
    return [...t].length;
  }
};

/* ------------------------------ Datos que llegan del panel ------------------------------ */

const MediaSchema = z.object({
  url: z.string().url().max(2000),
  type: z.enum(['image', 'video']),
  name: z.string().max(200).default(''),
  size: z.number().int().nonnegative().default(0),
  /** Firma del servidor: solo valen archivos subidos por este negocio. */
  token: z.string().max(200),
  /** La pieza de Contenido o Publicidad de la que salió: así Panorama sabe si muestra algo que ya no se ofrece. */
  asset_id: z.string().uuid().optional(),
});
const TargetSchema = z.object({
  social_account_id: z.string().uuid(),
  /** Texto propio para esta red (vacío o null: el general). */
  text: z.string().max(63206).nullable().optional(),
  options: z.object({ title: z.string().trim().max(300).optional(), link: z.string().trim().url().max(2000).optional().or(z.literal('')) }).default({}),
});
export const PublicationInputSchema = z.object({
  client_ref: z.string().uuid().optional(),
  text: z.string().max(63206).default(''),
  media: z.array(MediaSchema).max(35).default([]),
  targets: z.array(TargetSchema).min(1, 'Elige al menos una red').max(20),
  mode: z.enum(['draft', 'now', 'schedule']).default('draft'),
  /** Fecha y hora en el horario del negocio. */
  date: dateStr('Elige la fecha').optional(),
  time: z.string().regex(/^\d{2}:\d{2}$/, 'Elige la hora').optional(),
  version: z.number().int().optional(),
  /** La persona confirmó los datos que la IA escribió y no están en la información del negocio. */
  facts_confirmed: z.boolean().optional(),
  /** La publicación de la que se duplicó: sus datos por confirmar siguen pendientes en la copia. */
  copy_of: z.string().uuid().optional(),
});
export type PublicationInput = z.infer<typeof PublicationInputSchema>;

function valid<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) throw new HttpError(400, r.error.issues[0]?.message || 'Datos inválidos', r.error.issues.map((i) => `${i.path.join('.') || 'valor'}: ${i.message}`));
  return r.data;
}

/** Por dónde sale una cuenta: Zernio, o directo por Meta (Facebook e Instagram propios). */
export type Via = 'zernio' | 'meta';
interface TargetAccount { id: string; platform: string; username: string; display_name: string; zernio_account_id: string; via: Via }
/** Instagram acepta 20 archivos en su app, pero 10 por su API. */
const DIRECT_MAX_MEDIA = 10;

/** Revisa la publicación contra las reglas de cada red elegida (sin llamar a Zernio). */
export function validatePublication(input: Pick<PublicationInput, 'text' | 'media' | 'targets'>, accounts: TargetAccount[]): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const videos = input.media.filter((m) => m.type === 'video').length;
  for (const t of input.targets) {
    const a = accounts.find((x) => x.id === t.social_account_id);
    if (!a) continue;
    const rule = POST_RULES[a.platform] ?? { max: 2200 };
    const direct = a.via === 'meta';
    const maxMedia = direct ? DIRECT_MAX_MEDIA : rule.maxMedia;
    const name = `${networkOf(a.platform)?.label ?? a.platform}${a.username ? ` (@${a.username})` : ''}`;
    const text = (t.text ?? '').trim() ? t.text! : input.text;
    const n = graphemes(text.trim());
    if (a.platform === 'instagram' && !direct && input.media.some((m) => /\.webp$/i.test(m.url))) errors.push(`${name}: no acepta fotos WEBP; súbela en JPG o PNG`);
    if (!n && !input.media.length) errors.push(`${name}: escribe el texto o agrega una foto o video`);
    if (n > rule.max) errors.push(`${name}: el texto tiene ${n} caracteres y el máximo es ${rule.max}`);
    else if (rule.warnAbove && n > rule.warnAbove) warnings.push(`${name}: más de ${rule.warnAbove} caracteres solo se publica con una cuenta de pago de la red`);
    if (rule.mediaRequired === 'any' && !input.media.length) errors.push(`${name}: necesita una foto o un video`);
    if (rule.mediaRequired === 'video' && !videos) errors.push(`${name}: necesita un video`);
    if (rule.noVideo && videos) errors.push(`${name}: no acepta videos`);
    if (maxMedia !== undefined && input.media.length > maxMedia) errors.push(`${name}: acepta hasta ${maxMedia} archivo${maxMedia === 1 ? '' : 's'}`);
    if (direct && a.platform === 'facebook' && videos && input.media.length > videos) errors.push(`${name}: no acepta fotos y video en la misma publicación`);
    if (videos > 1 && a.platform !== 'tiktok') errors.push(`${name}: solo un video por publicación`);
    const title = t.options?.title ?? '';
    const blank = placeholderIn(text) ?? placeholderIn(title);
    if (blank) errors.push(`${name}: falta completar ${blank}`);
    if (rule.title && graphemes(title) > rule.title) errors.push(`${name}: el título tiene más de ${rule.title} caracteres`);
  }
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}

/* ------------------------------ Dependencias ------------------------------ */

type AlertTeam = (accountId: string, o: { title: string; body: string; link?: string; kind?: string }) => Promise<void>;
const deps: { alertTeam: AlertTeam } = { alertTeam: async () => undefined };
export function configurePosts(o: { alertTeam: AlertTeam }) {
  deps.alertTeam = o.alertTeam;
}

/* ------------------------------ Lectura ------------------------------ */

interface PublicationRow {
  id: string; account_id: string; client_ref: string | null; status: string; text: string; media: any[]; scheduled_for: string | null; timezone: string;
  zernio_post_id: string | null; send_seq: number; sent_at: string | null; busy_until: string | null; version: number; error: string;
  notified_at: string | null; published_at: string | null; created_by: string | null; created_at: string; updated_at: string;
  via: Via; campaign_id: string | null; plan: { visual?: string; review?: string[]; rules?: string[] };
}
interface TargetRow {
  id: string; publication_id: string; social_account_id: string | null; zernio_account_id: string; platform: string; username: string;
  text_override: string | null; options: Record<string, string>; status: string; platform_post_id: string; url: string; error: string; published_at: string | null; status_at: string | null;
  direct_state: { doubt?: boolean };
}

const FINAL = ['publicada', 'parcial', 'fallida', 'cancelada'];
const httpUrl = (u: string) => (/^https?:\/\//i.test(u) ? u : '');

/** Lo que ve el panel (sin ids de Zernio ni de la red) y qué se puede hacer con ella. */
function publicView(p: PublicationRow, targets: TargetRow[]) {
  const soon = p.scheduled_for ? Date.parse(p.scheduled_for) - Date.now() : Infinity;
  const margin = Math.max(...targets.map((t) => EDIT_MARGIN_MIN(t.platform)), 2) * 60_000;
  return {
    id: p.id, via: p.via, status: p.status, text: p.text, media: (p.media ?? []).map((m) => ({ url: m.url, type: m.type, name: m.name ?? '', size: m.size ?? 0, token: m.token ?? '', ...(m.asset_id ? { asset_id: m.asset_id } : {}) })),
    scheduled_for: p.scheduled_for, published_at: p.published_at, created_at: p.created_at, error: p.error && hideProvider(p.error), version: p.version,
    campaign_id: p.campaign_id, plan: { visual: p.plan?.visual ?? '', review: p.plan?.review ?? [], rules: p.plan?.rules ?? [] },
    targets: targets.map((t) => ({
      id: t.id, social_account_id: t.social_account_id, platform: t.platform, username: t.username, status: t.status, url: httpUrl(t.url), error: t.error && hideProvider(t.error),
      text: t.text_override, options: t.options ?? {}, published_at: t.published_at,
    })),
    can: {
      edit: p.status === 'borrador' || (p.status === 'programada' && soon > margin),
      cancel: p.status === 'borrador' || (p.status === 'programada' && soon > margin),
      // Directo: lo que Meta no confirmó no se reintenta (podría salir dos veces).
      retry: (p.status === 'fallida' || p.status === 'parcial') && (p.via === 'meta' ? targets.some((t) => t.status === 'fallida' && !t.direct_state?.doubt) : !!p.zernio_post_id),
      delete: p.status === 'borrador' || FINAL.includes(p.status),
    },
  };
}

async function loadPublication(accountId: string, id: string) {
  const p = await queryOne<PublicationRow>(`SELECT * FROM social_publications WHERE id = $1 AND account_id = $2`, [id, accountId]);
  if (!p) throw new HttpError(404, 'Publicación no encontrada');
  const targets = await query<TargetRow>(`SELECT * FROM social_publication_targets WHERE publication_id = $1 ORDER BY created_at, platform`, [p.id]);
  return { p, targets };
}

export async function getPublication(accountId: string, id: string) {
  const { p, targets } = await loadPublication(accountId, id);
  return publicView(p, targets);
}

/** Cuentas del negocio donde se puede publicar (conectadas y de una red con publicaciones). */
export async function postableAccounts(accountId: string, ids?: string[]): Promise<TargetAccount[]> {
  const rows = await query<TargetAccount & { picture: string }>(
    `SELECT id, platform, username, display_name, picture, zernio_account_id, via FROM social_accounts
      WHERE account_id = $1 AND status = 'active' ${ids ? 'AND id = ANY($2::uuid[])' : ''} ORDER BY connected_at`, ids ? [accountId, ids] : [accountId]);
  return rows.filter((r) => networkOf(r.platform)?.posts);
}

export const ListFilterSchema = z.object({
  /** Mes a mostrar (YYYY-MM, en el horario del negocio); sin él, lo próximo y lo reciente. */
  month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
});

/** Las publicaciones de una campaña, en el orden en que salen. */
export async function campaignPublications(accountId: string, campaignId: string) {
  const pubs = await query<PublicationRow>(
    `SELECT * FROM social_publications WHERE account_id = $1 AND campaign_id = $2 ORDER BY scheduled_for NULLS LAST, created_at, id`, [accountId, campaignId]);
  const targets = pubs.length ? await query<TargetRow>(`SELECT * FROM social_publication_targets WHERE publication_id = ANY($1::uuid[]) ORDER BY created_at, platform`, [pubs.map((p) => p.id)]) : [];
  const usable = new Set((await postableAccounts(accountId)).map((a) => a.id));
  return pubs.map((p) => {
    const view = publicView(p, targets.filter((t) => t.publication_id === p.id));
    // `connected`: la red sigue conectada; si no, programar fallaría y hay que decirlo antes.
    return { ...view, targets: view.targets.map((t) => ({ ...t, connected: !!t.social_account_id && usable.has(t.social_account_id) })), timezone: p.timezone };
  });
}
export type CampaignPublication = Awaited<ReturnType<typeof campaignPublications>>[number];

export async function listPublications(accountId: string, f: z.infer<typeof ListFilterSchema>) {
  const tz = (await astore.getSettings(accountId)).timezone;
  const params: unknown[] = [accountId];
  let where = '';
  if (f.month) {
    const [y, m] = f.month.split('-').map(Number);
    const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
    params.push(zonedToUtc(`${f.month}-01`, '00:00', tz), zonedToUtc(`${next}-01`, '00:00', tz));
    where = `AND coalesce(scheduled_for, published_at, created_at) >= $2 AND coalesce(scheduled_for, published_at, created_at) < $3`;
  }
  const pubs = await query<PublicationRow>(
    `SELECT * FROM social_publications WHERE account_id = $1 ${where} ORDER BY coalesce(scheduled_for, published_at, created_at) DESC LIMIT 300`, params);
  const targets = pubs.length ? await query<TargetRow>(`SELECT * FROM social_publication_targets WHERE publication_id = ANY($1::uuid[]) ORDER BY created_at, platform`, [pubs.map((p) => p.id)]) : [];
  const accounts = await postableAccounts(accountId);
  return {
    timezone: tz,
    items: pubs.map((p) => publicView(p, targets.filter((t) => t.publication_id === p.id))),
    accounts: accounts.map((a: any) => ({ id: a.id, via: a.via, platform: a.platform, username: a.username, display_name: a.display_name, picture: httpUrl(a.picture ?? '') })),
    rules: POST_RULES,
  };
}

/* ------------------------------ Crear, cambiar, cancelar ------------------------------ */

export async function isPaused(accountId: string): Promise<boolean> {
  const a = await queryOne<{ active: boolean; status: string }>(`SELECT active, status FROM accounts WHERE id = $1`, [accountId]);
  return !a?.active || a.status === 'paused';
}
/** Un negocio suspendido o en pausa no publica (como con los mensajes). */
async function assertActiveAccount(accountId: string) {
  if (await isPaused(accountId)) throw new HttpError(403, 'Tu cuenta está en pausa: no se puede publicar en las redes');
}

/** Valida todo lo que no depende de Zernio y devuelve lo necesario para guardar. */
async function prepare(accountId: string, input: PublicationInput) {
  const accounts = await postableAccounts(accountId, input.targets.map((t) => t.social_account_id));
  const missing = input.targets.filter((t) => !accounts.some((a) => a.id === t.social_account_id));
  if (missing.length) throw new HttpError(400, 'Una de las redes elegidas no está conectada o no permite publicaciones');
  if (new Set(input.targets.map((t) => t.social_account_id)).size !== input.targets.length) throw new HttpError(400, 'Elegiste la misma cuenta dos veces');
  for (const m of input.media) {
    if (!validMediaToken(accountId, m)) throw new HttpError(400, 'Un archivo no se subió desde aquí: vuelve a subirlo');
  }
  const { errors, warnings } = validatePublication(input, accounts);
  // Un borrador puede quedar incompleto; publicar o programar no.
  if (errors.length && input.mode !== 'draft') throw new HttpError(400, errors[0], errors);
  const tz = (await astore.getSettings(accountId)).timezone;
  let scheduledFor: Date | null = null;
  if (input.mode === 'schedule' || (input.mode === 'draft' && input.date && input.time)) {
    if (!input.date || !input.time) throw new HttpError(400, 'Elige la fecha y la hora');
    scheduledFor = zonedToUtc(input.date, input.time, tz);
    // "31 de febrero" o "25:00" no se corren al día siguiente: la fecha debe existir tal cual en el horario del negocio.
    const back = Number.isNaN(scheduledFor.getTime()) ? '' : new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(scheduledFor).replace(', ', 'T');
    if (back !== `${input.date}T${input.time}`) throw new HttpError(400, 'Fecha u hora no válida');
    const margin = Math.max(...accounts.map((a) => EDIT_MARGIN_MIN(a.platform))) * 60_000;
    if (input.mode === 'schedule' && scheduledFor.getTime() < Date.now() + margin) throw new HttpError(400, `Programa al menos ${margin / 60_000} minutos después de ahora`);
    if (scheduledFor.getTime() > Date.now() + 366 * 86400_000) throw new HttpError(400, 'Se puede programar hasta un año adelante');
  }
  if (input.mode !== 'draft') {
    // Cuenta la hora en que salen, no la hora en que se programaron: un mes de contenido se puede programar de una vez.
    const busy = await query<{ n: number }>(
      `SELECT count(*)::int AS n FROM social_publication_targets t JOIN social_publications p ON p.id = t.publication_id
        WHERE t.social_account_id = ANY($1::uuid[]) AND p.via = 'zernio' AND p.status NOT IN ('borrador', 'cancelada')
          AND coalesce(p.scheduled_for, p.published_at, p.sent_at, p.created_at) BETWEEN $2::timestamptz - interval '1 hour' AND $2::timestamptz
        GROUP BY t.social_account_id`, [accounts.map((a) => a.id), scheduledFor ?? new Date()]);
    if (busy.some((b) => b.n >= MAX_PER_HOUR)) warnings.push(`Una de tus cuentas ya tiene ${MAX_PER_HOUR} publicaciones en esa hora (el máximo): esta podría salir un poco después.`);
  }
  return { accounts, warnings, scheduledFor, tz };
}

async function insertTargets(client: { query: (sql: string, params: unknown[]) => Promise<unknown> }, accountId: string, pubId: string, input: PublicationInput, accounts: TargetAccount[]) {
  for (const t of input.targets) {
    const a = accounts.find((x) => x.id === t.social_account_id)!;
    const options = Object.fromEntries(Object.entries(t.options ?? {}).filter(([, v]) => typeof v === 'string' && v.trim()));
    await client.query(
      `INSERT INTO social_publication_targets (publication_id, account_id, social_account_id, zernio_account_id, platform, username, text_override, options)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [pubId, accountId, a.id, a.zernio_account_id, a.platform, a.username, (t.text ?? '').trim() ? t.text : null, JSON.stringify(options)]);
  }
}

/**
 * Una publicación sale por una sola vía. La que mezcla cuentas de Zernio y directas se separa, primero la de Zernio: si
 * la rechaza, todavía no salió nada.
 */
async function splitByVia(accountId: string, input: PublicationInput): Promise<{ via: Via; input: PublicationInput }[]> {
  const direct = new Set((await postableAccounts(accountId, input.targets.map((t) => t.social_account_id))).filter((a) => a.via === 'meta').map((a) => a.id));
  // Una cuenta que no se encontró se queda con las de Zernio: `prepare` dice que no está conectada.
  const parts = (['zernio', 'meta'] as const).map((via) => ({ via, input: { ...input, targets: input.targets.filter((t) => direct.has(t.social_account_id) === (via === 'meta')) } }));
  return parts.filter((x) => x.input.targets.length);
}
const SPLIT_NOTE = 'Se guardó como dos publicaciones: una sale directo en Facebook e Instagram y la otra por tus demás redes.';

/** Id fijo derivado de otro: el mismo formulario dos veces tampoco repite la segunda mitad. */
function derivedRef(seed: string): string {
  const b = crypto.createHash('sha256').update(seed).digest().subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  return b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

type Tx = Parameters<Parameters<typeof withTransaction>[0]>[0];

/** Guarda la publicación con sus redes; null si ese formulario ya se había guardado. */
async function insertPublication(client: Tx, accountId: string, userId: string | null, input: PublicationInput,
  ready: { accounts: TargetAccount[]; scheduledFor: Date | null; tz: string }, o: { campaignId?: string; plan?: { visual?: string; review?: string[]; rules?: string[] } } = {}): Promise<string | null> {
  const row = await client.query<{ id: string }>(
    `INSERT INTO social_publications (account_id, client_ref, text, media, scheduled_for, timezone, created_by, campaign_id, plan, via)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (account_id, client_ref) DO NOTHING RETURNING id`,
    [accountId, input.client_ref ?? null, input.text, JSON.stringify(input.media), ready.scheduledFor, ready.tz, userId, o.campaignId ?? null, JSON.stringify(o.plan ?? {}), ready.accounts[0].via]);
  if (!row.rows[0]) return null;
  await insertTargets(client, accountId, row.rows[0].id, input, ready.accounts);
  return row.rows[0].id;
}

/** Los borradores de una campaña, todos o ninguno: `begin` crea la campaña en la misma transacción y da su id. */
export async function createCampaignDrafts(accountId: string, userId: string | null, posts: { input: unknown; plan: { visual: string; review: string[]; rules: string[] } }[], begin: (client: Tx) => Promise<string>): Promise<string> {
  await assertActiveAccount(accountId);
  const inputs = posts.map((p) => ({ input: { ...valid(PublicationInputSchema, p.input), mode: 'draft' as const }, plan: p.plan }));
  const parts = (await Promise.all(inputs.map(async (p) => (await splitByVia(accountId, p.input)).map((x) => ({ input: x.input, plan: p.plan }))))).flat();
  const ready = await Promise.all(parts.map(async (p) => ({ ...p, ...(await prepare(accountId, p.input)) })));
  return withTransaction(async (client) => {
    const id = await begin(client);
    for (const r of ready) await insertPublication(client, accountId, userId, r.input, r, { campaignId: id, plan: r.plan });
    return id;
  });
}

export async function createPublication(accountId: string, userId: string | null, raw: unknown) {
  const input = valid(PublicationInputSchema, raw);
  const parts = await splitByVia(accountId, input);
  if (parts.length < 2) return { ...(await createOne(accountId, userId, input)), also: [] as string[] };
  // Las dos se revisan antes de mandar la primera.
  for (const x of parts) await prepare(accountId, x.input);
  const first = await createOne(accountId, userId, parts[0].input);
  const second = await createOne(accountId, userId, { ...parts[1].input, client_ref: input.client_ref && derivedRef(`${input.client_ref}:${parts[1].via}`) });
  return { ...first, warnings: [...new Set([...first.warnings, ...second.warnings]), SPLIT_NOTE], also: [second.id] };
}

type Plan = PublicationRow['plan'];
async function createOne(accountId: string, userId: string | null, input: PublicationInput, from?: { campaignId: string | null; plan: Plan }): Promise<ReturnType<typeof publicView> & { warnings: string[] }> {
  await assertActiveAccount(accountId);
  if (input.mode !== 'draft') assertLive();
  const copied = from ? { plan: from.plan } : input.copy_of ? await queryOne<{ plan: PublicationRow['plan'] }>(`SELECT plan FROM social_publications WHERE id = $1 AND account_id = $2`, [input.copy_of, accountId]) : null;
  const facts = pendingFacts(copied?.plan?.review ?? [], input);
  assertFactsReady(facts, input.mode);
  const { accounts, warnings, scheduledFor, tz } = await prepare(accountId, input);
  const created = await withTransaction(async (client) => {
    return insertPublication(client, accountId, userId, input, { accounts, scheduledFor, tz }, {
      campaignId: from?.campaignId ?? undefined, plan: { ...from?.plan, review: facts.length ? facts : undefined },
    });
  });
  if (!created) {
    const existing = (await queryOne<PublicationRow>(`SELECT * FROM social_publications WHERE account_id = $1 AND client_ref = $2`, [accountId, input.client_ref]))!;
    // El mismo formulario otra vez después de que la red lo rechazó (y quizá con cambios): se guarda y se envía de nuevo.
    if (existing.status === 'borrador' && existing.error && !existing.busy_until) return updateOne(accountId, userId, existing, { ...input, version: existing.version });
    // Si no, es el mismo envío dos veces: la misma publicación.
    return { ...(await getPublication(accountId, existing.id)), warnings };
  }
  await logEvent({ level: 'info', source: 'admin', message: `Publicación ${input.mode === 'draft' ? 'guardada como borrador' : input.mode === 'now' ? 'enviada a publicar' : 'programada'} (${accounts.length} red${accounts.length === 1 ? '' : 'es'})`, accountId });
  if (input.facts_confirmed) await logFactsConfirmed(accountId, userId, created, copied?.plan?.review ?? []);
  if (input.mode !== 'draft') await send(accountId, created, input.mode === 'now');
  return { ...(await getPublication(accountId, created)), warnings };
}

/** Destinos tal como se mandan a Zernio, a partir de lo que llegó del panel. */
const inputTargets = (input: PublicationInput, accounts: TargetAccount[]): BodyTarget[] => input.targets.map((t) => {
  const a = accounts.find((x) => x.id === t.social_account_id)!;
  return { platform: a.platform, zernio_account_id: a.zernio_account_id, text_override: (t.text ?? '').trim() ? t.text! : null, options: Object.fromEntries(Object.entries(t.options ?? {}).filter(([, v]) => typeof v === 'string' && v.trim())) as Record<string, string> };
});

/** Datos por confirmar que siguen en los textos: agregar una foto o cambiar otra frase no los da por buenos. */
function pendingFacts(review: string[], input: PublicationInput): string[] {
  if (!review.length || input.facts_confirmed) return [];
  const none = new FactCorpus([]);
  const texts = [input.text, ...input.targets.flatMap((t) => [t.text ?? '', ...Object.values(t.options ?? {}).map((v) => String(v ?? ''))])].filter((t) => t.trim());
  const present = new Set(texts.flatMap((t) => [...none.unverified(t, none), ...unbackedOffers(t, []), ...unsupportedClaims(t, []), ...unbackedPromises(t, [])]));
  return review.filter((r) => present.has(r));
}

/** Queda registrado quién dio por ciertos los datos marcados y cuáles eran. */
export async function logFactsConfirmed(accountId: string, userId: string | null, publicationId: string, facts: string[]) {
  if (facts.length) await logEvent({ level: 'info', source: 'admin', message: `Publicación: se confirmó como cierto ${facts.join(', ')}`, accountId, details: { publication: publicationId, user: userId } });
}

function assertFactsReady(facts: string[], mode: PublicationInput['mode']) {
  if (facts.length && mode !== 'draft') throw new HttpError(400, `Corrige o confirma los datos que no están en la información de tu negocio: ${facts.join(', ')}`);
}

/**
 * Cambia una publicación. Si ya está en Zernio (programada, o borrador que estuvo programado), primero se cambia allá
 * (PUT con todo: texto, archivos, redes y hora, o "publicar ya", o pasarla a borrador) y solo si Zernio la acepta se
 * guarda aquí: si falla, la publicación queda como estaba en los dos lados. No se borra para volver a crearla (Zernio
 * borraría también sus archivos).
 */
export async function updatePublication(accountId: string, userId: string | null, id: string, raw: unknown) {
  const input = valid(PublicationInputSchema, raw);
  const { p } = await loadPublication(accountId, id);
  const parts = await splitByVia(accountId, input);
  const own = parts.find((x) => x.via === p.via);
  const rest = parts.find((x) => x !== own);
  if (!own && p.zernio_post_id) throw new HttpError(409, 'Esta publicación ya estaba programada en tus otras redes: cancélala y crea una nueva para publicar directo');
  if (!own || !rest) return updateOne(accountId, userId, p, input);
  await prepare(accountId, rest.input);
  const first = await updateOne(accountId, userId, p, own.input);
  const second = await createOne(accountId, userId, { ...rest.input, client_ref: derivedRef(`${p.id}:${p.version}:${rest.via}`) }, { campaignId: p.campaign_id, plan: p.plan });
  return { ...first, warnings: [...new Set([...first.warnings, ...second.warnings]), SPLIT_NOTE] };
}

async function updateOne(accountId: string, userId: string | null, loaded: PublicationRow, input: PublicationInput): Promise<ReturnType<typeof publicView> & { warnings: string[] }> {
  const { p, targets } = await loadPublication(accountId, loaded.id);
  if (input.version !== undefined && input.version !== p.version) throw new HttpError(409, 'Alguien más cambió esta publicación: recarga la página');
  if (!publicView(p, targets).can.edit) throw new HttpError(409, p.status === 'programada' ? 'Ya está por publicarse: no se puede cambiar' : 'Esta publicación ya no se puede cambiar');
  await assertActiveAccount(accountId);
  if (input.mode !== 'draft' || p.zernio_post_id) assertLive();
  const facts = pendingFacts(publicView(p, targets).plan.review, input);
  assertFactsReady(facts, input.mode);
  // El aviso de lineamientos se quita cuando una persona cambia el texto o la programa; agregar una foto no lo resuelve.
  const shorter = new Set(targets.map((t) => (t.text_override ?? '').trim()));
  const rulesSeen = input.mode !== 'draft' || input.text.trim() !== p.text.trim() || input.targets.some((t) => t.text?.trim() && !shorter.has(t.text.trim()));
  const { accounts, warnings, scheduledFor, tz } = await prepare(accountId, input);
  // Apartada mientras se cambia: dos cambios a la vez (o un cambio y un envío) no se pisan.
  const claimed = await queryOne<PublicationRow>(
    `UPDATE social_publications SET busy_until = now() + interval '6 minutes'
      WHERE id = $1 AND version = $2 AND status IN ('borrador', 'programada') AND (busy_until IS NULL OR busy_until < now()) RETURNING *`, [p.id, p.version]);
  if (!claimed) throw new HttpError(409, 'Esta publicación se está enviando o alguien más la cambió: recarga la página');
  const saveLocal = () => withTransaction(async (client) => {
    await client.query(`UPDATE social_publications SET text = $2, media = $3, scheduled_for = $4, timezone = $5, error = '', plan = (CASE WHEN $6::jsonb = '[]'::jsonb THEN plan - 'review' ELSE jsonb_set(plan, '{review}', $6::jsonb) END) - $7::text[], version = version + 1, updated_at = now() WHERE id = $1`,
      [p.id, input.text, JSON.stringify(input.media), scheduledFor, tz, JSON.stringify(facts), rulesSeen ? ['rules'] : []]);
    // Directo no hay nada que cambiar en la red: lo programado deja de estarlo hasta que se vuelva a programar abajo.
    await client.query(`UPDATE social_publications SET via = $2, sent_at = CASE WHEN zernio_post_id IS NULL THEN sent_at ELSE now() END, status = CASE WHEN 'meta' IN ($2, via) THEN 'borrador' ELSE status END WHERE id = $1`, [p.id, accounts[0].via]);
    await client.query(`DELETE FROM social_publication_targets WHERE publication_id = $1`, [p.id]);
    await insertTargets(client, accountId, p.id, input, accounts);
  });
  let sendAfter = false;
  try {
    if (claimed.zernio_post_id) {
      const when = input.mode === 'now' ? 'now' : input.mode === 'schedule' ? 'schedule' : 'draft';
      const media = await zcall(() => freshMedia(accountId, p.id, input.media));
      await keepClaim(p.id);
      const body = { ...bodyOf({ ...claimed, text: input.text, media, scheduled_for: scheduledFor, timezone: tz }, inputTargets(input, accounts), when), isDraft: when === 'draft' };
      const r = await changeInZernio(p.id, () => clientForAccount(accountId).call<any>('PUT', `/posts/${enc(claimed.zernio_post_id!)}`, body, { timeoutMs: 120_000, scopedLimits: true }));
      await saveLocal();
      await applyPost(p.id, r?.post ?? r, { event: 'update' });
      if (when === 'draft') await query(`UPDATE social_publications SET status = 'borrador' WHERE id = $1`, [p.id]);
    } else {
      await saveLocal();
      sendAfter = input.mode !== 'draft';
    }
  } finally {
    await query(`UPDATE social_publications SET busy_until = NULL WHERE id = $1`, [p.id]);
  }
  if (input.facts_confirmed) await logFactsConfirmed(accountId, userId, p.id, p.plan?.review ?? []);
  if (sendAfter) await send(accountId, p.id, input.mode === 'now');
  else await scheduleFollowUp(p.id);
  return { ...(await getPublication(accountId, p.id)), warnings };
}

/**
 * Regresa a borrador una publicación programada, tal como está. No pide que sus redes sigan conectadas ni que la cuenta
 * esté activa: detener debe servir justo cuando algo anda mal. `reason` se muestra en el borrador.
 */
export async function unschedulePublication(accountId: string, id: string, reason = '') {
  const { p, targets } = await loadPublication(accountId, id);
  if (p.status !== 'programada' || !publicView(p, targets).can.cancel) throw new HttpError(409, 'Ya no se puede detener: está publicándose o ya salió');
  const claimed = await queryOne<PublicationRow>(
    `UPDATE social_publications SET busy_until = now() + interval '6 minutes'
      WHERE id = $1 AND version = $2 AND status = 'programada' AND (busy_until IS NULL OR busy_until < now()) RETURNING *`, [p.id, p.version]);
  if (!claimed) throw new HttpError(409, 'Esta publicación se está enviando; inténtalo en un momento');
  try {
    if (claimed.zernio_post_id) {
      // Que un archivo no se pueda renovar no impide detener: va con su dirección de siempre.
      const media = await freshMedia(accountId, p.id, claimed.media ?? []).catch((): PostMedia[] => claimed.media ?? []);
      await keepClaim(p.id);
      const body = { ...bodyOf({ ...claimed, media }, targets, 'draft'), isDraft: true };
      await changeInZernio(p.id, () => clientForAccount(accountId).call('PUT', `/posts/${enc(claimed.zernio_post_id!)}`, body, { timeoutMs: 120_000, scopedLimits: true }));
    }
    await query(`UPDATE social_publications SET status = 'borrador', error = $2, version = version + 1, updated_at = now() WHERE id = $1`, [p.id, reason]);
    await query(`UPDATE social_publication_targets SET status = 'pendiente', updated_at = now() WHERE publication_id = $1`, [p.id]);
  } finally {
    await query(`UPDATE social_publications SET busy_until = NULL WHERE id = $1`, [p.id]);
  }
}

/** Con cuánta anticipación se retira lo programado de una cuenta en pausa: lo de más adelante sigue en pie por si paga antes. */
const HOLD_AHEAD_MIN = 120;
export const HELD = 'No salió porque tu cuenta está en pausa. Reactívala y vuelve a programarla.';
let holding = false;

async function tellHeld(accountId: string, text: string) {
  const start = `${text.slice(0, 80)}${text.length > 80 ? '…' : ''}`;
  await deps.alertTeam(accountId, {
    title: '⚠️ Una publicación no saldrá: tu cuenta está en pausa',
    body: `"${start}" quedó como borrador en Publicaciones. Reactiva tu cuenta y vuelve a programarla.`,
    link: '#/publicaciones', kind: 'social_alert',
  });
}

/**
 * Lo programado vive en Zernio y sale solo a su hora, aunque la cuenta ya esté en pausa o desactivada: antes de que
 * salga se regresa a borrador y se avisa al equipo. La que falla (Zernio caído) se intenta otra vez en la siguiente
 * vuelta, sin detener a las demás. Devuelve cuántas detuvo.
 */
export async function holdPausedPublications(): Promise<number> {
  if (holding) return 0;
  holding = true;
  try {
    const due = await query<{ id: string; account_id: string; text: string; scheduled_for: string; platforms: string[] }>(
      `SELECT p.id, p.account_id, p.text, p.scheduled_for, array(SELECT t.platform FROM social_publication_targets t WHERE t.publication_id = p.id) AS platforms
         FROM social_publications p JOIN accounts a ON a.id = p.account_id
        WHERE p.status = 'programada' AND (NOT a.active OR a.status = 'paused') AND (p.busy_until IS NULL OR p.busy_until < now())
          AND p.scheduled_for > now() AND p.scheduled_for <= now() + make_interval(mins => $1) ORDER BY p.scheduled_for`, [HOLD_AHEAD_MIN]);
    let held = 0;
    for (const p of due) {
      // En sus últimos minutos ya no se puede cambiar: la red la está recibiendo.
      if (Date.parse(p.scheduled_for) - Date.now() <= Math.max(2, ...p.platforms.map(EDIT_MARGIN_MIN)) * 60_000) continue;
      try {
        // Pudo pagar mientras se detenían las anteriores.
        if (!(await isPaused(p.account_id))) continue;
        await unschedulePublication(p.account_id, p.id, HELD);
        held++;
        await tellHeld(p.account_id, p.text);
      } catch (e) {
        await logEvent({ level: 'warn', source: 'channel', message: `Cuenta en pausa: no se pudo detener (o avisar de) una publicación programada: ${(e as Error)?.message ?? e}`, accountId: p.account_id });
      }
    }
    return held;
  } finally {
    holding = false;
  }
}

export async function cancelPublication(accountId: string, id: string) {
  const { p, targets } = await loadPublication(accountId, id);
  if (!publicView(p, targets).can.cancel) throw new HttpError(409, 'Ya no se puede cancelar: está publicándose o ya salió');
  // Se vuelve a revisar el estado al apartarla: un envío que terminó entre medio no se cancela solo aquí.
  const claimed = await queryOne<PublicationRow>(
    `UPDATE social_publications SET busy_until = now() + interval '3 minutes'
      WHERE id = $1 AND status IN ('borrador', 'programada') AND (busy_until IS NULL OR busy_until < now()) RETURNING *`, [p.id]);
  if (!claimed) throw new HttpError(409, 'Esta publicación se está enviando; inténtalo en un momento');
  try {
    if (claimed.zernio_post_id) {
      await zcall(() => clientForAccount(accountId).call('DELETE', `/posts/${enc(claimed.zernio_post_id!)}`).catch((e) => { if (!(e instanceof ZernioError && e.status === 404)) throw e; }));
      await mediaGone(accountId, claimed.media ?? []);
    }
    await query(`UPDATE social_publications SET status = 'cancelada', updated_at = now(), version = version + 1 WHERE id = $1`, [p.id]);
    await query(`UPDATE social_publication_targets SET status = 'cancelada', updated_at = now() WHERE publication_id = $1 AND status IN ('pendiente', 'publicando')`, [p.id]);
  } finally {
    await query(`UPDATE social_publications SET busy_until = NULL WHERE id = $1`, [p.id]);
  }
  return getPublication(accountId, p.id);
}

/** Vuelve a intentar las redes que fallaron (Zernio reintenta la publicación completa). */
export async function retryPublication(accountId: string, id: string) {
  const { p } = await loadPublication(accountId, id);
  if (!['fallida', 'parcial'].includes(p.status) || (p.via === 'zernio' && !p.zernio_post_id)) throw new HttpError(409, 'Solo se reintenta una publicación que falló');
  await assertActiveAccount(accountId);
  assertLive();
  if (p.via === 'meta') {
    await retryDirect(p);
    return getPublication(accountId, p.id);
  }
  const claimed = await query(`UPDATE social_publications SET busy_until = now() + interval '3 minutes', notified_at = NULL, sent_at = now() WHERE id = $1 AND status IN ('fallida', 'parcial') AND (busy_until IS NULL OR busy_until < now()) RETURNING id`, [p.id]);
  if (!claimed.length) throw new HttpError(409, 'Ya se está reintentando');
  try {
    const r = await zcall(() => clientForAccount(accountId).call<any>('POST', `/posts/${enc(p.zernio_post_id!)}/retry`, {}, { timeoutMs: 120_000, scopedLimits: true }));
    await query(`UPDATE social_publications SET error = '' WHERE id = $1`, [p.id]);
    await applyPost(p.id, r?.post ?? r, { event: 'retry' });
  } finally {
    await query(`UPDATE social_publications SET busy_until = NULL WHERE id = $1`, [p.id]);
  }
  await scheduleCheck(p.id, new Date(Date.now() + 10 * 60_000));
  return getPublication(accountId, p.id);
}

/** Quita la publicación de la lista (lo programado primero se cancela; un borrador que estuvo en Zernio se quita allá). */
export async function deletePublication(accountId: string, id: string) {
  const { p, targets } = await loadPublication(accountId, id);
  if (!publicView(p, targets).can.delete) throw new HttpError(409, p.status === 'programada' ? 'Primero cancélala' : 'Espera a que termine de publicarse');
  if (p.status === 'borrador' && p.zernio_post_id) {
    await zcall(() => clientForAccount(accountId).call('DELETE', `/posts/${enc(p.zernio_post_id!)}`).catch((e) => { if (!(e instanceof ZernioError && e.status === 404)) throw e; }));
    await mediaGone(accountId, p.media ?? []);
  }
  const gone = await query(`DELETE FROM social_publications WHERE id = $1 AND account_id = $2 AND status IN ('borrador', 'publicada', 'parcial', 'fallida', 'cancelada') AND (busy_until IS NULL OR busy_until < now()) RETURNING id`, [p.id, accountId]);
  if (!gone.length) throw new HttpError(409, 'Esta publicación se está enviando; inténtalo en un momento');
  return { ok: true };
}

/* ------------------------------ Envío a Zernio ------------------------------ */

const enc = encodeURIComponent;

interface BodyTarget { platform: string; zernio_account_id: string; text_override: string | null; options: Record<string, string> }

/**
 * Cuerpo de Zernio: texto, archivos, una entrada por cuenta (con su texto y opciones), la hora (o "ya") y en metadata el
 * id de la publicación con su número de envío (así un evento de un envío anterior no se confunde con el actual). El
 * externalId es por donde se puede buscar en Zernio (metadata no se puede filtrar).
 */
function bodyOf(p: { id: string; text: string; media: PostMedia[]; scheduled_for: string | Date | null; timezone: string; send_seq: number }, targets: BodyTarget[], when: 'now' | 'schedule' | 'draft') {
  return {
    content: p.text,
    mediaItems: (p.media ?? []).map((m) => ({ url: m.url, type: m.type })),
    platforms: targets.map((t) => {
      const data: Record<string, unknown> = {};
      if (t.options?.title && POST_RULES[t.platform]?.title) data.title = t.options.title;
      if (t.options?.link && POST_RULES[t.platform]?.link) data.link = t.options.link;
      // TikTok: va a la bandeja de la cuenta (Creator Inbox) y se termina en la app; publicar directo pide permisos y
      // datos de privacidad de cada creador.
      if (t.platform === 'tiktok') data.draft = true;
      return { platform: t.platform, accountId: t.zernio_account_id, ...(t.text_override ? { customContent: t.text_override } : {}), ...(Object.keys(data).length ? { platformSpecificData: data } : {}) };
    }),
    metadata: { publication_id: p.id, send_seq: p.send_seq },
    externalId: p.id,
    ...(when === 'now' ? { publishNow: true } : when === 'schedule' && p.scheduled_for ? { scheduledFor: new Date(p.scheduled_for).toISOString(), timezone: p.timezone || 'UTC' } : {}),
  };
}

/* ------------------------------ Envío directo (Meta, sin Zernio) ------------------------------ */

/** El trabajo que publica directo: src/social/direct-posts.ts. */
export const DIRECT_JOB = 'social_direct_post';
const directJob = (accountId: string, pubId: string, at: Date, client: Tx) =>
  astore.scheduleJob({ account_id: accountId, type: DIRECT_JOB, payload: { publication_id: pubId }, run_at: at, dedupe_key: `${DIRECT_JOB}:${pubId}` }, client);

/** La deja publicándose o programada, junto con el trabajo que la saca a su hora (los dos o ninguno). */
async function queueDirect(accountId: string, pubId: string, now: boolean) {
  await withTransaction(async (client) => {
    const row = (await client.query<{ scheduled_for: Date | null }>(
      `UPDATE social_publications SET status = CASE WHEN $2::boolean THEN 'publicando' ELSE 'programada' END, scheduled_for = CASE WHEN $2::boolean THEN NULL ELSE scheduled_for END,
          sent_at = now(), error = '', notified_at = NULL, updated_at = now()
        WHERE id = $1 AND via = 'meta' AND status = 'borrador' AND (busy_until IS NULL OR busy_until < now()) RETURNING scheduled_for`, [pubId, now])).rows[0];
    if (!row) throw new HttpError(409, 'Esta publicación ya se está enviando');
    await directJob(accountId, pubId, row.scheduled_for ? new Date(row.scheduled_for) : new Date(), client);
  });
}

/** Otra vez solo las redes que Meta rechazó; las que no confirmó se quedan como están. */
async function retryDirect(p: PublicationRow) {
  await withTransaction(async (client) => {
    const row = (await client.query(
      `UPDATE social_publications SET status = 'publicando', notified_at = NULL, error = '', updated_at = now()
        WHERE id = $1 AND status IN ('fallida', 'parcial') AND (busy_until IS NULL OR busy_until < now()) RETURNING id`, [p.id])).rows[0];
    if (!row) throw new HttpError(409, 'Ya se está reintentando');
    const again = (await client.query(
      `UPDATE social_publication_targets SET status = 'pendiente', error = '', direct_state = '{}', updated_at = now()
        WHERE publication_id = $1 AND status = 'fallida' AND NOT coalesce((direct_state->>'doubt')::boolean, false) RETURNING id`, [p.id])).rows;
    if (!again.length) throw new HttpError(409, 'No sabemos si salió: revisa en tus redes antes de volver a publicarla');
    await directJob(p.account_id, p.id, new Date(), client);
  });
}

/** Llegó su hora y no debe salir: vuelve a borrador con el motivo, y se avisa al equipo. False si alguien la está cambiando. */
export async function holdDirect(pubId: string, reason: string): Promise<boolean> {
  const row = await queryOne<{ account_id: string; text: string }>(
    `UPDATE social_publications SET status = 'borrador', error = $2, version = version + 1, updated_at = now()
      WHERE id = $1 AND via = 'meta' AND status = 'programada' AND (busy_until IS NULL OR busy_until < now()) RETURNING account_id, text`, [pubId, reason]);
  if (!row) return false;
  if (reason === HELD) await tellHeld(row.account_id, row.text);
  else await deps.alertTeam(row.account_id, {
    title: '⚠️ Una publicación programada no salió', body: `"${row.text.slice(0, 80)}${row.text.length > 80 ? '…' : ''}" quedó como borrador en Publicaciones. ${reason}`, link: '#/publicaciones', kind: 'social_alert',
  });
  return true;
}

/** Volver a subir un video tarda: el apartado se alarga antes de llamar para que nadie más tome la publicación. */
const keepClaim = (pubId: string) => query(`UPDATE social_publications SET busy_until = now() + interval '3 minutes' WHERE id = $1`, [pubId]);

async function buildBody(pubId: string, now: boolean, resend: boolean) {
  const p = (await queryOne<PublicationRow>(`SELECT * FROM social_publications WHERE id = $1`, [pubId]))!;
  const targets = await query<TargetRow>(`SELECT * FROM social_publication_targets WHERE publication_id = $1 AND status <> 'cancelada' ORDER BY created_at`, [pubId]);
  const media = await freshMedia(p.account_id, pubId, p.media ?? [], { resend });
  return bodyOf({ ...p, media }, targets, now || !p.scheduled_for ? 'now' : 'schedule');
}

/** ¿La red seguro no recibió la publicación? (un rechazo claro o el límite propio, que no llamó). */
const surelyNotSent = (e: unknown) =>
  e instanceof ZernioBusyError || (e instanceof HttpError && e.statusCode < 500) || (e instanceof ZernioError && e.status >= 400 && e.status < 500 && !(e.status === 409 && /idempotency/i.test(JSON.stringify(e.data ?? {}))));

/** Un tope de llamadas o de la cuenta pasa solo: no dice nada de la publicación, se intenta después. */
const isLimit = (e: unknown) => e instanceof ZernioBusyError || (e instanceof ZernioError && e.status === 429);

/** Lo que dijo la red, en corto, para guardarlo con la publicación. */
const reasonOf = (e: unknown) => hideProvider(String((e as any)?.data?.error?.message ?? (e as any)?.data?.error ?? (e as any)?.message ?? e)).slice(0, 500);

/** Un error de Zernio llega como un aviso claro para el panel. */
function explain(e: unknown): HttpError | unknown {
  if (e instanceof ZernioBusyError) return new HttpError(503, 'La conexión con las redes está ocupada en este momento; inténtalo de nuevo en un minuto.');
  if (e instanceof ZernioError) {
    const code = String(e.data?.error?.code ?? e.data?.code ?? '');
    if (e.status === 409 && e.data?.details?.existingPostId) return new HttpError(409, 'Ya publicaste lo mismo en esa cuenta en las últimas 24 horas');
    if (code === 'ACCOUNT_DISCONNECTED') return new HttpError(409, 'Una de las cuentas está desconectada: vuelve a conectarla en Conexiones');
    if (e.status === 429) return new HttpError(429, 'La red no acepta más publicaciones por ahora en esa cuenta; inténtalo más tarde');
    return new HttpError(e.status >= 400 && e.status < 500 ? 400 : 502, `La red no aceptó la publicación: ${hideProvider(String(e.data?.error?.message ?? e.data?.message ?? e.data?.error ?? e.message)).slice(0, 300)}`);
  }
  return e;
}
async function zcall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw explain(e);
  }
}

/**
 * Un cambio a lo que ya está en Zernio. Si la respuesta no llega no se sabe si lo aplicó (podría salir algo que aquí se
 * ve como borrador): se anota una revisión que le pregunta cómo quedó.
 */
async function changeInZernio<T>(pubId: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!surelyNotSent(e)) {
      // La espera cuenta desde este cambio: un borrador viejo que se mandó publicar no se da por perdido en la primera revisión.
      await query(`UPDATE social_publications SET sent_at = now() WHERE id = $1`, [pubId]);
      await scheduleCheck(pubId, new Date(Date.now() + 60_000), { confirm: true });
    }
    throw explain(e);
  }
}

/**
 * Envía a Zernio. Se aparta primero (dos clics o dos réplicas no la envían dos veces), se deja anotada la revisión antes
 * de llamar (si el proceso se reinicia a medio envío, la revisión lo retoma) y lleva Idempotency-Key: si la respuesta no
 * llega, queda "enviando" y la revisión la busca en Zernio y, si no está, la vuelve a mandar con la misma llave.
 *
 * Que rechacen un reenvío no dice nada del primer envío: pudo salir. Por eso no regresa a borrador (ver settleResend).
 */
async function send(accountId: string, pubId: string, now: boolean, resend = false) {
  const row = await queryOne<{ via: Via }>(`SELECT via FROM social_publications WHERE id = $1`, [pubId]);
  if (row?.via === 'meta') return queueDirect(accountId, pubId, now);
  const claimed = await queryOne<PublicationRow>(
    `UPDATE social_publications SET busy_until = now() + interval '6 minutes', status = 'enviando', error = '',
        send_seq = CASE WHEN $2::boolean THEN send_seq ELSE send_seq + 1 END, sent_at = CASE WHEN $2::boolean THEN sent_at ELSE now() END,
        scheduled_for = CASE WHEN $3::boolean THEN NULL ELSE scheduled_for END, updated_at = now()
      WHERE id = $1 AND status = CASE WHEN $2::boolean THEN 'enviando' ELSE 'borrador' END AND zernio_post_id IS NULL AND (busy_until IS NULL OR busy_until < now()) RETURNING *`,
    [pubId, resend, now]);
  if (!claimed) throw new HttpError(409, 'Esta publicación ya se está enviando');
  await scheduleCheck(pubId, new Date(Date.now() + 7 * 60_000));
  let asked = resend;
  try {
    const body = await buildBody(pubId, now, resend);
    await keepClaim(pubId);
    asked = true;
    const r = await clientForAccount(accountId).call<any>('POST', '/posts', body, { idempotencyKey: `pub-${pubId}-${claimed.send_seq}`, timeoutMs: 120_000, scopedLimits: true });
    await applyPost(pubId, r?.post ?? r, { event: 'create' });
  } catch (e) {
    // Lo que falló antes de pedirla por primera vez (volver a subir un archivo) seguro no salió.
    const rejected = !asked || surelyNotSent(e);
    if (rejected && !resend) {
      await query(`UPDATE social_publications SET busy_until = NULL, status = 'borrador', error = $2 WHERE id = $1`, [pubId, reasonOf(e)]);
      throw explain(e);
    }
    const settled = rejected && !isLimit(e) && (await settleResend(claimed, e));
    await query(`UPDATE social_publications SET busy_until = NULL WHERE id = $1`, [pubId]);
    if (settled) return scheduleFollowUp(pubId);
    // No se sabe si llegó: la revisión lo confirma o lo vuelve a mandar con la misma llave.
    await scheduleCheck(pubId, new Date(Date.now() + (resend ? 10 : 2) * 60_000));
    await logEvent({ level: 'warn', source: 'channel', message: `La red no confirmó una publicación; se revisará en unos minutos: ${(e as any)?.message ?? e}`, accountId });
    return;
  }
  await query(`UPDATE social_publications SET busy_until = NULL WHERE id = $1`, [pubId]);
  await scheduleFollowUp(pubId);
}

/**
 * La red rechazó un reenvío. El primer envío pudo salir, así que se busca en Zernio: si está, se toma como quedó; si no
 * aparece, queda como fallida y en duda (no como borrador, que se podría mandar otra vez sin revisar). Devuelve false si
 * no se pudo preguntar: sigue "enviando" y se intenta después.
 */
async function settleResend(p: PublicationRow, e: unknown): Promise<boolean> {
  try {
    await keepClaim(p.id);
    const found = await findInZernio(p, e);
    if (found) await applyPost(p.id, found, { event: 'check' });
    else await leaveInDoubt(p, `La red rechazó el segundo intento (${reasonOf(e).slice(0, 300)}) y no sabemos si el primero salió: revisa en tus redes antes de volver a publicarla`);
    return true;
  } catch (err) {
    await logEvent({ level: 'warn', source: 'channel', message: `Conexión: no se pudo confirmar si una publicación salió; se reintentará: ${(err as any)?.message ?? err}`, accountId: p.account_id });
    return false;
  }
}

/** La publicación de este mismo envío en Zernio: la que señala el rechazo por repetida, o la que lleva nuestro id. */
async function findInZernio(p: PublicationRow, e?: unknown): Promise<any | null> {
  const client = clientFor(null, 'background');
  const ours = (post: any) => !!idOf(post) && post?.metadata?.publication_id === p.id && Number(post.metadata.send_seq) === p.send_seq;
  const existing = e instanceof ZernioError ? e.data?.details?.existingPostId ?? e.data?.error?.details?.existingPostId : null;
  if (existing) {
    const r = await client.call<any>('GET', `/posts/${enc(String(existing))}`).catch((err) => {
      if (err instanceof ZernioError && err.status === 404) return null;
      throw err;
    });
    const post = r?.post ?? r;
    if (ours(post)) return post;
  }
  const { items } = await client.listPages(`/posts?externalId=${enc(p.id)}`, 'posts', 5);
  return items.find(ours) ?? null;
}

/** Cuánto después de su hora se pregunta si ya salió. */
const FIRST_CHECK_MS = 3 * 60_000;
const UNCONFIRMED = 'La red no confirmó la publicación: revisa en tus redes antes de volver a publicarla';

/** No se sabe si salió: no vuelve a borrador. «Reintentar» solo queda si está en Zernio, que no repite las redes donde ya salió. Quien la hizo revisa sus redes y decide; se avisa una vez al equipo. */
async function leaveInDoubt(p: PublicationRow, error: string, o: { linked?: boolean } = {}) {
  // `linked`: ya estaba en Zernio y pasó su hora. Sin él, solo lo que nunca se confirmó (un aviso pudo ligarla mientras tanto).
  const row = await queryOne<{ text: string }>(
    `UPDATE social_publications SET status = 'fallida', error = $2, notified_at = now(), updated_at = now()
      WHERE id = $1 AND ${o.linked ? `status IN ('programada', 'enviando', 'publicando')` : `status = 'enviando' AND zernio_post_id IS NULL`} RETURNING text`, [p.id, error]);
  if (!row) return;
  await deps.alertTeam(p.account_id, {
    title: '⚠️ No sabemos si una publicación salió', body: `"${row.text.slice(0, 80)}${row.text.length > 80 ? '…' : ''}": la red no lo confirmó. Revisa en tus redes antes de volver a publicarla.`,
    link: '#/publicaciones', kind: 'social_alert',
  });
}

const DROPPED = 'La red canceló esta publicación antes de que saliera. Revisa que tus cuentas sigan conectadas y vuelve a programarla.';

/**
 * Zernio canceló lo programado (pasa al desconectarse la cuenta) o ya no lo tiene: no va a salir. Vuelve a borrador con su
 * fecha y el motivo, y se avisa una vez. Lo que la persona está cancelando o cambiando en este momento no se toca.
 */
async function dropped(pubId: string, o: { gone?: boolean } = {}) {
  const row = await queryOne<{ account_id: string; text: string }>(
    `UPDATE social_publications SET status = 'borrador', error = $2, version = version + 1, updated_at = now(), zernio_post_id = CASE WHEN $3::boolean THEN NULL ELSE zernio_post_id END
      WHERE id = $1 AND status IN ('programada', 'enviando', 'publicando') AND (busy_until IS NULL OR busy_until < now()) RETURNING account_id, text`, [pubId, DROPPED, !!o.gone]);
  if (!row) return;
  await query(`UPDATE social_publication_targets SET status = 'pendiente', updated_at = now() WHERE publication_id = $1 AND status IN ('cancelada', 'publicando')`, [pubId]);
  await deps.alertTeam(row.account_id, {
    title: '⚠️ Una publicación programada no va a salir', body: `"${row.text.slice(0, 80)}${row.text.length > 80 ? '…' : ''}" quedó como borrador en Publicaciones. ${DROPPED}`,
    link: '#/publicaciones', kind: 'social_alert',
  });
}

/** Lo que sigue en Zernio (programado o publicándose) se revisa después de su hora, por si el webhook no avisa. */
async function scheduleFollowUp(pubId: string) {
  const p = await queryOne<{ status: string; scheduled_for: string | null }>(`SELECT status, scheduled_for FROM social_publications WHERE id = $1`, [pubId]);
  if (p && ['programada', 'publicando', 'enviando'].includes(p.status)) {
    await scheduleCheck(pubId, new Date(Math.max(Date.now(), p.scheduled_for ? Date.parse(p.scheduled_for) : 0) + FIRST_CHECK_MS));
  }
}

const POST_STATUS: Record<string, string> = { draft: 'borrador', scheduled: 'programada', publishing: 'publicando', published: 'publicada', partial: 'parcial', failed: 'fallida', cancelled: 'cancelada' };
const TARGET_STATUS: Record<string, string> = { pending: 'pendiente', processing: 'publicando', uploading: 'publicando', published: 'publicada', failed: 'fallida', cancelled: 'cancelada', deleted: 'eliminada' };

/**
 * Guarda lo que dice Zernio de la publicación (respuesta o evento). Un evento no regresa una publicación terminada a
 * "programada" o "publicando" (llegó tarde), ni revive o cancela un borrador que se acaba de detener; una respuesta a un envío, cambio o reintento sí manda.
 */
async function applyPost(pubId: string, post: any, o: { event: string; at?: string | null }) {
  if (!post || typeof post !== 'object') return;
  const zid = idOf(post);
  const status = POST_STATUS[String(post.status ?? '')];
  const fromResponse = ['create', 'update', 'retry', 'check'].includes(o.event);
  if (status === 'cancelada') {
    // Lo que ya salió (o falló) y se quita de la red sí queda como cancelado; lo que no ha salido vuelve a borrador.
    const p = await queryOne<{ status: string }>(`SELECT status FROM social_publications WHERE id = $1`, [pubId]);
    if (p && ['programada', 'enviando', 'publicando', 'borrador'].includes(p.status)) {
      if (fromResponse) return dropped(pubId);
      // Un aviso puede llegar tarde, cuando ya se volvió a programar: se pregunta cómo está antes de darla por cancelada.
      if (p.status !== 'borrador') await scheduleCheck(pubId, new Date());
      return;
    }
  }
  await query(
    `UPDATE social_publications SET zernio_post_id = coalesce(zernio_post_id, nullif($2, '')),
        status = CASE WHEN $3::text IS NULL THEN status
                      WHEN NOT $4::boolean AND status IN ('publicada', 'parcial', 'fallida') AND $3 IN ('programada', 'publicando', 'borrador') THEN status
                      WHEN NOT $4::boolean AND status = 'borrador' AND $3 IN ('programada', 'cancelada') THEN status
                      ELSE $3 END,
        published_at = CASE WHEN $3 IN ('publicada', 'parcial') THEN coalesce(published_at, now()) ELSE published_at END,
        error = CASE WHEN $3 IN ('publicada', 'parcial') THEN '' ELSE error END, updated_at = now()
      WHERE id = $1 AND status <> 'cancelada'`, [pubId, zid, status ?? null, fromResponse]);
  for (const t of Array.isArray(post.platforms) ? post.platforms : []) {
    await applyTarget(pubId, String(t?.platform ?? ''), idOf(t?.accountId) || String(t?.accountId ?? ''), {
      status: TARGET_STATUS[String(t?.status ?? '')], url: t?.platformPostUrl ?? t?.publishedUrl, postId: t?.platformPostId, error: t?.errorMessage ?? t?.error,
    }, { downgrade: false, at: o.at ?? null });
  }
  await afterStatus(pubId);
}

/**
 * Estado de una red. La hora del evento ordena los eventos entre sí (uno más viejo no cambia lo guardado); las
 * respuestas a nuestras llamadas no la mueven. Una red publicada solo pasa a fallida o eliminada si Zernio lo dice
 * después (post.platform.failed o deleted).
 */
async function applyTarget(pubId: string, platform: string, zernioAccountId: string, v: { status?: string; url?: unknown; postId?: unknown; error?: unknown }, o: { downgrade: boolean; at: string | null }) {
  if (!v.status) return;
  const err = typeof v.error === 'string' ? v.error : v.error ? JSON.stringify(v.error) : '';
  await query(
    `UPDATE social_publication_targets SET
        status = CASE WHEN status = 'publicada' AND $4 IN ('fallida', 'pendiente', 'publicando') AND NOT $9::boolean THEN status ELSE $4 END,
        url = coalesce(nullif($5, ''), url), platform_post_id = coalesce(nullif($6, ''), platform_post_id), error = CASE WHEN $4 = 'fallida' THEN $7 ELSE '' END,
        published_at = CASE WHEN $4 = 'publicada' THEN coalesce(published_at, now()) ELSE published_at END,
        status_at = coalesce($8::timestamptz, status_at), updated_at = now()
      WHERE publication_id = $1 AND platform = $2 AND ($3 = '' OR zernio_account_id = $3)
        AND ($8::timestamptz IS NULL OR status_at IS NULL OR status_at <= $8::timestamptz)`,
    [pubId, platform, zernioAccountId, v.status, String(v.url ?? '').slice(0, 2000), String(v.postId ?? '').slice(0, 500), err.slice(0, 500), o.at, o.downgrade]);
}

/** Si falló alguna red, un solo aviso al equipo. */
export async function afterStatus(pubId: string) {
  const p = await queryOne<{ account_id: string; status: string; text: string }>(
    `UPDATE social_publications SET notified_at = now() WHERE id = $1 AND status IN ('fallida', 'parcial') AND notified_at IS NULL RETURNING account_id, status, text`, [pubId]);
  if (!p) return;
  const failed = await query<{ platform: string; error: string }>(`SELECT platform, error FROM social_publication_targets WHERE publication_id = $1 AND status = 'fallida'`, [pubId]);
  await deps.alertTeam(p.account_id, {
    title: p.status === 'fallida' ? '⚠️ Una publicación no salió' : '⚠️ Una publicación no salió en todas tus redes',
    body: `"${p.text.slice(0, 80)}${p.text.length > 80 ? '…' : ''}" falló en ${failed.map((f) => networkOf(f.platform)?.label ?? f.platform).join(', ') || 'una red'}${failed[0]?.error ? `: ${failed[0].error.slice(0, 160)}` : ''}. Puedes reintentarla en Publicaciones.`,
    link: '#/publicaciones', kind: 'social_alert',
  });
}

/* ------------------------------ Lo que avisa Zernio ------------------------------ */

/**
 * post.* del webhook. No traen la cuenta arriba: se ubica la publicación por el id de Zernio (o, si la respuesta aún no
 * llega, por metadata con el mismo número de envío) y se exige que el perfil del evento sea del mismo negocio.
 */
export async function handlePostEvent(event: string, body: any) {
  const post = body?.post ?? {};
  const zid = idOf(post);
  let p = zid ? await queryOne<PublicationRow>(`SELECT * FROM social_publications WHERE zernio_post_id = $1`, [zid]) : null;
  const meta = post?.metadata ?? {};
  if (!p && /^[0-9a-f-]{36}$/i.test(String(meta.publication_id ?? '')) && Number.isInteger(Number(meta.send_seq))) {
    p = await queryOne<PublicationRow>(`SELECT * FROM social_publications WHERE id = $1 AND zernio_post_id IS NULL AND status IN ('enviando', 'fallida') AND send_seq = $2`,
      [String(meta.publication_id), Number(meta.send_seq)]);
  }
  if (!p) return;
  const external = (Array.isArray(body?.profiles) ? body.profiles : []).map((x: any) => String(x?.externalId ?? '')).filter(Boolean);
  if (external.length && !external.some((x: string) => x === p!.account_id || x.startsWith(`${p!.account_id}:`))) {
    await logEvent({ level: 'warn', source: 'webhook', message: `Conexión: evento ${event} de una publicación con un perfil de otro negocio; se ignora` });
    return;
  }
  // Estaba en duda y sí llegó a Zernio: vuelve a seguirse desde aquí, con lo que diga este aviso y la revisión.
  if (zid && !p.zernio_post_id) {
    const revived = await query(`UPDATE social_publications SET status = 'enviando', error = '', notified_at = NULL, zernio_post_id = $2, updated_at = now() WHERE id = $1 AND status = 'fallida' AND zernio_post_id IS NULL RETURNING id`, [p.id, zid]);
    if (revived.length) await scheduleCheck(p.id, new Date(Date.now() + 60_000));
  }
  const at = typeof body?.timestamp === 'string' && !Number.isNaN(Date.parse(body.timestamp)) ? new Date(body.timestamp).toISOString() : null;
  if (event.startsWith('post.platform.')) {
    const pl = body?.platform ?? {};
    const kind = event.slice('post.platform.'.length);
    await applyTarget(p.id, String(pl.name ?? pl.platform ?? ''), String(body?.account?.accountId ?? body?.account?.id ?? ''), {
      status: kind === 'published' ? 'publicada' : kind === 'failed' ? 'fallida' : kind === 'deleted' ? 'eliminada' : undefined,
      url: pl.publishedUrl ?? pl.platformPostUrl, postId: pl.platformPostId, error: pl.error,
    }, { downgrade: kind === 'failed' || kind === 'deleted', at });
    if (zid) await query(`UPDATE social_publications SET zernio_post_id = coalesce(zernio_post_id, $2) WHERE id = $1`, [p.id, zid]);
    await afterStatus(p.id);
    return;
  }
  await applyPost(p.id, post, { event, at });
}

/* ------------------------------ Revisión (si el webhook no llega) ------------------------------ */

/** `confirm`: revisarla aunque aquí se vea como borrador (un cambio en Zernio quedó en duda). */
async function scheduleCheck(pubId: string, at: Date, o: { confirm?: boolean } = {}) {
  const p = await queryOne<{ account_id: string }>(`SELECT account_id FROM social_publications WHERE id = $1`, [pubId]);
  if (!p) return;
  await astore.scheduleJob({ account_id: p.account_id, type: 'social_post_check', payload: { publication_id: pubId, ...(o.confirm ? { confirm: true } : {}) }, run_at: at, dedupe_key: `social_post_check:${pubId}` });
}

/**
 * Un cambio en duda que Zernio sí aplicó: aquí se había quedado la fecha y el texto de antes. Se toman los que de verdad
 * van a salir, para que el panel no muestre otra cosa.
 */
async function adoptFromZernio(pubId: string, post: any) {
  if (post?.status !== 'scheduled') return;
  const at = typeof post.scheduledFor === 'string' && !Number.isNaN(Date.parse(post.scheduledFor)) ? new Date(post.scheduledFor) : null;
  await query(`UPDATE social_publications SET scheduled_for = coalesce($2, scheduled_for), text = coalesce($3, text), version = version + 1, updated_at = now() WHERE id = $1 AND status = 'programada'`,
    [pubId, at, typeof post.content === 'string' ? post.content : null]);
}

/** Un día después de su hora sigue sin salir: no salió, o nadie lo confirmó. Se dice, en lugar de dejarla así para siempre. */
async function giveUp(p: PublicationRow) {
  await leaveInDoubt(p, UNCONFIRMED, { linked: true });
}

/**
 * Desde cuándo debió salir y cuánto se espera antes de darla por no confirmada. TikTok puede tardar dos días en recibir
 * un video; las demás, minutos.
 */
async function waitUntil(p: PublicationRow): Promise<number> {
  const slow = await queryOne(`SELECT 1 FROM social_publication_targets WHERE publication_id = $1 AND platform = 'tiktok' LIMIT 1`, [p.id]);
  const sent = Date.parse(p.sent_at ?? p.created_at);
  // A lo programado lo rige su hora; lo que se está publicando pudo volver a mandarse después (un reintento).
  const from = !p.scheduled_for ? sent : p.status === 'programada' ? Date.parse(p.scheduled_for) : Math.max(Date.parse(p.scheduled_for), sent);
  return from + (slow && p.status === 'publicando' ? 49 : 24) * 3600_000;
}

/** Pasada su hora, cuánto se espera a que alguien la revise antes de anotar otra revisión. */
const ORPHAN_MIN = 20;
/**
 * Lo que debió salir y ya nadie revisa (la revisión se perdió o se dio por fallada): se anota otra. Sin esto se quedaría
 * «programada» o «publicándose» para siempre, sin aviso.
 */
export async function revivePublicationChecks(): Promise<number> {
  const rows = await query<{ id: string }>(
    `SELECT p.id FROM social_publications p
      WHERE p.via = 'zernio' AND p.status IN ('programada', 'enviando', 'publicando') AND (p.busy_until IS NULL OR p.busy_until < now())
        AND p.updated_at < now() - make_interval(mins => $1) AND (p.status <> 'programada' OR p.scheduled_for < now() - make_interval(mins => $1))
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.type = 'social_post_check' AND j.status IN ('pending', 'running') AND j.payload->>'publication_id' = p.id::text)
      ORDER BY p.scheduled_for LIMIT 50`, [ORPHAN_MIN]);
  for (const p of rows) await scheduleCheck(p.id, new Date());
  return rows.length;
}

/**
 * Revisión de una publicación: reenvía lo que no se confirmó (misma llave) o pregunta a Zernio cómo va. Nunca se rinde
 * en silencio: si algo falla, se vuelve a anotar (hasta un día después de su hora).
 */
export async function checkPublication(payload: { publication_id?: string; confirm?: boolean }) {
  const p = await queryOne<PublicationRow>(`SELECT * FROM social_publications WHERE id = $1`, [String(payload.publication_id ?? '')]);
  if (!p || FINAL.includes(p.status) || (p.status === 'borrador' && !(payload.confirm && p.zernio_post_id))) return;
  const until = await waitUntil(p);
  const again = () => (Date.now() < until ? scheduleCheck(p.id, new Date(Date.now() + 10 * 60_000), { confirm: payload.confirm }) : giveUp(p));
  try {
    if (p.status === 'enviando' && !p.zernio_post_id) {
      if (p.busy_until && Date.parse(p.busy_until) > Date.now()) return again();
      // Con un error del servidor Zernio pudo crearla y soltar la llave: primero se busca, y solo si no está se reenvía.
      const found = await findInZernio(p);
      if (found) {
        await applyPost(p.id, found, { event: 'check' });
        return scheduleFollowUp(p.id);
      }
      // Zernio recuerda la llave 24 h: dentro de ese plazo, reenviar no duplica.
      if (p.sent_at && Date.now() - Date.parse(p.sent_at) < 23 * 3600_000) {
        await send(p.account_id, p.id, !p.scheduled_for, true);
      } else {
        await leaveInDoubt(p, UNCONFIRMED);
      }
      return;
    }
    if (!p.zernio_post_id) return;
    const r = await clientFor(null, 'background').call<any>('GET', `/posts/${enc(p.zernio_post_id)}`);
    await applyPost(p.id, r?.post ?? r, { event: 'check' });
    if (payload.confirm) await adoptFromZernio(p.id, r?.post ?? r);
    // Se detuvo por la pausa, pero la respuesta de Zernio se había perdido: falta decir por qué.
    if (payload.confirm && p.status === 'programada' && (await isPaused(p.account_id))) {
      const stopped = await query(`UPDATE social_publications SET error = $2 WHERE id = $1 AND status = 'borrador' AND error = '' RETURNING id`, [p.id, HELD]);
      if (stopped.length) await tellHeld(p.account_id, p.text);
    }
  } catch (e) {
    if (e instanceof ZernioError && e.status === 404) {
      // Zernio ya no la tiene. Antes de su hora seguro no salió; después, no se sabe.
      if (p.status === 'programada' && p.scheduled_for && Date.parse(p.scheduled_for) > Date.now()) return dropped(p.id, { gone: true });
      await leaveInDoubt(p, UNCONFIRMED, { linked: true });
      await query(`UPDATE social_publications SET zernio_post_id = NULL WHERE id = $1 AND status = 'fallida'`, [p.id]);
      return;
    }
    await logEvent({ level: 'warn', source: 'channel', message: `Conexión: no se pudo revisar una publicación; se reintentará: ${(e as any)?.message ?? e}`, accountId: p.account_id });
    return again();
  }
  const after = await queryOne<PublicationRow>(`SELECT * FROM social_publications WHERE id = $1`, [p.id]);
  if (after && !FINAL.includes(after.status) && after.status !== 'borrador') {
    // Con la fecha de ahora: la revisión pudo descubrir que se movió.
    if (Date.now() >= (await waitUntil(after))) return giveUp(p);
    await scheduleCheck(p.id, new Date(Math.max(Date.now() + 10 * 60_000, after.scheduled_for ? Date.parse(after.scheduled_for) + 5 * 60_000 : 0)));
  }
}
