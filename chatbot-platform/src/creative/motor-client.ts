/**
 * Cliente del motor creativo (contrato en docs/motor-creativo.md). Solo Riverrun le habla, por la red interna, con
 * `Authorization: Bearer MOTOR_TOKEN`. Cada respuesta del motor se valida con Zod (no se confía en datos externos) y
 * sus errores se convierten en `MotorError` (un `HttpError` con el código del contrato y un texto en español).
 * El token nunca se escribe en el registro ni en un error.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { z } from 'zod';
import { HttpError } from '../access.js';
import { config } from '../config.js';

export const CREATIVE_KINDS = ['marca', 'recorte', 'imagenes', 'disenos', 'anuncios', 'video_anuncio', 'comercial',
  'ideas', 'variaciones', 'clonar', 'traducir', 'editar',
  'video_ideas', 'video_guion', 'video_presentador', 'video_clonar', 'video_variaciones', 'video_traducir',
  'video_corregir', 'video_alargar', 'video_cambiar_producto', 'video_mover', 'conceptos',
  'fotos_estudio', 'marketplace', 'anuncios_graficos', 'personaje', 'video_estilo'] as const;
export type CreativeKind = (typeof CREATIVE_KINDS)[number];
export const MOTOR_CODES = ['auth', 'invalid', 'not_found', 'busy', 'blocked_cutout', 'budget_exceeded', 'higgsfield_auth', 'higgsfield_balance', 'motor_error'] as const;
export type MotorCode = (typeof MOTOR_CODES)[number] | 'motor_unreachable' | 'motor_not_configured' | 'motor_bad_response';

export const NOT_CONFIGURED = 'El módulo de contenido no está configurado en este servidor. Pide al administrador de la plataforma que lo active.';
const UNAVAILABLE = 'El servicio de contenido no está disponible por ahora. Intenta de nuevo en unos minutos.';

/** Lo que el negocio ve por cada código. Los de la plataforma (llaves, saldo, token) no revelan el detalle. */
const STATUS: Record<MotorCode, number> = {
  auth: 503, invalid: 400, not_found: 404, busy: 409, blocked_cutout: 409, budget_exceeded: 402,
  higgsfield_auth: 503, higgsfield_balance: 503, motor_error: 502, motor_unreachable: 503, motor_not_configured: 503, motor_bad_response: 502,
};
const FIXED: Partial<Record<MotorCode, string>> = {
  auth: UNAVAILABLE,
  higgsfield_auth: UNAVAILABLE,
  higgsfield_balance: 'La generación de contenido está detenida por un problema de la plataforma. Ya avisamos al equipo; intenta más tarde.',
  motor_error: 'El servicio de contenido tuvo una falla. Intenta de nuevo; si sigue, escríbenos.',
  motor_unreachable: UNAVAILABLE,
  motor_not_configured: NOT_CONFIGURED,
  motor_bad_response: 'El servicio de contenido respondió algo inesperado. Intenta de nuevo; si sigue, escríbenos.',
};
const DEFAULT_TEXT: Partial<Record<MotorCode, string>> = {
  invalid: 'Datos inválidos para el servicio de contenido.',
  not_found: 'No se encontró en el servicio de contenido.',
  busy: 'Ya hay un trabajo en curso para este producto. Espera a que termine.',
  blocked_cutout: 'Primero revisa y aprueba el recorte del producto.',
  budget_exceeded: 'El trabajo costaría más de lo apartado. Vuelve a pedir el estimado.',
};

export class MotorError extends HttpError {
  /** `transient`: no se sabe si el motor recibió la petición (caída de red, tiempo agotado, 5xx sin código). */
  constructor(public code: MotorCode, message?: string, public transient = false) {
    super(STATUS[code], FIXED[code] ?? (message?.trim() || DEFAULT_TEXT[code] || UNAVAILABLE), undefined, { code });
  }
}

export const motorConfigured = (): boolean => !!config.motor.token;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uuid(v: string, what: string): string {
  if (!UUID.test(v)) throw new MotorError('invalid', `${what} inválido`);
  return v.toLowerCase();
}

/** Una ruta relativa del motor (refs/… u output/…): sin `..`, sin raíz, sin barras invertidas; cada parte codificada. */
export function safeMotorPath(p: string): string {
  const parts = String(p ?? '').split('/');
  if (!p || p.length > 500 || p.includes('\\') || p.includes('\0') || p.startsWith('/') || parts.some((s) => !s || s === '.' || s === '..')) {
    throw new MotorError('motor_bad_response');
  }
  return parts.map(encodeURIComponent).join('/');
}

const ErrorBody = z.object({ error: z.object({ code: z.string(), message: z.string().max(1000).optional() }) });

async function call(method: string, path: string, o: { json?: unknown; form?: FormData; timeoutMs?: number } = {}): Promise<Response> {
  if (!motorConfigured()) throw new MotorError('motor_not_configured');
  const headers: Record<string, string> = { authorization: `Bearer ${config.motor.token}`, accept: 'application/json' };
  let body: string | FormData | undefined;
  if (o.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(o.json);
  } else if (o.form) body = o.form;
  let res: Response;
  try {
    res = await fetch(`${config.motor.url}${path}`, { method, headers, body, signal: AbortSignal.timeout(o.timeoutMs ?? config.motor.timeoutMs), redirect: 'error' });
  } catch {
    throw new MotorError('motor_unreachable', undefined, true);
  }
  if (res.ok) return res;
  let parsed: z.infer<typeof ErrorBody> | null = null;
  try {
    const r = ErrorBody.safeParse(await res.json());
    parsed = r.success ? r.data : null;
  } catch {
    parsed = null;
  }
  const code = parsed && (MOTOR_CODES as readonly string[]).includes(parsed.error.code) ? (parsed.error.code as MotorCode) : null;
  if (code) throw new MotorError(code, parsed?.error.message);
  // Sin código del contrato: un 5xx (proxy, reinicio) es transitorio; un 4xx es una petición que el motor no entendió.
  throw res.status >= 500 ? new MotorError('motor_unreachable', undefined, true) : new MotorError('motor_bad_response');
}

async function json<T>(res: Response, schema: z.ZodType<T>): Promise<T> {
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new MotorError('motor_bad_response');
  }
  const r = schema.safeParse(data);
  if (!r.success) throw new MotorError('motor_bad_response');
  return r.data;
}

const Ok = z.object({ ok: z.literal(true) }).passthrough();
const Usd = z.number().finite().min(0).max(100000);

export const Health = z.object({ ok: z.boolean(), version: z.string().optional(), higgsfield: z.boolean().optional(), claude: z.boolean().optional(), ffmpeg: z.boolean().optional(), rembg: z.boolean().optional(), workers: z.number().optional(), queued: z.number().optional(), running: z.number().optional() }).passthrough();
export const Cutout = z.object({ status: z.enum(['pending', 'review', 'approved', 'rejected', 'error']), hero_ref: z.string().nullable().optional(), file: z.string().nullable().optional(), error: z.string().nullable().optional() });
export const Estimate = z.object({
  usd: Usd, worst_usd: Usd, free: z.boolean().default(false),
  items: z.array(z.object({ what: z.string().max(300), usd: Usd })).max(500).default([]),
  blocked: z.object({ code: z.string(), message: z.string().max(1000) }).nullable().optional(),
});
/** Vista previa de un diseño: JPEG en base64 (uno, o uno por lámina del carrusel) y lo que falta corregir. */
export const DesignPreview = z.object({
  images: z.array(z.string().max(2_000_000).regex(/^[A-Za-z0-9+/]+={0,2}$/)).min(1).max(8),
  problem: z.string().max(2000).default(''),
  sample_background: z.boolean().default(true),
});
export const Output = z.object({
  id: z.string().min(1).max(300), kind: z.enum(['image', 'video', 'zip', 'csv', 'json']),
  platform: z.string().max(40).nullable().optional(), format: z.string().max(80).nullable().optional(),
  path: z.string().min(1).max(500), bytes: z.number().int().min(0), sha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  width: z.number().nullable().optional(), height: z.number().nullable().optional(), duration: z.number().nullable().optional(),
  copy: z.record(z.string(), z.unknown()).nullable().optional(),
});
export const JobStatus = z.object({
  job_id: z.string().min(1).max(200),
  status: z.enum(['queued', 'running', 'done', 'error', 'canceled']),
  progress: z.number().min(0).max(1).default(0),
  log: z.array(z.string()).max(500).default([]),
  estimate_usd: Usd.nullable().optional(),
  spent_usd: Usd.nullable().optional(),
  outputs: z.array(Output).max(2000).default([]),
  error: z.object({ code: z.string(), message: z.string().max(1000) }).nullable().optional(),
});
export type MotorEstimate = z.infer<typeof Estimate>;
export type MotorJob = z.infer<typeof JobStatus>;
export type MotorDesignPreview = z.infer<typeof DesignPreview>;
export type MotorOutput = z.infer<typeof Output>;
export type MotorCutout = z.infer<typeof Cutout>;

export interface MotorFile { buffer: Buffer; filename: string; mime: string }
const form = (f: MotorFile) => {
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array(f.buffer)], { type: f.mime }), f.filename);
  return fd;
};

const acct = (a: string) => `/cuentas/${uuid(a, 'Cuenta')}`;
const prod = (a: string, p: string) => `${acct(a)}/productos/${uuid(p, 'Producto')}`;

export const health = async () => json(await call('GET', '/salud'), Health);
export const putBrand = async (accountId: string, profile: Record<string, unknown>) => json(await call('PUT', `${acct(accountId)}/marca`, { json: profile }), Ok);
export const uploadBrandLogo = async (accountId: string, f: MotorFile) => json(await call('POST', `${acct(accountId)}/marca/logo`, { form: form(f) }), z.object({ name: z.string().max(200).optional() }).passthrough());

export interface MotorProduct { title: string; description: string; price: string; price_before: string; subject_type: string; copy: Record<string, string>; specs: unknown[]; variants: number; brief: string }
export const putProduct = async (accountId: string, productId: string, p: MotorProduct) => json(await call('PUT', prod(accountId, productId), { json: p }), z.object({ ok: z.literal(true), refs: z.number().int().min(0).optional() }).passthrough());
export const uploadPhoto = async (accountId: string, productId: string, f: MotorFile) => json(await call('POST', `${prod(accountId, productId)}/fotos`, { form: form(f), timeoutMs: config.motor.downloadTimeoutMs }), z.object({ name: z.string().min(1).max(200).regex(/^[^/\\]+$/), refs: z.number().int().min(0) }));
/** Imagen de referencia para el trabajo `clonar` (un estilo que le gusta al negocio; no es foto del producto). */
export const uploadStyleReference = async (accountId: string, productId: string, f: MotorFile) => json(await call('POST', `${prod(accountId, productId)}/referencias`, { form: form(f), timeoutMs: config.motor.downloadTimeoutMs }), z.object({ name: z.string().regex(/^[0-9a-f]{8}\.(jpg|png|webp)$/) }));
export const deletePhoto = async (accountId: string, productId: string, name: string) => {
  if (!/^[^/\\]{1,200}$/.test(name) || name === '..' || name === '.') throw new MotorError('invalid', 'Foto inválida');
  await call('DELETE', `${prod(accountId, productId)}/fotos/${encodeURIComponent(name)}`);
};
/** Video que sube el negocio para que el estudio copie su estructura (`video_clonar`, `video_ideas`). */
export const uploadReferenceVideo = async (accountId: string, productId: string, f: MotorFile) =>
  json(await call('POST', `${prod(accountId, productId)}/videos-referencia`, { form: form(f), timeoutMs: config.motor.downloadTimeoutMs }),
    z.object({ name: z.string().regex(/^[0-9a-f]{16}\.(mp4|mov|webm)$/), seconds: z.number().min(0) }));
export const previewDesign = async (accountId: string, productId: string, body: { plantilla: string; textos: Record<string, unknown>; con_precio: boolean }) =>
  json(await call('POST', `${prod(accountId, productId)}/disenos/vista`, { json: body, timeoutMs: config.motor.downloadTimeoutMs }), DesignPreview);
export const deleteProduct = async (accountId: string, productId: string) => { await call('DELETE', prod(accountId, productId)); };
export const getCutout = async (accountId: string, productId: string) => json(await call('GET', `${prod(accountId, productId)}/recorte`), Cutout);
export const approveCutout = async (accountId: string, productId: string, body: { aprobar: boolean; foto?: string }) => json(await call('POST', `${prod(accountId, productId)}/recorte/aprobar`, { json: body }), Cutout.partial().passthrough());

export interface MotorJobRequest { account_id: string; product_id: string | null; kind: CreativeKind; options: Record<string, unknown> }
export const estimate = async (r: MotorJobRequest) => json(await call('POST', '/estimar', { json: r }), Estimate);
export const createJob = async (r: MotorJobRequest & { budget_usd: number; idempotency_key: string }) => json(await call('POST', '/trabajos', { json: r }), z.object({ job_id: z.string().min(1).max(200) }));
export const getJob = async (jobId: string) => json(await call('GET', `/trabajos/${encodeURIComponent(jobId)}`), JobStatus);
export const cancelJob = async (jobId: string) => { await call('POST', `/trabajos/${encodeURIComponent(jobId)}/cancelar`); };

/** Segmento de producto en /archivos: el UUID del producto, o `marca` para lo que produce un trabajo de marca. */
const filesBase = (accountId: string, productId: string | null) => `/archivos/${uuid(accountId, 'Cuenta')}/${productId ? uuid(productId, 'Producto') : 'marca'}`;

/** Un archivo del motor completo en memoria (vistas previas chicas, como el recorte). */
export async function fetchFile(accountId: string, productId: string | null, relPath: string, maxBytes: number): Promise<{ buffer: Buffer; mime: string }> {
  const res = await call('GET', `${filesBase(accountId, productId)}/${safeMotorPath(relPath)}`, { timeoutMs: config.motor.downloadTimeoutMs });
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > maxBytes) throw new MotorError('motor_bad_response');
  return { buffer, mime: res.headers.get('content-type') ?? 'application/octet-stream' };
}

/**
 * Descarga un archivo del motor directo a `dest` calculando su SHA-256. Corta si pasa de `maxBytes`. Si la huella o el
 * tamaño no coinciden con lo que el motor declaró, borra el archivo y lanza `motor_bad_response`.
 */
export async function downloadTo(accountId: string, productId: string | null, relPath: string, dest: string, expect: { sha256: string; bytes: number; maxBytes: number }): Promise<{ sha256: string; bytes: number }> {
  if (expect.bytes > expect.maxBytes) throw new MotorError('motor_bad_response');
  const res = await call('GET', `${filesBase(accountId, productId)}/${safeMotorPath(relPath)}`, { timeoutMs: config.motor.downloadTimeoutMs });
  if (!res.body) throw new MotorError('motor_bad_response');
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const out = fs.createWriteStream(dest, { flags: 'wx' });
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      bytes += chunk.length;
      if (bytes > expect.maxBytes) throw new MotorError('motor_bad_response');
      hash.update(chunk);
      if (!out.write(chunk)) await new Promise<void>((r) => out.once('drain', () => r()));
    }
    await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())));
  } catch (e) {
    out.destroy();
    await fsp.rm(dest, { force: true });
    if (e instanceof MotorError) throw e;
    throw new MotorError('motor_unreachable', undefined, true);
  }
  const sha256 = hash.digest('hex');
  if (sha256 !== expect.sha256.toLowerCase() || bytes !== expect.bytes) {
    await fsp.rm(dest, { force: true });
    throw new MotorError('motor_bad_response');
  }
  return { sha256, bytes };
}
