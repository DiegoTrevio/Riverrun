/**
 * Contenido (motor creativo, docs/motor-creativo.md): marca, productos, recortes, estimados, trabajos y piezas.
 * Publicidad (`/api/advertising`: anuncios por plataforma y video de anuncio) es un apartado propio con sus trabajos y
 * piezas; comparte con Contenido la marca, los productos, el complemento y el tope de gasto.
 * Leer: cualquier persona de la cuenta. Editar y gastar: administradores (y el superadmin con `account_id`).
 * Sin MOTOR_TOKEN el módulo responde 503; sin el complemento activo, 402 (`creative_disabled`).
 */
import { confirmFaithful, fidelityHold } from '../creative/fidelity.js';
import { teamPiecesConfirmed } from '../team/content.js';
import fs from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, notFound, requireRole, targetAccount } from '../access.js';
import { attachmentAbsolutePath } from '../attachments.js';
import { query, queryOne } from '../db.js';
import { COPILOT_BLOCKED, fromCopilot, stepUp } from '../identity/step-up.js';
import { limited } from '../identity/rate-limit.js';
import { copilotGranted } from '../identity/copilot-grant.js';
import { logEvent } from '../logs.js';
import { assertUploadAllowed, assertWithinLimit } from '../billing/limits.js';
import { BrandProfile, clearLogo, getBrand, publicBrand, pushBrand, saveBrand, setLogo, BRAND_FIELDS } from '../creative/brand.js';
import { postsOfAssets, type AssetPost } from '../creative/library.js';
import { AD_VIDEO_MAX_BYTES, deleteAdAsset, uploadAdAsset } from '../ads/whatsapp.js';
import { withUploadSlot } from '../upload-slots.js';
import { addonStatus, assertAddonEnabled, setAddon } from '../creative/budget.js';
import { assetMime, logoPath, photoTypeOrThrow, PHOTO_MAX_BYTES, REFERENCE_VIDEO_MAX_BYTES, referenceVideoType, removeRel, writeNew } from '../creative/files.js';
import { AD_KINDS, CreateJob, DesignPreviewBody, JobInput, cancelJob, createJob, estimate, getJob, listJobs, previewDesign, publicJob, sectionOf, type JobInputT, type JobRow, type Section } from '../creative/jobs.js';
import * as motor from '../creative/motor-client.js';
import { MotorError, NOT_CONFIGURED, motorConfigured } from '../creative/motor-client.js';
import * as products from '../creative/service.js';
import { IDEA_STATUSES, listIdeas, publicIdea, setIdeaStatus, STYLE_REFERENCE_MAX_BYTES, uploadStyleReference } from '../creative/studio.js';
import { assertVerified } from './onboarding.js';
import { dispositionHeader, parse, sendRanged } from './util.js';

const HOUR = 3600_000;
/** Trabajos que gastan, por cuenta y hora; estimados por cuenta y hora. */
export const CREATIVE_LIMITS = { jobsPerHour: 30, estimatesPerHour: 120, previewsPerHour: 120 };

const Id = z.object({ id: z.string().uuid() });
const PRODUCTS_FROM_INVENTORY_MAX = 500;
const Field = z.enum(BRAND_FIELDS);

/** El módulo necesita el motor configurado (MOTOR_TOKEN). */
async function ready(_req: FastifyRequest, reply: FastifyReply) {
  if (!motorConfigured()) return reply.code(503).send({ error: NOT_CONFIGURED, code: 'motor_not_configured' });
}

const accountOf = (req: any) => targetAccount(req.user, req.query?.account_id ?? req.body?.account_id);

/** Cuenta del pedido con el complemento activo (para todo lo que habla con el motor o lo cambia). */
async function enabledAccount(req: any): Promise<string> {
  const accountId = await accountOf(req);
  await assertAddonEnabled(accountId);
  return accountId;
}

/**
 * Rutas de un producto: primero se comprueba que sea de la cuenta (404 sin revelar nada de otra), después que el motor
 * esté configurado (503) y el complemento activo (402).
 */
async function ownedProduct(req: any): Promise<{ accountId: string; id: string }> {
  const accountId = await accountOf(req);
  const id = parse(Id, req.params).id;
  await products.getProduct(accountId, id);
  if (!motorConfigured()) throw new HttpError(503, NOT_CONFIGURED, undefined, { code: 'motor_not_configured' });
  await assertAddonEnabled(accountId);
  return { accountId, id };
}

/**
 * Lo que gasta, con tope por hora. Desde el Copiloto (o un asistente externo por MCP): un estimado sí (no gasta), un
 * trabajo solo con el permiso de un uso que da la persona al escribir su código en la tarjeta de esa propuesta.
 */
async function spendingAccount(req: any, what: 'jobs' | 'estimates'): Promise<string> {
  if (fromCopilot(req) && what === 'jobs' && !copilotGranted(req)) throw new HttpError(403, COPILOT_BLOCKED);
  const accountId = await enabledAccount(req);
  const max = what === 'jobs' ? CREATIVE_LIMITS.jobsPerHour : CREATIVE_LIMITS.estimatesPerHour;
  if (await limited(`creative-${what}:${accountId}`, max, HOUR)) throw new HttpError(429, 'Hiciste muchos pedidos de contenido en la última hora; espera un rato.');
  return accountId;
}

/** Lee el único archivo de un formulario, con el tope dado. */
async function readNamedFile(req: any, max: number): Promise<{ buffer: Buffer; name: string }> {
  let buffer: Buffer | undefined;
  let name = '';
  for await (const part of req.parts({ limits: { fileSize: max, files: 1 } })) {
    if (part.type !== 'file') continue;
    buffer = await part.toBuffer();
    name = String(part.filename ?? '');
    if (part.file.truncated) throw new HttpError(400, 'El archivo es demasiado grande');
  }
  if (!buffer) throw new HttpError(400, 'Elige un archivo');
  return { buffer, name };
}
const readFile = async (req: any, max: number) => (await readNamedFile(req, max)).buffer;

function serve(req: FastifyRequest, reply: FastifyReply, relPath: string, mime: string, downloadName?: string) {
  const abs = attachmentAbsolutePath(relPath);
  if (!fs.existsSync(abs)) throw notFound('El archivo ya no está guardado');
  const inline = /^(image\/(jpeg|png|webp)|video\/)/.test(mime) && !downloadName;
  reply.header('content-type', mime).header('x-content-type-options', 'nosniff').header('cache-control', 'private, max-age=300')
    .header('content-security-policy', "default-src 'none'; sandbox");
  if (!inline) reply.header('content-disposition', dispositionHeader(downloadName || relPath.split('/').pop() || 'archivo'));
  return sendRanged(req, reply, abs);
}

interface AssetRow { id: string; account_id: string; job_id: string | null; product_id: string | null; kind: string; platform: string; format: string; file_path: string; sha256: string; bytes: string; meta: Record<string, unknown>; created_at: Date }
const PREFIX: Record<Section, string> = { creative: '/api/creative', advertising: '/api/advertising' };
const publicAsset = (section: Section, posts?: Map<string, AssetPost[]>) => (a: AssetRow) => ({ id: a.id, manual: !a.job_id, ...(posts ? { posts: posts.get(a.id) ?? [] } : {}), job_id: a.job_id, product_id: a.product_id, kind: a.kind, platform: a.platform, format: a.format, hold: fidelityHold(a.meta), sha256: a.sha256, bytes: Number(a.bytes), meta: a.meta, created_at: a.created_at, url: `${PREFIX[section]}/assets/${a.id}/file` });

const WRONG_SECTION: Record<Section, string> = {
  creative: 'Los anuncios y el video de anuncio se piden en Publicidad.',
  advertising: 'Publicidad solo pide anuncios, videos de anuncio y conceptos de anuncio; lo demás se pide en Contenido.',
};

/** Un tipo de trabajo que es del otro apartado: 400 con el apartado correcto. */
function assertSection(section: Section, kind: string) {
  if (sectionOf(kind) !== section) throw new HttpError(400, WRONG_SECTION[section], undefined, { code: section === 'creative' ? 'use_advertising' : 'use_creative' });
}

/** Los textos de un diseño salen tal cual en la imagen: los escribe una persona en el panel, nunca el Copiloto ni el Equipo. */
function assertOwnWords(req: FastifyRequest, input: JobInputT) {
  if (input.kind === 'disenos' && input.options.textos && fromCopilot(req)) {
    throw new HttpError(400, 'Los textos propios de un diseño los escribe una persona en Contenido → Pedir un diseño. Sin ellos, el diseño usa los datos del producto.');
  }
}

/** Un trabajo de otro apartado responde como si no existiera (cada apartado ve solo lo suyo). */
async function sectionJob(section: Section, accountId: string, id: string): Promise<JobRow> {
  const job = await getJob(accountId, id);
  if (sectionOf(job.kind) !== section) throw notFound('Trabajo no encontrado');
  return job;
}

/**
 * Estimados, trabajos y piezas de un apartado. Contenido (`/api/creative`) y Publicidad (`/api/advertising`) comparten
 * el motor, el complemento, el tope de gasto y los límites por hora, pero cada uno pide y ve solo sus tipos de trabajo.
 */
function sectionRoutes(api: FastifyInstance, section: Section) {
  const admin = requireRole('admin');
  const base = PREFIX[section];
  const ads = section === 'advertising';

  // El apartado se decide por el tipo antes de validar y de contar el pedido en el límite por hora.
  api.post(`${base}/estimate`, { preHandler: [admin, ready] }, async (req: any) => {
    if (typeof req.body?.kind === 'string') assertSection(section, req.body.kind);
    const accountId = await spendingAccount(req, 'estimates');
    const input = parse(JobInput, req.body);
    assertSection(section, input.kind);
    assertOwnWords(req, input);
    return estimate(accountId, input);
  });

  api.post(`${base}/jobs`, { preHandler: [admin, ready] }, async (req: any, reply) => {
    if (typeof req.body?.kind === 'string') assertSection(section, req.body.kind);
    const accountId = await spendingAccount(req, 'jobs');
    const input = parse(JobInput, req.body);
    assertSection(section, input.kind);
    assertOwnWords(req, input);
    const c = parse(CreateJob, { ...req.body, idempotency_key: req.body?.idempotency_key ?? req.headers['idempotency-key'] });
    const r = await createJob(accountId, req.user.id, input, c);
    return reply.code(r.replay ? 200 : 202).send({ ...publicJob(r.job), replay: r.replay });
  });

  api.get(`${base}/jobs`, async (req: any) => {
    const q = parse(z.object({ product_id: z.string().uuid().optional(), status: z.enum(['queued', 'running', 'done', 'error', 'canceled']).optional() }), { product_id: req.query.product_id, status: req.query.status });
    return (await listJobs(await accountOf(req), { ...q, section })).map(publicJob);
  });

  api.get(`${base}/jobs/:id`, async (req: any) => publicJob(await sectionJob(section, await accountOf(req), parse(Id, req.params).id)));

  api.post(`${base}/jobs/:id/cancel`, { preHandler: admin }, async (req: any) => {
    const accountId = await accountOf(req);
    const id = parse(Id, req.params).id;
    await sectionJob(section, accountId, id); // 404 antes que 503: no se revela si existe en otra cuenta
    if (!motorConfigured()) throw new HttpError(503, NOT_CONFIGURED, undefined, { code: 'motor_not_configured' });
    return publicJob(await cancelJob(accountId, id));
  });

  /* Piezas: las de los trabajos de este apartado y las que el negocio subió aquí (las de Anuncios viven en Publicidad). */
  api.get(`${base}/assets`, async (req: any) => {
    const accountId = await accountOf(req);
    const q = parse(z.object({ product_id: z.string().uuid().optional(), job_id: z.string().uuid().optional(), platform: z.string().max(40).optional(), kind: z.enum(['image', 'video', 'zip', 'csv', 'json']).optional() }),
      { product_id: req.query.product_id, job_id: req.query.job_id, platform: req.query.platform, kind: req.query.kind });
    const rows = await query<AssetRow>(
      `SELECT a.* FROM creative_assets a LEFT JOIN creative_jobs j ON j.id = a.job_id
       WHERE a.account_id = $1 AND ($2::uuid IS NULL OR a.product_id = $2) AND ($3::uuid IS NULL OR a.job_id = $3) AND ($4::text IS NULL OR a.platform = $4) AND ($5::text IS NULL OR a.kind = $5)
         AND ((a.job_id IS NULL AND coalesce(a.meta->>'section', 'advertising') = $8) OR (j.id IS NOT NULL AND (j.kind = ANY($6::text[])) = $7))
       ORDER BY a.created_at DESC LIMIT 500`,
      [accountId, q.product_id ?? null, q.job_id ?? null, q.platform ?? null, q.kind ?? null, [...AD_KINDS], ads, section],
    );
    // En qué publicaciones va cada pieza: solo para quien administra las publicaciones.
    const posts = req.user.role === 'agent' ? undefined : await postsOfAssets(accountId, rows.map((r) => r.id));
    return rows.map(publicAsset(section, posts));
  });

  /** Guardar una foto o un video propio para usarlo o programarlo después: no pide el motor ni el complemento (no gasta). */
  api.post(`${base}/assets`, { preHandler: admin }, async (req: any) => {
    assertVerified(req.user);
    const accountId = await accountOf(req);
    if (!req.isMultipart?.()) throw new HttpError(400, 'Sube una foto o un video');
    return withUploadSlot(accountId, Number(req.headers['content-length']), async () => {
      const file = await readNamedFile(req, AD_VIDEO_MAX_BYTES);
      return uploadAdAsset(accountId, { buffer: file.buffer, filename: file.name, section, mov: true });
    });
  });

  /** Borrar una pieza subida por el negocio. Lo ya programado conserva su propia copia y sale igual. */
  api.delete(`${base}/assets/:id`, { preHandler: admin }, async (req: any) => {
    await deleteAdAsset(await accountOf(req), parse(Id, req.params).id, section);
    return { ok: true };
  });

  /**
   * «Es mi producto»: una persona comparó con su foto una pieza que la IA redibujó y se puede publicar. Solo desde el
   * panel: ni el Copiloto ni el Equipo ven la imagen junto a la foto, así que no pueden confirmarla por el negocio.
   */
  api.post(`${base}/assets/:id/confirm`, { preHandler: admin }, async (req: any) => {
    if (fromCopilot(req)) throw new HttpError(403, 'Una persona tiene que comparar la pieza con la foto real y confirmarla en el panel.');
    const accountId = await accountOf(req);
    const id = parse(Id, req.params).id;
    const a = await queryOne<{ job_kind: string | null }>(
      `SELECT j.kind AS job_kind FROM creative_assets a JOIN creative_jobs j ON j.id = a.job_id WHERE a.id = $1 AND a.account_id = $2`, [id, accountId]);
    if (!a?.job_kind || sectionOf(a.job_kind) !== section) throw notFound('Pieza no encontrada');
    const { job_id } = await confirmFaithful(accountId, id, req.user.id);
    if (job_id) await teamPiecesConfirmed(accountId, job_id);
    return { ok: true };
  });

  api.get(`${base}/assets/:id/file`, async (req: any, reply) => {
    const accountId = await accountOf(req);
    const a = await queryOne<AssetRow & { job_kind: string | null }>(
      `SELECT a.*, j.kind AS job_kind FROM creative_assets a LEFT JOIN creative_jobs j ON j.id = a.job_id WHERE a.id = $1 AND a.account_id = $2`,
      [parse(Id, req.params).id, accountId],
    );
    if (!a || (a.job_kind ? sectionOf(a.job_kind) : a.meta?.section ?? 'advertising') !== section) throw notFound('Pieza no encontrada');
    const download = req.query.download === '1' || !['image', 'video'].includes(a.kind);
    return serve(req, reply, a.file_path, assetMime(a.file_path), download ? `${a.format || a.kind}-${a.id.slice(0, 8)}${a.file_path.slice(a.file_path.lastIndexOf('.'))}` : undefined);
  });
}


export async function creativeRoutes(api: FastifyInstance) {
  const admin = requireRole('admin');

  /* ------------------------------ Complemento ------------------------------ */

  api.get('/api/creative/addon', async (req: any) => ({ configured: motorConfigured(), ...(await addonStatus(await accountOf(req))) }));

  api.put('/api/creative/addon', { preHandler: requireRole('superadmin'), ...stepUp }, async (req: any) => {
    const b = parse(z.object({ account_id: z.string().uuid(), enabled: z.boolean().optional(), monthly_usd: z.number().finite().min(0).max(100000).nullable().optional() }), req.body);
    const accountId = await targetAccount(req.user, b.account_id);
    await setAddon(accountId, { enabled: b.enabled, monthly_usd: b.monthly_usd });
    const s = await addonStatus(accountId);
    await logEvent({ level: 'info', source: 'admin', message: `Contenido: complemento ${s.enabled ? 'activo' : 'apagado'}${s.monthly_usd === null ? '' : `, tope USD ${s.monthly_usd}/mes`}`, accountId });
    return { configured: motorConfigured(), ...s };
  });

  /* ------------------------------ Marca ------------------------------ */

  api.get('/api/creative/brand', async (req: any) => publicBrand(await getBrand(await accountOf(req))));

  api.put('/api/creative/brand', { preHandler: [admin, ready] }, async (req: any) => {
    const accountId = await enabledAccount(req);
    const b = parse(z.object({ profile: BrandProfile.default({}), confirm: z.array(Field).max(BRAND_FIELDS.length).default([]), unconfirm: z.array(Field).max(BRAND_FIELDS.length).default([]) }), req.body);
    const saved = await saveBrand(accountId, b.profile, { confirm: b.confirm, unconfirm: b.unconfirm });
    let sync_error: string | undefined;
    try {
      await pushBrand(accountId);
    } catch (e) {
      if (!(e instanceof MotorError)) throw e;
      sync_error = e.message; // quedó guardado; se vuelve a mandar antes del siguiente trabajo
    }
    return { ...publicBrand(saved), synced: !sync_error, ...(sync_error ? { sync_error } : {}) };
  });

  api.post('/api/creative/brand/logo', { preHandler: [admin, ready] }, async (req: any) => {
    const accountId = await enabledAccount(req);
    const buffer = await readFile(req, 5 * 1024 * 1024);
    const type = photoTypeOrThrow(buffer, 'logo');
    await assertUploadAllowed(accountId, buffer.length);
    const r = await motor.uploadBrandLogo(accountId, { buffer, filename: `logo${type.ext}`, mime: type.mime });
    const before = await getBrand(accountId);
    const rel = logoPath(accountId, type.ext);
    await writeNew(rel, buffer);
    const saved = await setLogo(accountId, rel, r.name || `logo${type.ext}`);
    if (before.logo_path) await removeRel(before.logo_path);
    return publicBrand(saved);
  });

  /** Quitar el logo: se borra la copia de Riverrun y el motor lo quita (`"logo": ""`); si no responde, se manda después. */
  api.delete('/api/creative/brand/logo', { preHandler: [admin, ready] }, async (req: any) => {
    const accountId = await enabledAccount(req);
    const { brand, previous } = await clearLogo(accountId);
    if (previous) await removeRel(previous);
    let sync_error: string | undefined;
    try {
      await pushBrand(accountId);
    } catch (e) {
      if (!(e instanceof MotorError)) throw e;
      sync_error = e.message;
    }
    return { ...publicBrand(brand), synced: !sync_error, ...(sync_error ? { sync_error } : {}) };
  });

  api.get('/api/creative/brand/logo', async (req: any, reply) => {
    const b = await getBrand(await accountOf(req));
    if (!b.logo_path) throw notFound('No hay logo');
    return serve(req, reply, b.logo_path, assetMime(b.logo_path).startsWith('image/') ? assetMime(b.logo_path) : 'application/octet-stream');
  });

  /** Importar la marca desde el sitio del negocio: un trabajo `marca` (con el estimado confirmado, como los demás). */
  api.post('/api/creative/brand/import', { preHandler: [admin, ready] }, async (req: any) => {
    const accountId = await spendingAccount(req, 'jobs');
    const b = parse(z.object({ url: z.string() }).passthrough(), req.body);
    const input = parse(JobInput, { kind: 'marca', options: { url: b.url } });
    const c = parse(CreateJob, { ...req.body, idempotency_key: req.body?.idempotency_key ?? req.headers['idempotency-key'] });
    const r = await createJob(accountId, req.user.id, input, c);
    return { ...publicJob(r.job), replay: r.replay };
  });

  /* ------------------------------ Productos ------------------------------ */

  api.get('/api/creative/products', async (req: any) => (await products.listProducts(await accountOf(req))).map(products.publicProduct));

  api.get('/api/creative/products/:id', async (req: any) => products.publicProduct(await products.getProduct(await accountOf(req), parse(Id, req.params).id)));

  api.post('/api/creative/products', { preHandler: [admin, ready] }, async (req: any) => {
    const accountId = await enabledAccount(req);
    const r = await products.createProduct(accountId, parse(products.ProductBody, req.body));
    await logEvent({ level: 'info', source: 'admin', message: `Contenido: producto creado (${r.product.title.slice(0, 80)})`, accountId });
    return { ...products.publicProduct(r.product), ...(r.sync_error ? { sync_error: r.sync_error } : {}) };
  });

  // Traer el inventario del bot (lista de precios con sus fotos) a Contenido. No gasta: solo copia datos y fotos. Las
  // fotos cuentan para el almacenamiento del plan; no cuentan como «subidas» (no las sube la persona, ya estaban).
  api.post('/api/creative/products/from-inventory', { preHandler: [admin, ready] }, async (req: any) => {
    const accountId = await enabledAccount(req);
    if (await limited(`creative-inventory:${accountId}`, 20, HOUR)) throw new HttpError(429, 'Ya trajiste el inventario muchas veces en la última hora; espera un rato.');
    const b = parse(z.object({ item_ids: z.array(z.string().uuid()).max(PRODUCTS_FROM_INVENTORY_MAX).optional() }), req.body ?? {});
    return products.importInventory(accountId, b.item_ids, { beforePhoto: async (bytes) => { await assertWithinLimit(accountId, 'storage_mb', Math.ceil(bytes / (1024 * 1024))); } });
  });

  api.put('/api/creative/products/:id', { preHandler: admin }, async (req: any) => {
    const { accountId, id } = await ownedProduct(req);
    const r = await products.updateProduct(accountId, id, parse(products.ProductPatch, req.body));
    return { ...products.publicProduct(r.product), ...(r.sync_error ? { sync_error: r.sync_error } : {}) };
  });

  // Borrar no exige el complemento: una cuenta que lo apagó puede limpiar lo que tenía.
  api.delete('/api/creative/products/:id', { preHandler: admin }, async (req: any) => {
    await products.deleteProduct(await accountOf(req), parse(Id, req.params).id);
    return { ok: true };
  });

  api.post('/api/creative/products/:id/photos', { preHandler: admin }, async (req: any) => {
    const { accountId, id } = await ownedProduct(req);
    const buffer = await readFile(req, PHOTO_MAX_BYTES);
    await assertUploadAllowed(accountId, buffer.length);
    const r = await products.addPhoto(accountId, id, buffer);
    return { ...products.publicProduct(r.product), ...(r.sync_error ? { sync_error: r.sync_error } : {}) };
  });

  // Video de referencia para el estudio de video (clonar su estructura). Vive solo en el motor: si se pierde, se sube otra vez.
  api.post('/api/creative/products/:id/reference-videos', { preHandler: admin }, async (req: any) => {
    const { accountId, id } = await ownedProduct(req);
    const buffer = await readFile(req, REFERENCE_VIDEO_MAX_BYTES);
    const type = referenceVideoType(buffer);
    if (!type) throw new HttpError(400, 'Sube el video en MP4, MOV o WebM');
    await assertUploadAllowed(accountId, buffer.length);
    await products.syncProduct(await products.getProduct(accountId, id));
    return motor.uploadReferenceVideo(accountId, id, { buffer, filename: `referencia${type.ext}`, mime: type.mime });
  });

  api.delete('/api/creative/products/:id/photos/:photoId', { preHandler: admin }, async (req: any) => {
    const p = parse(z.object({ id: z.string().uuid(), photoId: z.string().uuid() }), req.params);
    return products.removePhoto(await accountOf(req), p.id, p.photoId);
  });

  api.get('/api/creative/products/:id/photos/:photoId/file', async (req: any, reply) => {
    const p = parse(z.object({ id: z.string().uuid(), photoId: z.string().uuid() }), req.params);
    const ph = products.photoFile(await products.getProduct(await accountOf(req), p.id), p.photoId);
    return serve(req, reply, ph.file_path, ph.mime, ph.mime === 'image/heic' ? 'foto.heic' : undefined);
  });

  /* ------------------------------ Recorte ------------------------------ */

  api.get('/api/creative/products/:id/cutout', async (req: any) => {
    const { accountId, id } = await ownedProduct(req);
    return products.cutout(accountId, id);
  });

  api.get('/api/creative/products/:id/cutout/file', async (req: any, reply) => {
    const { accountId, id } = await ownedProduct(req);
    const f = await products.cutoutFile(accountId, id);
    const mime = /^image\/(png|jpeg|webp)$/.test(f.mime) ? f.mime : 'application/octet-stream';
    return reply.header('content-type', mime).header('x-content-type-options', 'nosniff').header('cache-control', 'private, no-cache').header('content-security-policy', "default-src 'none'; sandbox").send(f.buffer);
  });

  api.post('/api/creative/products/:id/cutout', { preHandler: admin }, async (req: any) => {
    const { accountId, id } = await ownedProduct(req);
    const b = parse(z.object({ approve: z.boolean(), photo_id: z.string().uuid().optional() }), req.body);
    return products.reviewCutout(accountId, id, b);
  });

  /* ------------------------------ Pedir un diseño ------------------------------ */

  /** Vista previa gratis de un diseño (textos, precio, logo y colores reales; fondo de muestra). */
  api.post('/api/creative/products/:id/design-preview', { preHandler: admin }, async (req: any) => {
    const { accountId, id } = await ownedProduct(req);
    const body = parse(DesignPreviewBody, req.body);
    if (await limited(`creative-previews:${accountId}`, CREATIVE_LIMITS.previewsPerHour, HOUR)) throw new HttpError(429, 'Pediste muchas vistas previas en la última hora; espera un rato.');
    return previewDesign(accountId, id, body);
  });

  /* ------------------------------ Estudio de imagen ------------------------------ */

  /** Imagen de referencia para clonar su estilo (trabajo `clonar`); se pasa al motor y no se guarda como foto. */
  api.post('/api/creative/products/:id/style-references', { preHandler: admin }, async (req: any) => {
    const { accountId, id } = await ownedProduct(req);
    const buffer = await readFile(req, STYLE_REFERENCE_MAX_BYTES);
    return uploadStyleReference(accountId, id, buffer);
  });

  /** Ideas que propuso el trabajo `ideas`; el negocio las guarda o descarta. */
  api.get('/api/creative/ideas', async (req: any) => {
    const q = parse(z.object({ product_id: z.string().uuid().optional(), status: z.enum(IDEA_STATUSES).optional() }), { product_id: req.query.product_id, status: req.query.status });
    return (await listIdeas(await accountOf(req), q)).map(publicIdea);
  });

  api.patch('/api/creative/ideas/:id', { preHandler: admin }, async (req: any) => {
    const accountId = await accountOf(req);
    const { id } = parse(Id, req.params);
    const b = parse(z.object({ status: z.enum(IDEA_STATUSES) }).strict(), req.body);
    return publicIdea(await setIdeaStatus(accountId, id, b.status));
  });

  sectionRoutes(api, 'creative');
  sectionRoutes(api, 'advertising');
}
