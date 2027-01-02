import { getSettings } from '../automation/store.js';
import { localParts } from '../automation/time.js';
import { assertFaithful, fidelityHold } from '../creative/fidelity.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from '../access.js';
import { ATTACHMENT_MAX_BYTES, attachmentAbsolutePath } from '../attachments.js';
import { assertUploadAllowed } from '../billing/limits.js';
import { NotSentError, neverConnected } from '../channels/delivery.js';
import { ZernioBusyError } from '../channels/zernio-budget.js';
import { clientForAccount, ZernioError } from '../channels/zernio.js';
import { identifyPhoto, referenceVideoType, removeRel, writeNew } from '../creative/files.js';
import { query, queryOne } from '../db.js';
import { logEvent } from '../logs.js';
import { answersOn } from '../panorama/issues.js';
import { adUnitBlocker } from '../panorama/units.js';
import { MEDIA_MAX_AGE_MS, uploadMedia } from '../social/media.js';
import { checkBrandText } from '../team/brand-check.js';
import { queueAdSync } from './ads.js';
import { hideProvider } from '../connection-name.js';
import { destinationProblem, destinationRequest, endProblem, normalizeDestination, type AdDestination, type AdDestinationInput } from './destinations.js';
import { adsLaunchSettings, type AdsLaunchSettings } from './launch-settings.js';

/**
 * Anuncios pagados de Facebook e Instagram por Zernio Ads: los que abren WhatsApp, Messenger o Instagram
 * (`POST /v1/ads/messaging`) y los que llevan a una página web (`POST /v1/ads/create`); ver destinations.ts. El negocio arma un borrador con una foto o un video (del motor creativo o subido a mano), «Revisar»
 * lo manda a Meta en modo de solo revisión (`validateOnly`: no crea nada ni gasta) y «Lanzar» lo crea de verdad. Lanzar
 * gasta dinero del negocio, así que exige, en este orden: la instalación con `ADS_LAUNCH_ENABLED=true`, un administrador
 * con su código reciente (la ruta), la versión revisada sin cambios, el presupuesto escrito de nuevo y no más que
 * `ADS_MAX_DAILY_BUDGET`. La creación lleva Idempotency-Key (borrador + versión). Si no se sabe si Meta lo creó queda «sin
 * confirmar»: solo se repite con la misma llave (que no crea un segundo anuncio) o lo libera una persona que ya vio en Meta
 * si salió.
 */

export const AD_DRAFT_STATUSES = ['draft', 'checked', 'launching', 'unconfirmed', 'launched', 'paused', 'failed'] as const;
/** Mientras se lanza, nadie más lo toca; si pasó este tiempo sin respuesta queda «sin confirmar». */
const LAUNCH_STUCK_MS = 5 * 60_000;
/**
 * Repetir con la misma llave recupera el anuncio ya creado, pero si la primera petición se cortó a medias, Zernio la vuelve
 * a correr cuando empezó hace más de 15 minutos: podría crear (y cobrar) un segundo anuncio. Hasta aquí es seguro.
 */
const RETRY_SAFE_MS = 14 * 60_000;
/** Cuánto se espera en «Revisar» a que Meta termine de procesar un video recién subido, y cada cuánto se pregunta. */
const videoWait = { totalMs: 40_000, everyMs: 4_000 };
/** Solo para las pruebas. */
export const setVideoWait = (v: Partial<typeof videoWait>) => Object.assign(videoWait, v);
const DOUBT_RETRY = 'No sabemos si el anuncio se publicó: se cortó la comunicación y puede estar activo y gastando. Búscalo en el Administrador de anuncios de Meta y dinos si salió, o usa «Volver a intentar».';
const DOUBT_LOOK = 'No sabemos si el anuncio se publicó: puede estar activo y gastando. Búscalo en el Administrador de anuncios de Meta y dinos aquí si salió.';
const UNCONFIRMED = 'No sabemos si este anuncio se publicó. Primero confirma si salió: así no pagas dos.';
const CHAT_NAME = { whatsapp: 'WhatsApp', messenger: 'Messenger', instagram: 'Instagram' };
const EDITABLE = ['draft', 'checked', 'failed'];

export interface AdDraftInput extends AdDestinationInput {
  connection_id: string;
  ad_account_id: string;
  asset_id: string | null;
  name: string;
  headline: string;
  body: string;
  daily_budget: number;
  countries: string[];
}

export interface AdDraftRow {
  id: string; account_id: string; connection_id: string; ad_account_id: string; asset_id: string | null; name: string; headline: string;
  body: string; /** null: campaña traída de Meta sin presupuesto diario. */ daily_budget: string | null; currency: string; countries: string[]; age_min: number; age_max: number; welcome_text: string;
  prefill_text: string; status: string; version: number; checked_version: number | null; problems: string[]; warnings: string[]; error: string;
  media_url: string; media_asset_id: string | null; media_uploaded_at: string | null; platform_campaign_id: string; platform_ad_id: string; created_by: string | null;
  destination: AdDestination; link_url: string; cta: string; special_category: string; ends_on: string | null; ads_video_id: string; ads_video_key: string;
  platform_adset_id: string; needs_activation: boolean;
  launched_by: string | null; launched_at: string | null; launch_started_at: string | null; retry_until: string | null; created_at: string; updated_at: string;
}

const COLUMNS = `id, account_id, connection_id, ad_account_id, asset_id, name, headline, body, daily_budget, currency, countries, age_min, age_max,
  welcome_text, prefill_text, status, version, checked_version, problems, warnings, error, media_url, media_asset_id, media_uploaded_at, platform_campaign_id,
  platform_ad_id, destination, link_url, cta, special_category, ends_on::text AS ends_on, ads_video_id, ads_video_key, platform_adset_id, needs_activation,
  created_by, launched_by, launched_at, launch_started_at, retry_until, created_at, updated_at`;

const clip = (v: unknown, max: number) => [...String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ')].slice(0, max).join('');

/** Lo que Meta o Zernio rechazan, en palabras del negocio (por código; Zernio da el mensaje en inglés). */
const PROBLEM_BY_CODE: Record<string, string> = {
  ad_account_payment_required: 'La cuenta publicitaria de Meta necesita un método de pago antes de anunciar.',
  ad_account_policy_not_accepted: 'Falta aceptar las políticas de anuncios en la cuenta publicitaria de Meta.',
  ad_account_unusable: 'Meta no deja usar esa cuenta publicitaria (puede estar deshabilitada o cerrada).',
  verified_advertiser_required: 'Meta pide verificar al anunciante antes de publicar este anuncio.',
  meta_security_check_required: 'Meta pide una revisión de seguridad en la cuenta; entra a Meta Business para hacerla.',
  meta_action_blocked: 'Meta bloqueó la acción por ahora; revisa la cuenta en Meta Business.',
  meta_ad_consent_required: 'Falta aceptar las condiciones de anuncios en Meta Business.',
  insufficient_permissions: 'La conexión de Meta no tiene permiso para crear anuncios; vuelve a conectar los anuncios de Meta.',
  whatsapp_number_not_linked: 'El número de WhatsApp no está ligado a la página de Facebook. Lígalo en la configuración de la página.',
  invalid_targeting: 'Meta no acepta esa segmentación (países o edades).',
  budget_too_low: 'El presupuesto diario es menor al mínimo que pide Meta para esta cuenta.',
  invalid_field_value: 'Meta no acepta uno de los datos del anuncio; revisa el texto, la foto o el video y el presupuesto.',
  meta_object_not_accessible: 'Meta no deja usar la página o la cuenta publicitaria con esta conexión.',
  ads_connection_required: 'Hay que volver a conectar los anuncios de Meta.',
  account_parked: 'La conexión de Meta está en pausa; vuelve a conectarla.',
  ads_allowance_exceeded: 'Se acabó el cupo de anuncios de la cuenta de conexión de la plataforma. Avisa al administrador.',
  ad_account_not_selected: 'Falta elegir la cuenta publicitaria en la conexión de Meta.',
  PAYMENT_REQUIRED: 'La cuenta de conexión de la plataforma necesita un método de pago. Avisa al administrador.',
  workspace_billing_required: 'La cuenta de conexión de la plataforma necesita un método de pago. Avisa al administrador.',
};

export function zernioProblem(e: ZernioError): string {
  const err = e.data?.error && typeof e.data.error === 'object' ? e.data.error : e.data ?? {};
  const code = String(err?.code ?? e.data?.code ?? '');
  if (PROBLEM_BY_CODE[code]) return PROBLEM_BY_CODE[code];
  const why = clip(hideProvider(String(err?.message ?? e.data?.message ?? (typeof e.data?.error === 'string' ? e.data.error : e.message))), 240);
  const param = err?.param ? ` (${clip(err.param, 40)})` : '';
  return `Meta no lo aceptó: ${why}${param}`;
}

function viaZernioErr(e: unknown): never {
  if (e instanceof ZernioBusyError) throw new HttpError(503, 'La conexión con las redes está ocupada en este momento; inténtalo de nuevo en un minuto.');
  if (e instanceof ZernioError) throw new HttpError(e.status === 402 ? 402 : 502, zernioProblem(e));
  throw e;
}

/* ------------------------------ Leer ------------------------------ */

export async function getDraft(accountId: string, id: string): Promise<AdDraftRow> {
  const row = await queryOne<AdDraftRow>(`SELECT ${COLUMNS} FROM ad_whatsapp_drafts WHERE id = $1 AND account_id = $2`, [id, accountId]);
  if (!row) throw new HttpError(404, 'Anuncio no encontrado');
  return row;
}

/** Quedó en duda y repetir la misma petición todavía es seguro. */
const canRetry = (d: Pick<AdDraftRow, 'status' | 'retry_until'>) => d.status === 'unconfirmed' && !!d.retry_until && new Date(d.retry_until).getTime() > Date.now();

const publicDraft = ({ ads_video_id: _v, ads_video_key: _k, platform_adset_id: _s, needs_activation: _n, ...d }: AdDraftRow) => ({
  ...d,
  error: hideProvider(d.error ?? ''),
  problems: (d.problems ?? []).map(hideProvider),
  daily_budget: d.daily_budget === null ? null : Number(d.daily_budget),
  ready_to_launch: d.status === 'checked' && d.checked_version === d.version,
  can_retry: canRetry(d),
});

/** La pantalla: los borradores y lo que se puede elegir (cuentas publicitarias de Meta y fotos y videos disponibles). */
export async function whatsappAdsOverview(accountId: string) {
  const [drafts, adAccounts, assets] = await Promise.all([
    query<AdDraftRow>(`SELECT ${COLUMNS} FROM ad_whatsapp_drafts WHERE account_id = $1 ORDER BY created_at DESC LIMIT 100`, [accountId]),
    query<{ connection_id: string; platform_id: string; name: string; currency: string; display_name: string; username: string }>(
      `SELECT a.connection_id, a.platform_id, a.name, a.currency, c.display_name, c.username
         FROM ad_accounts a JOIN ad_connections c ON c.id = a.connection_id
        WHERE a.account_id = $1 AND c.network = 'meta' AND c.platform <> 'meta_mcp' AND c.status = 'active'
        ORDER BY c.connected_at, a.name`, [accountId]),
    query<{ id: string; kind: string; format: string; platform: string; name: string; manual: boolean; created_at: string; job_kind: string | null; section: string; product_id: string | null; product: string; headline: string; body: string; meta: unknown }>(
      `SELECT a.id, coalesce(a.meta->>'section', '') AS section, a.kind, a.format, a.platform, coalesce(a.meta->>'original_name', '') AS name, (a.job_id IS NULL) AS manual, a.created_at, j.kind AS job_kind, a.product_id, coalesce(p.title, '') AS product,
              -- El texto con que se hizo la pieza, para prellenar el anuncio (título de 60, texto de 1000).
              left(coalesce(a.meta->'copy'->>'headline', ''), 60) AS headline,
              left(coalesce(nullif(a.meta->'copy'->>'texto_principal', ''), a.meta->'copy'->>'texto', ''), 1000) AS body, a.meta
         FROM creative_assets a LEFT JOIN creative_jobs j ON j.id = a.job_id
         LEFT JOIN creative_products p ON p.id = a.product_id AND p.account_id = a.account_id
        WHERE a.account_id = $1 AND a.kind IN ('image', 'video')
          -- Las recientes y las que ya usa un borrador: un anuncio no se paga sin ver su foto o video.
          AND (a.id IN (SELECT r.id FROM creative_assets r WHERE r.account_id = $1 AND r.kind IN ('image', 'video') ORDER BY r.created_at DESC LIMIT 60)
            OR a.id IN (SELECT asset_id FROM ad_whatsapp_drafts WHERE account_id = $1 AND status IN ('draft', 'checked', 'failed', 'unconfirmed')))
        ORDER BY a.created_at DESC`, [accountId]),
  ]);
  // Cada pieza se sirve desde su apartado (Contenido o Publicidad); las subidas a mano, en el que se subieron (Publicidad si no dicen).
  const { sectionOf } = await import('../creative/jobs.js');
  // Las que esperan a que alguien las compare con la foto real no se ofrecen, salvo la que ya trae un borrador.
  const inDraft = new Set(drafts.map((d) => d.asset_id));
  const withUrl = assets.filter((a) => inDraft.has(a.id) || !fidelityHold(a.meta)).map(({ job_kind, section, meta: _meta, ...a }) => ({
    ...a,
    url: `/api/${(job_kind ? sectionOf(job_kind) : section) === 'creative' ? 'creative' : 'advertising'}/assets/${a.id}/file`,
  }));
  const launch = await adsLaunchSettings();
  return {
    launch_enabled: launch.enabled,
    max_daily_budget: launch.max_daily_budget,
    drafts: drafts.map(publicDraft),
    ad_accounts: adAccounts,
    assets: withUrl,
  };
}

/** Valida una foto (JPG, PNG, WEBP) o un video MP4 (con `mov`, también MOV) por su firma real y su límite de tamaño. */
export function identifyAdMedia(buffer: Buffer, o: { mov?: boolean } = {}): { kind: 'image' | 'video'; ext: string; mime: string } {
  if (!buffer.length) throw new HttpError(400, 'El archivo está vacío.');
  const photo = identifyPhoto(buffer, false);
  if (photo) {
    if (buffer.length > ATTACHMENT_MAX_BYTES) {
      throw new HttpError(400, `La foto supera ${Math.round(ATTACHMENT_MAX_BYTES / 1024 / 1024)} MB`);
    }
    return { kind: 'image', ext: photo.ext, mime: photo.mime };
  }
  const vid = referenceVideoType(buffer);
  if (vid && (vid.ext === '.mp4' || (o.mov && vid.ext === '.mov'))) {
    if (buffer.length > AD_VIDEO_MAX_BYTES) {
      throw new HttpError(400, `El video supera ${Math.round(AD_VIDEO_MAX_BYTES / 1024 / 1024)} MB`);
    }
    return { kind: 'video', ext: vid.ext, mime: vid.mime };
  }
  if (o.mov) throw new HttpError(400, 'Formato no válido o archivo dañado: usa una foto JPG, PNG o WEBP, o un video MP4 o MOV.');
  throw new HttpError(400, 'Formato no válido o archivo dañado: usa una foto JPG, PNG o WEBP, o un video MP4.');
}

/**
 * Sube una foto o video propio (sin depender del motor creativo): queda en `creative_assets` con `job_id = NULL`, visible
 * en Anuncios, en su apartado (`section`; Publicidad si no se dice) y para los agentes del Equipo.
 */
export async function uploadAdAsset(accountId: string, o: { buffer: Buffer; filename?: string; productId?: string | null; section?: 'creative' | 'advertising'; mov?: boolean }) {
  const section = o.section ?? 'advertising';
  const media = identifyAdMedia(o.buffer, { mov: o.mov });
  await assertUploadAllowed(accountId, o.buffer.length);
  const productId = o.productId || null;
  if (productId) {
    const prod = await queryOne(`SELECT 1 FROM creative_products WHERE id = $1 AND account_id = $2`, [productId, accountId]);
    if (!prod) throw new HttpError(400, 'Ese producto no existe en Contenido.');
  }
  const id = crypto.randomUUID();
  const sha256 = crypto.createHash('sha256').update(o.buffer).digest('hex');
  const name = clip(path.basename(String(o.filename ?? '')).trim(), 120);
  const rel = path.posix.join(accountId, 'creative', 'manual', `${id}${media.ext}`);
  await writeNew(rel, o.buffer);
  try {
    const row = await queryOne<{ id: string; kind: string; format: string; platform: string; created_at: string }>(
      `INSERT INTO creative_assets (id, account_id, job_id, product_id, kind, platform, format, motor_output_id, motor_path, file_path, sha256, bytes, meta)
       VALUES ($1, $2, NULL, $3, $4, 'manual', $5, $6, '', $7, $8, $9, $10)
       RETURNING id, kind, format, platform, created_at`,
      [id, accountId, productId, media.kind, media.ext.slice(1), `manual-${id}`, rel, sha256, o.buffer.length, JSON.stringify({ original_name: name, source: 'manual', section })],
    );
    return {
      id: row!.id, kind: row!.kind, format: row!.format, platform: row!.platform, name, manual: true,
      bytes: o.buffer.length, created_at: row!.created_at, url: `/api/${section}/assets/${row!.id}/file`,
    };
  } catch (e) {
    await removeRel(rel);
    throw e;
  }
}

/** Borra una pieza subida a mano (nunca una del motor ni una usada por un anuncio publicado). */
export async function deleteAdAsset(accountId: string, id: string, section?: 'creative' | 'advertising'): Promise<void> {
  const row = await queryOne<{ id: string; file_path: string }>(
    `SELECT id, file_path FROM creative_assets WHERE id = $1 AND account_id = $2 AND job_id IS NULL AND ($3::text IS NULL OR coalesce(meta->>'section', 'advertising') = $3)`,
    [id, accountId, section ?? null],
  );
  if (!row) throw new HttpError(404, 'Pieza no encontrada');
  const active = await queryOne(
    `SELECT 1 FROM ad_whatsapp_drafts WHERE account_id = $1 AND asset_id = $2 AND status IN ('launching', 'unconfirmed', 'launched', 'paused') LIMIT 1`,
    [accountId, id],
  );
  if (active) throw new HttpError(409, 'Esa pieza está en un anuncio publicado; no se puede borrar.');
  await query(`DELETE FROM creative_assets WHERE id = $1 AND account_id = $2 AND job_id IS NULL`, [id, accountId]);
  await removeRel(row.file_path);
}

/* ------------------------------ Armar ------------------------------ */

/** La fecha de hoy en la zona del negocio. */
const today = async (accountId: string) => localParts(new Date(), (await getSettings(accountId)).timezone).date;

/** La conexión es de Meta y de este negocio, la cuenta publicitaria es de esa conexión y la pieza (foto o video) es de este negocio. */
async function resolveInput(accountId: string, raw: AdDraftInput): Promise<{ currency: string; input: AdDraftInput }> {
  const input = normalizeDestination(raw);
  const acct = await queryOne<{ currency: string }>(
    `SELECT a.currency FROM ad_accounts a JOIN ad_connections c ON c.id = a.connection_id
      WHERE a.connection_id = $1 AND a.account_id = $2 AND a.platform_id = $3 AND c.network = 'meta' AND c.platform <> 'meta_mcp'`,
    [input.connection_id, accountId, input.ad_account_id]);
  if (!acct) throw new HttpError(400, 'Elige una cuenta publicitaria de Meta conectada en Anuncios.');
  if (input.asset_id) {
    const asset = await queryOne<{ kind: string; meta: unknown }>(`SELECT kind, meta FROM creative_assets WHERE id = $1 AND account_id = $2`, [input.asset_id, accountId]);
    if (!asset) throw new HttpError(400, 'Esa pieza de Publicidad no existe.');
    if (asset.kind !== 'image' && asset.kind !== 'video') throw new HttpError(400, 'El anuncio lleva una foto o un video.');
    assertFaithful(asset.meta);
  }
  if (input.age_max < input.age_min) throw new HttpError(400, 'La edad máxima no puede ser menor que la mínima.');
  if (input.welcome_text && !input.prefill_text) throw new HttpError(400, 'Con mensaje de bienvenida, escribe también el texto que el cliente ya trae escrito.');
  const problem = destinationProblem(input, await today(accountId));
  if (problem) throw new HttpError(400, problem);
  return { currency: acct.currency || '', input };
}

export async function createDraft(accountId: string, userId: string | null, raw: AdDraftInput) {
  const { currency, input } = await resolveInput(accountId, raw);
  const row = await queryOne<AdDraftRow>(
    `INSERT INTO ad_whatsapp_drafts (account_id, connection_id, ad_account_id, asset_id, name, headline, body, daily_budget, currency, countries,
                                     age_min, age_max, welcome_text, prefill_text, created_by, destination, link_url, cta, special_category, ends_on)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20) RETURNING ${COLUMNS}`,
    [accountId, input.connection_id, input.ad_account_id, input.asset_id, input.name, input.headline, input.body, input.daily_budget, currency,
      input.countries, input.age_min, input.age_max, input.welcome_text, input.prefill_text, userId,
      input.destination, input.link_url, input.cta, input.special_category, input.ends_on]);
  return publicDraft(row!);
}

/** Editar, revisar o borrar uno en duda dejaría publicar un segundo anuncio. */
function assertConfirmed(d: AdDraftRow) {
  if (d.status === 'unconfirmed') throw new HttpError(409, UNCONFIRMED);
}

/** Cambiar un borrador lo regresa a «sin revisar» (sube la versión): lo revisado ya no es lo que se lanzaría. */
export async function updateDraft(accountId: string, id: string, raw: AdDraftInput) {
  const current = await getDraft(accountId, id);
  assertConfirmed(current);
  if (!EDITABLE.includes(current.status)) throw new HttpError(409, 'Un anuncio publicado ya no se edita aquí; páusalo y crea otro.');
  const { currency, input } = await resolveInput(accountId, raw);
  const row = await queryOne<AdDraftRow>(
    `UPDATE ad_whatsapp_drafts SET connection_id = $3, ad_account_id = $4, asset_id = $5, name = $6, headline = $7, body = $8, daily_budget = $9,
            currency = $10, countries = $11, age_min = $12, age_max = $13, welcome_text = $14, prefill_text = $15, status = 'draft',
            destination = $17, link_url = $18, cta = $19, special_category = $20, ends_on = $21,
            version = version + 1, checked_version = NULL, problems = '[]', warnings = '[]', error = '', updated_at = now()
      WHERE id = $1 AND account_id = $2 AND status = ANY($16) RETURNING ${COLUMNS}`,
    [id, accountId, input.connection_id, input.ad_account_id, input.asset_id, input.name, input.headline, input.body, input.daily_budget, currency,
      input.countries, input.age_min, input.age_max, input.welcome_text, input.prefill_text, EDITABLE,
      input.destination, input.link_url, input.cta, input.special_category, input.ends_on]);
  if (!row) throw new HttpError(409, 'El anuncio cambió mientras lo editabas; vuelve a abrirlo.');
  return publicDraft(row);
}

export async function deleteDraft(accountId: string, id: string) {
  const current = await getDraft(accountId, id);
  assertConfirmed(current);
  if (!EDITABLE.includes(current.status)) throw new HttpError(409, 'Un anuncio publicado no se borra aquí: páusalo (sigue en Meta y en Anuncios).');
  await query(`DELETE FROM ad_whatsapp_drafts WHERE id = $1 AND account_id = $2 AND status = ANY($3)`, [id, accountId, EDITABLE]);
}

/* ------------------------------ Meta ------------------------------ */

/** Un video de anuncio se sube entero (Meta lo baja de una dirección pública); más que esto tarda demasiado en subir. */
export const AD_VIDEO_MAX_BYTES = 100 * 1024 * 1024;
/** Lo que va a Meta: la dirección de la foto, o el id del video ya subido a la cuenta publicitaria. */
export type AdMedia = { type: 'image'; url: string } | { type: 'video'; id: string };
type UploadedFile = { url: string; type: 'image' | 'video' };

/** De qué pieza y cuenta publicitaria es el video ya subido (cambiar cualquiera de las dos obliga a subirlo otra vez). */
const videoKey = (d: AdDraftRow) => `${d.asset_id}|${d.connection_id}|${d.ad_account_id}`;
const hasAdVideo = (d: AdDraftRow) => !!d.ads_video_id && d.ads_video_key === videoKey(d);

/** Sube la foto o el video a Zernio una vez por pieza (Meta lo toma de una dirección pública) y lo recuerda en el borrador. */
async function ensureFile(d: AdDraftRow, o: { sameAsBefore?: boolean } = {}): Promise<UploadedFile> {
  if (!d.asset_id) throw new HttpError(400, 'Elige una foto o un video para el anuncio.');
  const asset = await queryOne<{ file_path: string; kind: string; format: string; meta: unknown }>(
    `SELECT file_path, kind, format, meta FROM creative_assets WHERE id = $1 AND account_id = $2`, [d.asset_id, d.account_id]);
  if (!asset) throw new HttpError(400, 'La pieza de este anuncio ya no existe; elige otra.');
  if (asset.kind !== 'image' && asset.kind !== 'video') throw new HttpError(400, 'El anuncio lleva una foto o un video.');
  assertFaithful(asset.meta);
  const kind = asset.kind as UploadedFile['type'];
  if (kind === 'video' && hasAdVideo(d)) return { url: '', type: kind };
  // Zernio borra a los 7 días lo que se sube: un borrador de hace más se vuelve a subir.
  const fresh = !!d.media_uploaded_at && Date.now() - new Date(d.media_uploaded_at).getTime() < MEDIA_MAX_AGE_MS;
  if (d.media_url && d.media_asset_id === d.asset_id && (fresh || o.sameAsBefore)) return { url: d.media_url, type: kind };
  const max = kind === 'video' ? AD_VIDEO_MAX_BYTES : ATTACHMENT_MAX_BYTES;
  const abs = attachmentAbsolutePath(asset.file_path);
  const size = await fs.promises.stat(abs).then((st) => st.size).catch(() => -1);
  if (size < 0) throw new HttpError(400, kind === 'video' ? 'El archivo de ese video ya no está guardado; elige otro.' : 'El archivo de esa foto ya no está guardado; elige otra.');
  const mb = Math.round(max / 1024 / 1024);
  if (size > max) throw new HttpError(400, kind === 'video' ? `El video supera ${mb} MB` : `La foto supera ${mb} MB`);
  let media: { url: string; type: string };
  try {
    media = await uploadMedia(d.account_id, await fs.promises.readFile(abs), asset.file_path.split('/').pop() || `pieza.${asset.format || (kind === 'video' ? 'mp4' : 'jpg')}`);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    viaZernioErr(e);
  }
  if (media.type !== kind) throw new HttpError(400, kind === 'video' ? 'Ese video no está en MP4; elige otro.' : 'Esa foto no es JPG, PNG ni WEBP; elige otra.');
  await query(`UPDATE ad_whatsapp_drafts SET media_url = $2, media_asset_id = $3, media_uploaded_at = now() WHERE id = $1`, [d.id, media.url, d.asset_id]);
  return { url: media.url, type: kind };
}

/**
 * Meta solo revisa (`validateOnly`) un video que ya está en la cuenta publicitaria: se sube una vez, se espera a que Meta lo
 * procese y después se usa su id. Subirlo no crea ningún anuncio ni gasta.
 */
async function ensureAdVideo(d: AdDraftRow, zernioAccountId: string, url: string): Promise<string> {
  const client = clientForAccount(d.account_id);
  const where = { accountId: zernioAccountId, adAccountId: d.ad_account_id };
  const forget = () => query(`UPDATE ad_whatsapp_drafts SET ads_video_id = '', ads_video_key = '' WHERE id = $1`, [d.id]);
  let id = hasAdVideo(d) ? d.ads_video_id : '';
  let status = '';
  try {
    if (!id) {
      const up = await client.call<any>('POST', '/ads/videos', { ...where, videoUrl: url, name: d.name, async: true }, { timeoutMs: 90_000 });
      id = clip(up?.video?.id ?? '', 120);
      if (!id) throw new HttpError(502, 'Meta no recibió el video; inténtalo de nuevo en unos minutos.');
      status = String(up.video.status ?? '');
      await query(`UPDATE ad_whatsapp_drafts SET ads_video_id = $2, ads_video_key = $3 WHERE id = $1`, [d.id, id, videoKey(d)]);
    }
    const until = Date.now() + videoWait.totalMs;
    for (;;) {
      if (status === 'ready') return id;
      if (status === 'error') {
        await forget();
        throw new HttpError(400, 'Meta no pudo procesar ese video. Usa un MP4 de al menos 3 segundos o elige otra pieza.');
      }
      if (status && Date.now() >= until) throw new HttpError(409, 'Meta todavía está procesando el video. Espera un minuto y pulsa «Revisar» otra vez.');
      if (status) await new Promise((done) => setTimeout(done, videoWait.everyMs));
      const now = await client.call<any>('GET', `/ads/videos/${encodeURIComponent(id)}?${new URLSearchParams(where)}`);
      status = String(now?.video?.status ?? 'processing');
    }
  } catch (e) {
    // Lo borraron de la cuenta publicitaria: la próxima revisión lo sube de nuevo.
    if (id && e instanceof ZernioError && e.status === 404) { await forget(); throw new HttpError(409, 'Meta ya no tiene ese video. Pulsa «Revisar» otra vez para volver a subirlo.'); }
    viaZernioErr(e);
  }
}

/** La conexión de Meta con que se crea el anuncio. */
async function adsConnection(d: AdDraftRow): Promise<string> {
  const conn = await queryOne<{ zernio_account_id: string; status: string }>(
    `SELECT zernio_account_id, status FROM ad_connections WHERE id = $1 AND account_id = $2 AND network = 'meta'`, [d.connection_id, d.account_id]);
  if (!conn) throw new HttpError(400, 'La conexión de anuncios de Meta ya no está; vuelve a conectarla en Anuncios.');
  if (conn.status !== 'active') throw new HttpError(409, 'Hay que volver a conectar los anuncios de Meta antes de seguir.');
  return conn.zernio_account_id;
}

/** La foto o el video listos para Meta. Al publicar, el video ya se subió al revisar: no se sube ni se espera nada. */
async function readyMedia(d: AdDraftRow, zernioAccountId: string, o: { launching?: boolean; sameAsBefore?: boolean } = {}): Promise<AdMedia> {
  const file = await ensureFile(d, o);
  if (file.type === 'image') return { type: 'image', url: file.url };
  if (o.launching) {
    if (!hasAdVideo(d)) throw new HttpError(409, 'Falta subir el video a Meta: pulsa «Revisar» otra vez.');
    return { type: 'video', id: d.ads_video_id };
  }
  return { type: 'video', id: await ensureAdVideo(d, zernioAccountId, file.url) };
}

/** La petición que crea el anuncio (uno solo, con presupuesto diario): foto o video, nunca los dos. */
export function adRequest(d: AdDraftRow, zernioAccountId: string, media: AdMedia) {
  const to = destinationRequest(d);
  return {
    path: to.path,
    body: {
      accountId: zernioAccountId,
      adAccountId: d.ad_account_id,
      name: d.name,
      ...to.body,
      budgetAmount: Number(d.daily_budget),
      budgetType: 'daily',
      ...(d.currency ? { currency: d.currency } : {}),
      headline: d.headline,
      body: d.body,
      // Sin portada, Meta toma un cuadro del video.
      ...(media.type === 'video' ? { video: { id: media.id } } : { imageUrl: media.url }),
      countries: d.countries,
      ageMin: d.age_min,
      ageMax: d.age_max,
      // Solo la fecha: termina a las 23:59:59 de ese día en la hora de la cuenta publicitaria.
      ...(d.ends_on ? { endDate: d.ends_on } : {}),
      ...(d.special_category ? { specialAdCategories: [d.special_category], specialAdCategoryCountry: d.countries } : {}),
    },
  };
}

/**
 * «Revisar»: Meta revisa el anuncio sin crearlo (`validateOnly`). Si lo aceptaría queda «revisado» en esta versión; si
 * no, quedan sus problemas en palabras del negocio. Nunca gasta.
 */
export async function checkDraft(accountId: string, id: string) {
  const d = await getDraft(accountId, id);
  assertConfirmed(d);
  if (!EDITABLE.includes(d.status)) throw new HttpError(409, 'Este anuncio ya se publicó.');
  const day = await today(accountId);
  const late = endProblem(d.ends_on, day);
  if (late) throw new HttpError(409, late);
  const zernioAccountId = await adsConnection(d);
  const req = adRequest(d, zernioAccountId, await readyMedia(d, zernioAccountId));
  let res: any;
  try {
    res = await clientForAccount(accountId).call<any>('POST', req.path, { ...req.body, validateOnly: true });
  } catch (e) {
    if (e instanceof ZernioError && (e.status === 400 || e.status === 403 || e.status === 409 || e.status === 422)) {
      const row = await queryOne<AdDraftRow>(
        `UPDATE ad_whatsapp_drafts SET status = 'draft', checked_version = NULL, problems = $3, warnings = '[]', updated_at = now()
          WHERE id = $1 AND account_id = $2 AND version = $4 AND status = ANY($5) RETURNING ${COLUMNS}`,
        [id, accountId, JSON.stringify([zernioProblem(e)]), d.version, EDITABLE]);
      if (!row) throw new HttpError(409, 'El anuncio cambió mientras se revisaba; revísalo otra vez.');
      return publicDraft(row);
    }
    viaZernioErr(e);
  }
  const ownText = await checkBrandText(accountId, [d.headline, d.body, d.welcome_text].filter(Boolean).join('\n'));
  const warnings = [
    // Primero lo del texto: un precio o una oferta que el negocio no tiene se corrige antes de gastar en el anuncio.
    ...ownText.map((i) => clip(i.detalle, 240)),
    ...(d.destination !== 'web' && !(await answersOn(accountId, d.destination))
      ? [`No hay un agente encendido contestando en ${CHAT_NAME[d.destination]}: quien toque el anuncio no recibirá respuesta automática.`] : []),
    ...(Array.isArray(res?.warnings) ? res.warnings : []).map((w: unknown) => clip(typeof w === 'string' ? w : (w as any)?.message ?? JSON.stringify(w), 240)),
    ...(Array.isArray(res?.results) ? res.results : [])
      .filter((r: any) => r?.status === 'unverified')
      .map((r: any) => clip(`Meta no pudo confirmar ${r?.node ?? 'una parte'}${r?.reason ? `: ${r.reason}` : ''}`, 240)),
  ].slice(0, 10);
  const row = await queryOne<AdDraftRow>(
    `UPDATE ad_whatsapp_drafts SET status = 'checked', checked_version = version, problems = '[]', warnings = $3, error = '', updated_at = now()
      WHERE id = $1 AND account_id = $2 AND version = $4 AND status = ANY($5) RETURNING ${COLUMNS}`,
    [id, accountId, JSON.stringify(warnings), d.version, EDITABLE]);
  if (!row) throw new HttpError(409, 'El anuncio cambió mientras se revisaba; revísalo otra vez.');
  return publicDraft(row);
}

/** Por qué no se puede lanzar (null = se puede). Se revisa antes de pedir nada a Meta. */
export function launchBlocker(d: AdDraftRow, confirmBudget: number, launch: Pick<AdsLaunchSettings, 'enabled' | 'max_daily_budget'>): string | null {
  if (!launch.enabled) return 'Publicar anuncios está apagado en esta instalación. El superadministrador lo enciende en Sistema › Publicar anuncios (o con ADS_LAUNCH_ENABLED en el servidor).';
  if (d.status === 'unconfirmed' && !canRetry(d)) return UNCONFIRMED;
  if (d.status !== 'unconfirmed' && (d.status !== 'checked' || d.checked_version !== d.version)) return 'Primero «Revisar»: solo se lanza lo que Meta ya revisó, sin cambios después.';
  if (Number(confirmBudget) !== Number(d.daily_budget)) return 'Escribe el mismo presupuesto diario del anuncio para confirmar el gasto.';
  if (Number(d.daily_budget) > launch.max_daily_budget) return `El presupuesto diario pasa del tope de la instalación (${launch.max_daily_budget}).`;
  return null;
}

/**
 * Qué se sabe de un lanzamiento que falló: `no` = seguro no se creó; `retry` = no se sabe y repetir con la misma llave es
 * seguro; `look` = no se sabe y Zernio pudo soltar la llave (5xx) o repetiría el error: alguien tiene que ver en Meta.
 * https://docs.zernio.com/guides/idempotency
 */
export function launchDoubt(e: unknown): 'no' | 'retry' | 'look' {
  if (e instanceof ZernioBusyError || e instanceof NotSentError || e instanceof HttpError || neverConnected(e)) return 'no';
  if (!(e instanceof ZernioError)) return 'retry';
  const data = JSON.stringify(e.data ?? {});
  // La petición anterior con esta llave sigue en curso.
  if (e.status === 409 && /idempotency/i.test(data)) return 'retry';
  if (e.status >= 500 || e.status === 408 || /idempotency_key_reused/.test(data)) return 'look';
  // Un rechazo que dejó algo creado en la cuenta publicitaria.
  return /"cleanup":"(left_behind|kept)"/.test(data) ? 'look' : 'no';
}

/**
 * La fila sigue siendo de este intento. Uno que tardó de más ya pudo pasar a «sin confirmar», reintentarse o liberarse: su
 * falla tardía no debe pisar lo que siguió (quedaría editable y saldría un segundo anuncio).
 */
const OWN_ATTEMPT = (version: string, started: string) => `status = 'launching' AND version = ${version} AND launch_started_at = ${started}`;

/** Se pidió crear el anuncio y no se sabe si existe. El plazo para repetir cuenta desde el primer intento. */
async function markUnconfirmed(d: AdDraftRow, doubt: 'retry' | 'look'): Promise<string> {
  const row = await queryOne<{ error: string }>(
    `UPDATE ad_whatsapp_drafts SET status = 'unconfirmed', checked_version = NULL, updated_at = now(),
            retry_until = CASE WHEN $3 THEN coalesce(retry_until, launch_started_at + make_interval(secs => $4)) END, error = CASE WHEN $3 THEN $5 ELSE $6 END
      WHERE id = $1 AND account_id = $2 AND ${OWN_ATTEMPT('$7', '$8')} RETURNING error`,
    [d.id, d.account_id, doubt === 'retry', RETRY_SAFE_MS / 1000, DOUBT_RETRY, DOUBT_LOOK, d.version, d.launch_started_at]);
  return row?.error ?? DOUBT_LOOK;
}

/**
 * «Lanzar»: crea el anuncio en Meta (gasta desde hoy). Se aparta primero («lanzando») para que dos clics no lo creen dos
 * veces. Uno «sin confirmar» se repite igual (misma llave y mismo contenido): Zernio devuelve el que ya creó.
 */
export async function launchDraft(accountId: string, id: string, userId: string | null, confirmBudget: number, seenVersion?: number) {
  const d = await getDraft(accountId, id);
  // Se paga solo el anuncio que la persona leyó: si alguien lo cambió y lo revisó otra vez mientras tanto, se vuelve a leer.
  if (seenVersion !== undefined && seenVersion !== d.version) throw new HttpError(409, 'El anuncio cambió después de que lo revisaste: recarga la página y léelo otra vez antes de publicarlo.');
  const launch = await adsLaunchSettings();
  const blocker = launchBlocker(d, confirmBudget, launch);
  if (blocker) throw new HttpError(launch.enabled ? 409 : 403, blocker);
  const unit = await adUnitBlocker(accountId, d.asset_id);
  if (unit) throw new HttpError(409, unit);
  const wasInDoubt = d.status === 'unconfirmed';
  // Uno en duda se repite tal cual; su fecha ya se revisó al publicarlo.
  const late = wasInDoubt ? null : endProblem(d.ends_on, await today(accountId));
  if (late) throw new HttpError(409, late);
  const claimed = await queryOne<AdDraftRow>(
    `UPDATE ad_whatsapp_drafts SET status = 'launching', launch_started_at = date_trunc('milliseconds', now()), error = '', updated_at = now(),
            retry_until = CASE WHEN status = 'unconfirmed' THEN retry_until END
      WHERE id = $1 AND account_id = $2 AND version = $3 AND status = $4
        AND ((status = 'checked' AND checked_version = version) OR (status = 'unconfirmed' AND retry_until > now())) RETURNING ${COLUMNS}`,
    [id, accountId, d.version, d.status]);
  if (!claimed) throw new HttpError(409, 'Este anuncio ya se está publicando o cambió; vuelve a abrirlo.');
  let res: any;
  let asked = false;
  try {
    const zernioAccountId = await adsConnection(claimed);
    const req = adRequest(claimed, zernioAccountId, await readyMedia(claimed, zernioAccountId, { launching: true, sameAsBefore: wasInDoubt }));
    asked = true;
    res = await clientForAccount(accountId).call<any>('POST', req.path, req.body, { idempotencyKey: `riverrun-ctwa-${id}-v${claimed.version}`, timeoutMs: 90_000 });
  } catch (e) {
    const doubt = asked ? launchDoubt(e) : 'no';
    // Al repetir uno en duda, un rechazo de ahora no dice qué pasó con el primer intento: la duda sigue.
    if (doubt !== 'no' || wasInDoubt) {
      const msg = await markUnconfirmed(claimed, doubt === 'look' ? 'look' : 'retry');
      await logEvent({ level: 'error', source: 'admin', message: 'Anuncio: no se sabe si se publicó', accountId, details: { draft: id, error: clip((e as any)?.message ?? e, 300) } });
      // Si sí salió, aparecerá entre las campañas de Anuncios.
      await queueAdSync(accountId, d.connection_id, 60_000).catch(() => undefined);
      throw new HttpError(502, msg);
    }
    const msg = e instanceof ZernioError ? zernioProblem(e) : e instanceof HttpError ? e.message
      : e instanceof ZernioBusyError ? 'La conexión con las redes está ocupada en este momento; inténtalo de nuevo en un minuto.'
        : 'No se pudo abrir la conexión con Meta y el anuncio no se publicó. Inténtalo de nuevo en unos minutos.';
    // Versión nueva: el siguiente intento lleva su propia llave, con su plazo completo.
    await query(`UPDATE ad_whatsapp_drafts SET status = 'failed', version = version + 1, checked_version = NULL, error = $3, updated_at = now() WHERE id = $1 AND account_id = $2 AND ${OWN_ATTEMPT('$4', '$5')}`,
      [id, accountId, clip(msg, 500), claimed.version, claimed.launch_started_at]);
    await logEvent({ level: 'warn', source: 'admin', message: 'Anuncio: no se pudo lanzar', accountId, details: { draft: id, error: clip(msg, 300) } });
    throw new HttpError(e instanceof ZernioError && e.status === 402 ? 402 : 502, msg);
  }
  const ad = res?.ad ?? (Array.isArray(res?.ads) ? res.ads[0] : null) ?? {};
  const campaignId = clip(ad?.platformCampaignId ?? res?.platformCampaignId ?? '', 120);
  const adId = clip(ad?.platformAdId ?? '', 120);
  const adSetId = clip(ad?.platformAdSetId ?? '', 120);
  // Aceptado pero sin decir cuál (respuesta cortada): repetir con la misma llave trae los datos del anuncio.
  if (!campaignId) {
    const msg = await markUnconfirmed(claimed, 'retry');
    await logEvent({ level: 'error', source: 'admin', message: 'Anuncio: se aceptó sin decir qué campaña creó', accountId, details: { draft: id } });
    await queueAdSync(accountId, d.connection_id, 60_000).catch(() => undefined);
    throw new HttpError(502, msg);
  }
  const notes = [res?.message, ...(Array.isArray(res?.warnings) ? res.warnings : [])]
    .map((w) => clip(typeof w === 'string' ? w : (w as any)?.message ?? '', 240)).filter(Boolean);
  // Meta pudo crear todo y negarse a encenderlo: queda en pausa (sin gastar) y se dice por qué.
  const activationFailed = notes.some((n) => /activation_failed/i.test(n)) || String(ad?.status ?? '') === 'paused';
  const warnings = activationFailed
    ? ['Meta creó el anuncio pero no lo encendió; quedó en pausa sin gastar. Revisa la cuenta en Meta Business.', ...notes]
    : notes;
  const row = await queryOne<AdDraftRow>(
    // launch_price: el precio que tenía el producto de la pieza al publicarse (el que pudo salir en el anuncio); el Auditor
    // avisa si después cambia en el inventario (src/team/price-alerts.ts).
    `UPDATE ad_whatsapp_drafts SET status = $3, platform_campaign_id = $4, platform_ad_id = $5, warnings = $6, launched_by = $7, launched_at = now(), retry_until = NULL,
            platform_adset_id = $11, needs_activation = $12,
            launch_price = (SELECT nullif(p.price, '') FROM creative_assets a JOIN creative_products p ON p.id = a.product_id AND p.account_id = a.account_id
                             WHERE a.id = ad_whatsapp_drafts.asset_id AND a.account_id = ad_whatsapp_drafts.account_id),
            updated_at = now()
      -- Una respuesta tardía también cuenta si nadie lo lanzó mientras tanto: el anuncio existe y así ya no se publica otro.
      WHERE id = $1 AND account_id = $2 AND ((${OWN_ATTEMPT('$8', '$9')}) OR status = ANY($10)) RETURNING ${COLUMNS}`,
    [id, accountId, activationFailed ? 'paused' : 'launched', campaignId, adId, JSON.stringify(warnings.slice(0, 10)), userId, claimed.version, claimed.launch_started_at, ['unconfirmed', ...EDITABLE], adSetId, activationFailed]);
  if (!row) {
    // Otro intento ya sigue su curso (con la misma llave recibe este mismo anuncio).
    await logEvent({ level: 'error', source: 'admin', message: `Anuncio: una respuesta tardía creó la campaña ${campaignId}; revisa en Meta que no haya dos`, accountId, details: { draft: id, campaign: campaignId } });
    return publicDraft(await getDraft(accountId, id));
  }
  await logEvent({ level: 'info', source: 'admin', message: `Anuncio publicado: ${d.name}`, accountId, details: { draft: id, campaign: campaignId, budget: Number(d.daily_budget), currency: d.currency } });
  await queueAdSync(accountId, d.connection_id, 60_000).catch(() => undefined);
  return publicDraft(row);
}

/**
 * Una persona ya buscó en Meta el anuncio «sin confirmar». Si no salió, vuelve a «no se publicó» con versión nueva (llave
 * nueva); si salió, queda publicado, aunque sin su campaña aquí no se puede pausar desde Riverrun.
 */
export async function resolveUnconfirmed(accountId: string, id: string, userId: string | null, published: boolean) {
  await getDraft(accountId, id);
  const row = await queryOne<AdDraftRow>(
    published
      ? `UPDATE ad_whatsapp_drafts SET status = 'launched', launched_by = $3, launched_at = launch_started_at, error = '', warnings = $4, retry_until = NULL, updated_at = now()
          WHERE id = $1 AND account_id = $2 AND status = 'unconfirmed' RETURNING ${COLUMNS}`
      : `UPDATE ad_whatsapp_drafts SET status = 'failed', version = version + 1, checked_version = NULL, error = '', retry_until = NULL, updated_at = now()
          WHERE id = $1 AND account_id = $2 AND status = 'unconfirmed' RETURNING ${COLUMNS}`,
    published ? [id, accountId, userId, JSON.stringify(['Este anuncio se pausa desde el Administrador de anuncios de Meta: aquí no quedó ligado a su campaña.'])] : [id, accountId]);
  if (!row) throw new HttpError(409, 'Este anuncio ya no está sin confirmar; recarga la página.');
  await logEvent({ level: 'info', source: 'admin', message: `Anuncio sin confirmar: una persona dijo que ${published ? 'sí' : 'no'} se publicó`, accountId, details: { draft: id, user: userId } });
  return publicDraft(row);
}

/** Pausar (deja de gastar) o reanudar la campaña en Meta. Reanudar vuelve a gastar: pide el lanzamiento encendido. */
export async function setDraftRunning(accountId: string, id: string, running: boolean) {
  const d = await getDraft(accountId, id);
  if (d.status === 'launched' && !d.platform_campaign_id) throw new HttpError(409, 'Este anuncio se pausa desde el Administrador de anuncios de Meta: aquí no quedó ligado a su campaña.');
  if (!d.platform_campaign_id || !['launched', 'paused'].includes(d.status)) throw new HttpError(409, 'Este anuncio no está publicado.');
  if (running) {
    const launch = await adsLaunchSettings();
    if (!launch.enabled) throw new HttpError(403, 'Publicar anuncios está apagado en esta instalación. El superadministrador lo enciende en Sistema › Publicar anuncios (o con ADS_LAUNCH_ENABLED en el servidor).');
    // El tope pudo bajar mientras estaba en pausa: reanudar gasta igual que lanzar.
    if (Number(d.daily_budget) > launch.max_daily_budget) throw new HttpError(409, `El presupuesto diario pasa del tope de la instalación (${launch.max_daily_budget}).`);
    if (endProblem(d.ends_on, await today(accountId))) throw new HttpError(409, 'Este anuncio ya terminó en su fecha final; arma uno nuevo para volver a anunciarte.');
  }
  const unit = running ? await adUnitBlocker(accountId, d.asset_id) : null;
  if (unit) throw new HttpError(409, unit);
  const conn = await queryOne<{ platform: string }>(`SELECT platform FROM ad_connections WHERE id = $1 AND account_id = $2`, [d.connection_id, accountId]);
  if (conn?.platform === 'meta_mcp') {
    const { buildMetaMcpStatusArgs, callMetaMcpTool, inspectMetaMcpTool } = await import('./meta-mcp.js');
    const actInfo = running ? await inspectMetaMcpTool(accountId, 'ads_activate_entity') : null;
    const useActivate = Boolean(running && actInfo?.tool);
    const tool = useActivate ? 'ads_activate_entity' : 'ads_update_entity';
    const targetInfo = useActivate ? actInfo! : await inspectMetaMcpTool(accountId, 'ads_update_entity');
    const args = buildMetaMcpStatusArgs(targetInfo.tool, {
      entityId: d.platform_campaign_id,
      entityType: 'campaign',
      adAccountId: d.ad_account_id,
      ...(useActivate ? {} : { status: running ? 'ACTIVE' : 'PAUSED' }),
    });
    const res = await callMetaMcpTool(accountId, null, { tool, args });
    if (res.is_error) {
      throw new HttpError(502, running
        ? `Meta Ads MCP no pudo reanudar la campaña: ${res.text.slice(0, 220)}`
        : `Meta Ads MCP no pudo pausar la campaña: ${res.text.slice(0, 220)}`);
    }
  } else {
    try {
      const client = clientForAccount(accountId);
      // Meta no lo encendió al crearlo: encender solo la campaña dejaría apagados el conjunto o el anuncio.
      if (running && d.needs_activation) {
        if (!d.platform_ad_id || !d.platform_adset_id) throw new HttpError(409, 'Meta no encendió una parte de este anuncio: enciéndelo en el Administrador de anuncios de Meta.');
        await client.call<any>('PUT', `/ads/${encodeURIComponent(d.platform_ad_id)}/status`, { status: 'active' });
        await client.call<any>('PUT', `/ads/ad-sets/${encodeURIComponent(d.platform_adset_id)}/status`, { status: 'active', platform: 'facebook' });
      }
      await client.call<any>('PUT', `/ads/campaigns/${encodeURIComponent(d.platform_campaign_id)}/status`,
        { status: running ? 'active' : 'paused', platform: 'facebook' });
    } catch (e) {
      viaZernioErr(e);
    }
  }
  const row = await queryOne<AdDraftRow>(
    `UPDATE ad_whatsapp_drafts SET status = $3, needs_activation = needs_activation AND $3 = 'paused', updated_at = now() WHERE id = $1 AND account_id = $2 RETURNING ${COLUMNS}`,
    [id, accountId, running ? 'launched' : 'paused']);
  await logEvent({ level: 'info', source: 'admin', message: `Anuncio ${running ? 'reanudado' : 'pausado'}: ${d.name}`, accountId, details: { draft: id } });
  await queueAdSync(accountId, d.connection_id, 30_000).catch(() => undefined);
  return publicDraft(row!);
}

/** Uno que quedó «lanzando» sin respuesta (el proceso se cayó): quizá sí se creó, así que queda «sin confirmar». */
export async function releaseStuckLaunches(): Promise<number> {
  const rows = await query(
    `UPDATE ad_whatsapp_drafts SET status = 'unconfirmed', checked_version = NULL,
            retry_until = coalesce(retry_until, launch_started_at + make_interval(secs => $2)), error = $3, updated_at = now()
      WHERE status = 'launching' AND launch_started_at < now() - make_interval(secs => $1) RETURNING id`, [LAUNCH_STUCK_MS / 1000, RETRY_SAFE_MS / 1000, DOUBT_RETRY]);
  return rows.length;
}

/**
 * Los que ya pasaron su último día quedan en pausa: Meta dejó de mostrarlos, así que no deben contarse como activos ni
 * pedir que alguien los pause. Un día de margen, porque terminan en la hora de la cuenta publicitaria.
 */
export async function closeEndedAds(): Promise<number> {
  return (await query(`UPDATE ad_whatsapp_drafts SET status = 'paused', updated_at = now() WHERE status = 'launched' AND ends_on < current_date - 1 RETURNING id`)).length;
}

export function startAdLaunchWatch(intervalMs = 60_000) {
  setInterval(() => void Promise.all([releaseStuckLaunches(), closeEndedAds()]).catch((e) => logEvent({ level: 'warn', source: 'channel', message: `Anuncios: ${e?.message ?? e}` })), intervalMs).unref();
}
