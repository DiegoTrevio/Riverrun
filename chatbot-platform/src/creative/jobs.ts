/**
 * Trabajos del motor creativo: estimar → el negocio confirma el costo → se aparta el peor caso del presupuesto →
 * se crea el trabajo en el motor (con llave de idempotencia = id del trabajo en Riverrun) → un sondeo durable
 * (tarea `creative_poll` en la tabla `jobs`, sobrevive a reinicios) consulta el estado → al terminar se copian las
 * piezas con su huella verificada y se liquida con `spent_usd` (lo demás vuelve al presupuesto).
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import { HttpError, notFound } from '../access.js';
import { assertAiAllowed } from '../ai/gate.js';
import { attachmentAbsolutePath } from '../attachments.js';
import { scheduleJob } from '../automation/store.js';
import { config } from '../config.js';
import { query, queryOne, withTransaction } from '../db.js';
import { logEvent } from '../logs.js';
import { contentFinished } from '../mcp/events.js';
import { teamContentFinished } from '../team/content.js';
import { applyImportedBrand, importStoreProducts, pushBrand } from './brand.js';
import { assertAddonEnabled, noticeBlocked, rejectCreative, reserveCreative, settleCreative } from './budget.js';
import { ASSET_MAX_BYTES, assetExt, assetPath, prepareDest } from './files.js';
import * as motor from './motor-client.js';
import { MotorError, type CreativeKind, type MotorJob, type MotorOutput } from './motor-client.js';
import { REAL_ONLY_QUALITIES, VISUAL_STYLES } from './looks.js';
export { REAL_ONLY_QUALITIES, VISUAL_STYLES } from './looks.js';
import { cutout, BRIEF_MAX, getProduct, syncProduct } from './service.js';
import { applyIdeaOutputs, ideaBrief } from './studio.js';
import fs from 'node:fs/promises';

const EPS = 0.000001;
/** Fallas seguidas sin poder hablar con el motor antes de dejar el trabajo en error (con espera creciente, ~2 h). */
export const MAX_POLL_FAILURES = 25;
/** Fallas seguidas al copiar las piezas de un trabajo terminado. */
export const MAX_DOWNLOAD_FAILURES = 3;
// Tiempo de copia por pasada: con una descarga en curso (hasta MOTOR_DOWNLOAD_TIMEOUT_MS) no debe pasar JOB_TIMEOUT_MS.
const POLL_BUDGET_MS = 30_000;

/** Ids de plantilla, imagen o toma: los mismos que acepta el motor (ID_RE en vidios/service_models.py). */
const Slug = z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,59}$/, 'Nombre inválido');
/**
 * Primera barrera contra pedir al motor páginas de la red interna (servicios de Docker, metadatos de la nube): IPs
 * privadas o reservadas, nombres sin punto o con punto final (`motor.`), dominios internos y servicios que traducen un
 * nombre a una IP privada (nip.io, sslip.io…). Solo puertos web. No sustituye revisar la IP resuelta en el motor.
 */
const PRIVATE_HOST = /^(localhost|127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|198\.1[89]\.|192\.0\.[02]\.|22[4-9]\.|2[3-5]\d\.|\[|[^.]+$)/i;
const INTERNAL_SUFFIX = /(\.|^)(local|localhost|internal|intranet|lan|home|corp|arpa|test|invalid|nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me)$/i;
export function isPublicSiteUrl(s: string): boolean {
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password && ['', '80', '443'].includes(u.port)
      && !host.endsWith('.') && !PRIVATE_HOST.test(host) && !INTERNAL_SUFFIX.test(host);
  } catch {
    return false;
  }
}
const PublicUrl = z.string().trim().max(500).refine(isPublicSiteUrl, 'Escribe la dirección pública de tu sitio (https://…)');
const Objective = z.enum(['whatsapp', 'formulario', 'visita', 'sitio']);
/** Lo que pide el negocio para este trabajo; vacío = el pedido del producto (BRIEF_MAX en vidios/service_models.py). */
const Brief = z.string().trim().max(BRIEF_MAX).optional();

/** Palabras del negocio que salen tal cual en la pieza: la promoción de un anuncio y la frase inicial de un video. */
const ShortText = z.string().trim().max(60).optional();

const StudioFormat = z.enum(['1:1', '4:5', '9:16', '16:9']).default('4:5');
/** Nombre que el motor dio a una imagen de referencia subida (`POST /api/creative/products/:id/style-references`). */
const StyleRef = z.string().regex(/^[0-9a-f]{8}\.(jpg|png|webp)$/, 'Sube primero la imagen de referencia');
/** Idiomas a los que se traducen los diseños (studio.languages en config/settings.yaml del motor). */
export const STUDIO_LANGUAGES = ['es', 'en', 'pt', 'fr'] as const;

/**
 * Publicidad es un apartado propio (rutas `/api/advertising/...`): sus trabajos no se piden ni se listan en Contenido.
 * Usa el mismo complemento y el mismo tope de gasto que Contenido.
 */
export const AD_KINDS = ['anuncios', 'video_anuncio', 'conceptos', 'anuncios_graficos'] as const satisfies readonly CreativeKind[];
export type Section = 'creative' | 'advertising';
export const isAdKind = (kind: string) => (AD_KINDS as readonly string[]).includes(kind);
export const sectionOf = (kind: string): Section => (isAdKind(kind) ? 'advertising' : 'creative');

// Estudio de video (vidios/video_studio.py): guiones, video desde guion o foto, presentador, clonar, variaciones, traducir.
const VideoFormat = z.enum(['vertical', 'cuadrado', 'horizontal', 'retrato']);
const VideoLanguage = z.enum(['es', 'en', 'pt', 'fr']);
const VideoResolution = z.enum(['480p', '720p', '1080p']);
const VideoSeconds = z.number().int().min(4).max(30);
const VideoCount = z.number().int().min(1).max(4);
const Presenter = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'Presentador inválido');
const StudioVideoId = z.string().regex(/^v-[0-9a-f]{8}-[1-9]$/, 'Video inválido');
const ReferenceVideo = z.string().regex(/^[0-9a-f]{16}\.(mp4|mov|webm)$/, 'Video de referencia inválido');
export const VideoScript = z.object({
  titulo: z.string().trim().max(80).default(''),
  angulo: z.string().trim().max(160).default(''),
  escenas: z.array(z.object({ visual: z.string().trim().max(300).default(''), voz: z.string().trim().max(220).default('') }).strict()).min(1).max(6),
  cierre: z.string().trim().max(160).default(''),
}).strict().refine((s) => s.escenas.some((e) => e.visual || e.voz), { message: 'El guion necesita al menos una escena con texto', path: ['escenas'] });
/** Controles de Cinema Studio 4.0 (valores en motor-creativo/config/settings.yaml → models.cinema-studio-4.controls). */
const CineControl = z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,59}$/, 'Control de cine inválido').optional();
export const CineOptions = z.object({
  camara: CineControl, lente: CineControl, camara_tipo: CineControl, apertura: CineControl, luz: CineControl,
  ritmo: CineControl, epoca: CineControl, genero: CineControl, paleta: CineControl,
}).strict();
/**
 * Modelos de video que el negocio puede elegir en el estudio (claves de motor-creativo/config/settings.yaml → models con
 * `studio_role`; una prueba revisa que existan). Referencias = el producto como referencia; desde foto = con `foto`.
 * El motor revisa que el modelo sirva para ese video (duración, voz, foto) antes de gastar.
 */
export const VIDEO_REF_MODELS = ['seedance-2.5-ref', 'kling-o3-ref', 'minimax-h3-ref'] as const;
export const VIDEO_PHOTO_MODELS = ['seedance-2.5-i2v', 'pixverse-6-i2v', 'minimax-h3-i2v', 'wan-3-i2v', 'kling-2.5-turbo-i2v', 'hailuo-2.3-i2v'] as const;
const VideoModel = z.enum([...VIDEO_REF_MODELS, ...VIDEO_PHOTO_MODELS]).optional();
const notWithCine = (o: { cine?: unknown; modelo_video?: string }) => !(o.cine && o.modelo_video);
const cineMessage = { message: 'El modo cine ya usa su propio modelo: quita el modelo de video o el modo cine', path: ['modelo_video'] };
/** Estilos de Genjutsu Restyle (settings.yaml → video_tools.estilo.estilos). */
export const VIDEO_STYLES = ['anime', 'caricatura', 'animacion_3d', 'juguete', 'comic', 'stop_motion', 'tejido', 'low_poly', 'pixel_art', 'neon', 'videojuego_retro', 'gouache'] as const;
const pid = { product_id: z.string().uuid() };
const VisualStyle = z.enum(VISUAL_STYLES).optional();
const Quality = z.enum(['borrador', 'economico', 'final', 'realista', 'realista_hd', 'realista_kling', 'cine']);
const fromScript = { modelo_video: VideoModel, cine: CineOptions.optional(), guion: VideoScript, formato: VideoFormat.default('vertical'), duracion: VideoSeconds.default(15), cantidad: VideoCount.default(1), resolucion: VideoResolution.optional(), idioma: VideoLanguage.default('es'), brief: Brief, estilo_visual: VisualStyle };
/** Calidades que arrancan de tu producto real pegado en la escena: aceptan la vista previa de cuadros. */
export const PREVIEW_QUALITIES = ['economico', 'realista', 'realista_hd', 'realista_kling'] as const;
/** El video sobre el que se trabaja: exactamente uno (del estudio, subido o el comercial de esa calidad). */
function fromVideo(kind: 'video_corregir' | 'video_alargar' | 'video_cambiar_producto' | 'video_mover' | 'video_estilo') {
  const instruccion = kind === 'video_corregir' ? z.string().trim().min(3).max(500) : z.string().trim().max(500).default('');
  return z.object({
    video: StudioVideoId.optional(), referencia: ReferenceVideo.optional(), comercial: Quality.optional(),
    resolucion: VideoResolution.optional(), instruccion,
    ...(kind === 'video_alargar' ? { duracion: VideoSeconds.default(5) } : {}),
    // «mover»: Genjutsu Light (económico) y un presentador o personaje que hace el movimiento (tendencias)
    ...(kind === 'video_mover' ? { economico: z.boolean().default(false), presentador: Presenter.optional() } : {}),
    ...(kind === 'video_estilo' ? { estilo: z.enum(VIDEO_STYLES) } : {}),
  }).strict().refine((o) => [o.video, o.referencia, o.comercial].filter(Boolean).length === 1, { message: 'Elige un solo video', path: ['video'] });
}
export const VIDEO_STUDIO_INPUTS = [
  z.object({ kind: z.literal('video_ideas'), ...pid, options: z.object({ cantidad: z.number().int().min(1).max(5).default(3), duracion: VideoSeconds.default(15), voz: z.enum(['narrador', 'presentador', 'sin_voz']).default('narrador'), idioma: VideoLanguage.default('es'), presentador: Presenter.optional(), referencia: ReferenceVideo.optional(), video: StudioVideoId.optional(), brief: Brief }).strict().default({ cantidad: 3, duracion: 15, voz: 'narrador', idioma: 'es' }) }),
  z.object({ kind: z.literal('video_guion'), ...pid, options: z.object({ ...fromScript, voz: z.enum(['narrador', 'sin_voz']).default('narrador'), foto: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/).optional() }).strict().refine(notWithCine, cineMessage) }),
  z.object({ kind: z.literal('video_presentador'), ...pid, options: z.object({ ...fromScript, presentador: Presenter }).strict().refine(notWithCine, cineMessage) }),
  z.object({ kind: z.literal('video_clonar'), ...pid, options: z.object({ ...fromScript, referencia: ReferenceVideo, voz: z.enum(['narrador', 'presentador', 'sin_voz']).default('narrador'), presentador: Presenter.optional() }).strict().refine(notWithCine, cineMessage) }),
  z.object({ kind: z.literal('video_variaciones'), ...pid, options: z.object({ video: StudioVideoId, guion: VideoScript, modelo_video: VideoModel, cine: CineOptions.optional(), formato: VideoFormat.optional(), duracion: VideoSeconds.optional(), cantidad: VideoCount.default(1), resolucion: VideoResolution.optional(), brief: Brief, estilo_visual: VisualStyle }).strict().refine(notWithCine, cineMessage) }),
  z.object({ kind: z.literal('video_traducir'), ...pid, options: z.object({ video: StudioVideoId, idioma: VideoLanguage, resolucion: VideoResolution.optional() }).strict() }),
  // Herramientas sobre un video ya hecho (vidios/video_tools.py): uno del estudio, uno subido o el comercial del producto.
  ...(['video_corregir', 'video_alargar', 'video_cambiar_producto', 'video_mover', 'video_estilo'] as const).map((kind) =>
    z.object({ kind: z.literal(kind), ...pid, options: fromVideo(kind) })),
] as const;

/**
 * Modelos de imagen de Higgsfield que el negocio puede elegir por trabajo (claves de motor-creativo/config/settings.yaml →
 * image_models; una prueba revisa que existan con ese uso). Foto = la IA redibuja el producto; escena = el fondo del modo
 * fiel, donde va tu producto real.
 */
export const PHOTO_MODELS = ['marketing-studio-image', 'marketing-studio-flare', 'grok-image-2', 'seedream-5-pro-edit', 'qwen-image-3-edit'] as const;
export const SCENE_MODELS = ['grok-image-2', 'marketing-studio-image', 'seedream-5-pro', 'ideogram-4', 'soul-standard', 'soul-cinema', 'soul-2', 'z-image-turbo', 'recraft-4-1'] as const;
const withModels = { modelo_foto: z.enum(PHOTO_MODELS).optional(), modelo_escena: z.enum(SCENE_MODELS).optional() };
const sceneModel = { modelo_escena: z.enum(SCENE_MODELS).optional() };
/** Tipos y voces del personaje de marca (settings.yaml → ai_influencer). */
export const CHARACTER_TYPES = ['persona', 'gato', 'perro', 'ave', 'capibara'] as const;
export const CHARACTER_VOICES = ['femenina', 'masculina', 'juvenil', 'madura', 'caricatura'] as const;
const marketingOptions = {
  cantidad: z.number().int().min(1).max(4).default(2),
  formato: z.enum(['auto', '1:1', '3:4', '4:3', '2:3', '3:2', '9:16', '16:9', '21:9']).default('1:1'),
  estilo: z.string().regex(/^[a-z0-9][a-z0-9_]{0,39}$/, 'Estilo inválido').optional(),
  resolucion: z.enum(['1k', '2k', '4k']).optional(),
  brief: Brief,
};

const DesignText = (max: number) => z.string().trim().max(max).optional();
/**
 * Textos de un diseño escritos por una persona (vidios/service_models.py → DesignTexts, con los mismos topes). Salen tal
 * cual. El precio no va aquí: es siempre el del producto.
 */
export const DesignTexts = z.object({
  titulo: DesignText(90), subtitulo: DesignText(200), boton: DesignText(40), etiqueta: DesignText(30), descuento: DesignText(12),
  vigencia: DesignText(40), modelo: DesignText(40), pie: DesignText(90), legal: DesignText(180),
  credito_etiqueta: DesignText(20), credito_valor: DesignText(12), credito_plazo: DesignText(20),
  datos: z.array(z.object({ label: z.string().trim().max(40).default(''), value: z.string().trim().min(1).max(60) }).strict()).max(8).optional(),
  beneficios: z.array(z.object({ titulo: DesignText(60), texto: DesignText(120) }).strict()).max(2).optional(),
}).strict();
export const DesignPreviewBody = z.object({ plantilla: Slug, textos: DesignTexts, con_precio: z.boolean().default(true) }).strict();

/** Opciones por tipo de trabajo (las del contrato). */
export const JobInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('marca'), options: z.object({ url: PublicUrl }).strict() }),
  z.object({ kind: z.literal('recorte'), product_id: z.string().uuid(), options: z.object({ forzar: z.boolean().default(false) }).strict().default({ forzar: false }) }),
  z.object({ kind: z.literal('imagenes'), product_id: z.string().uuid(), options: z.object({ solo: z.array(Slug).min(1).max(20).optional(), brief: Brief, estilo_visual: VisualStyle, ...withModels }).strict().default({}) }),
  z.object({ kind: z.literal('disenos'), product_id: z.string().uuid(), options: z.object({ plantillas: z.array(Slug).min(1).max(20).optional(), sin_generar: z.boolean().default(false), textos: DesignTexts.optional(), con_precio: z.boolean().optional(), brief: Brief, estilo_visual: VisualStyle }).strict().default({ sin_generar: false }) }),
  z.object({ kind: z.literal('anuncios'), product_id: z.string().uuid(), options: z.object({ plataformas: z.array(z.enum(['meta', 'tiktok', 'google'])).min(1).max(3), objetivo: Objective, variantes: z.number().int().min(1).max(5).default(1), sin_generar: z.boolean().default(false), promocion: ShortText, textos_nuevos: z.boolean().optional(), brief: Brief, estilo_visual: VisualStyle }).strict() }),
  z.object({ kind: z.literal('video_anuncio'), product_id: z.string().uuid(), options: z.object({ objetivo: Objective.optional(), duracion: z.number().int().min(6).max(60).default(15), gancho: ShortText }).strict().default({ duracion: 15 }) }),
  z.object({ kind: z.literal('comercial'), product_id: z.string().uuid(), options: z.object({ calidad: Quality, tomas: z.array(z.string().regex(/^\d{2}$/)).min(1).max(10).optional(), cine: CineOptions.optional(), vista_previa: z.boolean().optional(), brief: Brief, estilo_visual: VisualStyle }).strict()
    .refine((o) => !o.cine || o.calidad === 'cine', { message: 'Los controles de cine son solo para la calidad cine', path: ['cine'] })
    .refine((o) => !o.vista_previa || (PREVIEW_QUALITIES as readonly string[]).includes(o.calidad), { message: 'La vista previa de cuadros es para las calidades realista y económica', path: ['vista_previa'] })
    .refine((o) => !o.estilo_visual || o.estilo_visual === 'realista' || !(REAL_ONLY_QUALITIES as readonly string[]).includes(o.calidad), { message: 'Las calidades realistas pegan la foto real de tu producto: con un estilo animado o dibujado usa borrador, económico, final o cine', path: ['calidad'] })
    .refine((o) => !o.vista_previa || !o.estilo_visual || o.estilo_visual === 'realista', { message: 'La vista previa de cuadros es solo para el estilo realista', path: ['vista_previa'] }) }),
  // Publicidad: conceptos de anuncio dibujados por Higgsfield Ads Studio (vidios/ads_studio.py).
  z.object({ kind: z.literal('conceptos'), product_id: z.string().uuid(), options: z.object({ cantidad: z.number().int().min(1).max(8).default(4), formato: z.enum(['1:1', '4:5', '9:16', '16:9']).default('1:1'), con_texto: z.boolean().default(false), idioma: VideoLanguage.default('es'), brief: Brief, estilo_visual: VisualStyle }).strict().default({ cantidad: 4, formato: '1:1', con_texto: false, idioma: 'es' }) }),
  // Estudios de Marketing Studio (vidios/marketing_studio.py): fotos de estudio y fichas (Contenido), anuncios gráficos
  // (Publicidad). Los estilos son los de motor-creativo/config/settings.yaml → marketing_studio (el motor los revisa).
  ...(['fotos_estudio', 'marketplace', 'anuncios_graficos'] as const).map((kind) => z.object({ kind: z.literal(kind), ...pid, options: z.object({
    ...marketingOptions, ...(kind === 'anuncios_graficos' ? { con_texto: z.boolean().default(true) } : {}),
  }).strict().default(kind === 'anuncios_graficos' ? { cantidad: 2, formato: '1:1', con_texto: true } : { cantidad: 2, formato: '1:1' }) })),
  // Personaje de marca con AI Influencer (vidios/ai_influencer.py); queda como presentador propio de la cuenta.
  z.object({ kind: z.literal('personaje'), ...pid, options: z.object({ nombre: z.string().trim().min(1).max(40), descripcion: z.string().trim().min(3).max(600), tipo: z.enum(CHARACTER_TYPES).default('persona'), voz: z.enum(CHARACTER_VOICES).default('femenina'), con_producto: z.boolean().default(false) }).strict() }),
  // Estudio de imagen (vidios/studio.py). `idea_id`: una idea guardada; Riverrun pone su pedido como `brief` antes de mandarlo.
  z.object({ kind: z.literal('ideas'), product_id: z.string().uuid(), options: z.object({ cantidad: z.number().int().min(1).max(8).default(6), tema: z.string().trim().max(300).optional(), brief: Brief }).strict().default({ cantidad: 6 }) }),
  z.object({ kind: z.literal('variaciones'), product_id: z.string().uuid(), options: z.object({ cantidad: z.number().int().min(1).max(4).default(4), formato: StudioFormat, nuevas: z.boolean().default(false), brief: Brief, estilo_visual: VisualStyle, idea_id: z.string().uuid().optional(), ...sceneModel }).strict().default({ cantidad: 4, formato: '4:5', nuevas: false }) }),
  z.object({ kind: z.literal('clonar'), product_id: z.string().uuid(), options: z.object({ referencia: StyleRef, cantidad: z.number().int().min(1).max(4).default(4), formato: StudioFormat, nuevas: z.boolean().default(false), brief: Brief, estilo_visual: VisualStyle, ...sceneModel }).strict() }),
  z.object({ kind: z.literal('traducir'), product_id: z.string().uuid(), options: z.object({ idioma: z.enum(STUDIO_LANGUAGES), plantillas: z.array(Slug).min(1).max(20).optional() }).strict() }),
  z.object({ kind: z.literal('editar'), product_id: z.string().uuid(), options: z.object({ pieza: Slug, instruccion: z.string().trim().min(3).max(300) }).strict() }),
  ...VIDEO_STUDIO_INPUTS,
]);
export type JobInputT = z.infer<typeof JobInput>;
export const CreateJob = z.object({
  /** El peor caso que el negocio vio y aceptó; si el estimado nuevo lo pasa, se pide confirmar otra vez. */
  confirm_usd: z.number().finite().min(0).max(10000),
  idempotency_key: z.string().trim().min(8).max(100).regex(/^[A-Za-z0-9_.:-]+$/, 'Llave inválida'),
});

export interface JobRow {
  id: string; account_id: string; product_id: string | null; kind: CreativeKind; status: 'queued' | 'running' | 'done' | 'error' | 'canceled';
  options: Record<string, unknown>; estimate_usd: string; worst_usd: string; reserved_usd: string; spent_usd: string | null; charged_usd: string | null;
  ai_spend_id: string | null; motor_job_id: string | null; idempotency_key: string; progress: number; log: string[]; error: { code: string; message: string } | null;
  poll_failures: number; created_by: string | null; created_at: Date; started_at: Date | null; finished_at: Date | null; settled_at: Date | null;
}

const num = (v: string | number | null) => (v === null ? null : Number(v));
export const publicJob = (j: JobRow) => ({
  id: j.id, product_id: j.product_id, kind: j.kind, status: j.status, options: j.options, progress: j.progress, log: j.log.slice(-20),
  estimate_usd: num(j.estimate_usd), worst_usd: num(j.worst_usd), reserved_usd: num(j.reserved_usd), spent_usd: num(j.spent_usd), charged_usd: num(j.charged_usd),
  error: j.error, created_at: j.created_at, started_at: j.started_at, finished_at: j.finished_at, settled: !!j.settled_at,
});

const request = (accountId: string, input: JobInputT): motor.MotorJobRequest => ({ account_id: accountId, product_id: 'product_id' in input ? input.product_id : null, kind: input.kind, options: input.options });

/**
 * Variaciones con `idea_id`: la idea debe ser de la cuenta y del producto; su pedido se vuelve el `brief` del trabajo
 * (un `brief` escrito a mano gana). Lo que se guarda y se manda al motor ya no lleva `idea_id`.
 */
async function withIdea(accountId: string, input: JobInputT): Promise<JobInputT> {
  if (input.kind !== 'variaciones' || !input.options.idea_id) return input;
  const { idea_id, ...rest } = input.options;
  const idea = await ideaBrief(accountId, input.product_id, idea_id);
  return { ...input, options: { ...rest, brief: rest.brief || idea } };
}

export async function getJob(accountId: string, id: string): Promise<JobRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Trabajo no encontrado');
  const j = await queryOne<JobRow>(`SELECT * FROM creative_jobs WHERE id = $1 AND account_id = $2`, [id, accountId]);
  if (!j) throw notFound('Trabajo no encontrado');
  return j;
}

export async function listJobs(accountId: string, o: { product_id?: string; status?: string; section?: Section } = {}): Promise<JobRow[]> {
  const ads = o.section === undefined ? null : o.section === 'advertising';
  return query<JobRow>(
    `SELECT * FROM creative_jobs WHERE account_id = $1 AND ($2::uuid IS NULL OR product_id = $2) AND ($3::text IS NULL OR status = $3)
       AND ($4::boolean IS NULL OR (kind = ANY($5::text[])) = $4) ORDER BY created_at DESC LIMIT 200`,
    [accountId, o.product_id ?? null, o.status ?? null, ads, [...AD_KINDS]],
  );
}

/** Antes de estimar o crear: el producto es de la cuenta, y el motor tiene sus datos, fotos y la marca confirmada. */
async function prepare(accountId: string, input: JobInputT): Promise<void> {
  if ('product_id' in input) await syncProduct(await getProduct(accountId, input.product_id));
  await pushBrand(accountId);
}

export async function estimate(accountId: string, raw: JobInputT) {
  await assertAddonEnabled(accountId);
  const input = await withIdea(accountId, raw);
  await prepare(accountId, input);
  const e = await motor.estimate(request(accountId, input));
  return { usd: e.usd, worst_usd: e.free ? 0 : e.worst_usd, free: e.free, items: e.items, blocked: e.blocked ?? null };
}

/** Cómo va a quedar un diseño con esos textos, sobre un fondo de muestra: no gasta ni crea un trabajo. */
export async function previewDesign(accountId: string, productId: string, body: z.infer<typeof DesignPreviewBody>): Promise<motor.MotorDesignPreview> {
  await syncProduct(await getProduct(accountId, productId));
  await pushBrand(accountId);
  return motor.previewDesign(accountId, productId, body);
}

/**
 * Crea el trabajo. Con la misma llave de idempotencia devuelve el trabajo que ya existe (sin apartar otra vez). Si el
 * motor lo rechaza de entrada, se libera lo apartado y se responde su error; si no se sabe si lo recibió (caída de
 * red), queda en la cola y el sondeo lo vuelve a enviar con la misma llave.
 */
export async function createJob(accountId: string, userId: string | null, raw: JobInputT, c: z.infer<typeof CreateJob>): Promise<{ job: JobRow; replay: boolean }> {
  const existing = await queryOne<JobRow>(`SELECT * FROM creative_jobs WHERE account_id = $1 AND idempotency_key = $2`, [accountId, c.idempotency_key]);
  // Antes de resolver la idea: un reintento con la misma llave devuelve el trabajo aunque la idea ya se haya descartado.
  if (existing) return { job: sameRequest(existing, raw), replay: true };
  const input = await withIdea(accountId, raw);
  await assertAddonEnabled(accountId);
  await prepare(accountId, input);
  const e = await motor.estimate(request(accountId, input));
  // `blocked_cutout` (409) o `invalid` (400, p. ej. anuncios sin generar sin fondos): no se aparta nada.
  if (e.blocked) throw new HttpError(e.blocked.code === 'invalid' ? 400 : 409, e.blocked.message, undefined, { code: e.blocked.code });
  const worst = e.free ? 0 : e.worst_usd;
  if (worst > c.confirm_usd + EPS) throw new HttpError(409, 'El costo estimado cambió. Revisa el nuevo estimado y confírmalo otra vez.', undefined, { code: 'estimate_changed', usd: e.usd, worst_usd: worst });
  if (worst > 0) await assertAiAllowed(accountId);
  const id = crypto.randomUUID();
  let job: JobRow;
  try {
    job = await withTransaction(async (client) => {
      const spendId = await reserveCreative(client, accountId, worst, { creative_job_id: id, kind: input.kind, estimate_usd: e.usd, worst_usd: worst });
      return (await client.query<JobRow>(
        `INSERT INTO creative_jobs (id, account_id, product_id, kind, options, estimate_usd, worst_usd, reserved_usd, ai_spend_id, idempotency_key, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,$9,$10) RETURNING *`,
        [id, accountId, 'product_id' in input ? input.product_id : null, input.kind, JSON.stringify(input.options), e.usd, worst, spendId, c.idempotency_key, userId],
      )).rows[0];
    });
  } catch (err) {
    await noticeBlocked(accountId, err);
    const pg = err as { code?: string; constraint?: string };
    if (pg.code === '23505' && pg.constraint === 'creative_jobs_one_brand') throw new HttpError(409, 'Ya se está importando la marca. Espera a que termine.', undefined, { code: 'busy' });
    if (pg.code === '23505' && pg.constraint === 'creative_jobs_one_open') throw new HttpError(409, 'Ya hay un trabajo en curso para este producto (en Contenido o en Publicidad). Espera a que termine.', undefined, { code: 'busy' });
    if (pg.code === '23505') {
      const raced = await queryOne<JobRow>(`SELECT * FROM creative_jobs WHERE account_id = $1 AND idempotency_key = $2`, [accountId, c.idempotency_key]);
      if (raced) return { job: sameRequest(raced, input), replay: true };
    }
    throw err;
  }
  await logEvent({ level: 'info', source: 'admin', message: `Contenido: trabajo «${input.kind}» creado; se apartaron USD ${worst.toFixed(4)} del presupuesto`, accountId, details: { creative_job_id: id, reserved_usd: worst, estimate_usd: e.usd, user_id: userId } });
  const submitted = await submit(job);
  await schedulePoll(job.id, submitted.motor_job_id ? config.motor.pollSeconds : 30);
  if (submitted.status === 'error' && submitted.error) throw new HttpError(motorStatus(submitted.error.code), submitted.error.message, undefined, { code: submitted.error.code, job: publicJob(submitted) });
  return { job: submitted, replay: false };
}

function sameRequest(j: JobRow, input: JobInputT): JobRow {
  const product = 'product_id' in input ? input.product_id : null;
  if (j.kind !== input.kind || j.product_id !== product) throw new HttpError(409, 'Esa llave ya se usó para otro trabajo.', undefined, { code: 'idempotency_conflict' });
  return j;
}

const motorStatus = (code: string) => new MotorError((motor.MOTOR_CODES as readonly string[]).includes(code) ? (code as motor.MotorCode) : 'motor_error').statusCode;

/** Envía el trabajo al motor (o lo reenvía con la misma llave). Devuelve el trabajo actualizado. */
/** `later`: lo reenvía el sondeo (nadie espera la respuesta), así que un rechazo se avisa como cierre. */
async function submit(job: JobRow, later = false): Promise<JobRow> {
  try {
    const r = await motor.createJob({ ...request(job.account_id, { kind: job.kind, product_id: job.product_id, options: job.options } as JobInputT), budget_usd: Number(job.reserved_usd), idempotency_key: job.id });
    // Se guarda aunque el trabajo se haya cancelado mientras tanto: así el sondeo sabe a quién preguntar lo gastado.
    const saved = (await queryOne<JobRow>(`UPDATE creative_jobs SET motor_job_id = $2, poll_failures = 0 WHERE id = $1 RETURNING *`, [job.id, r.job_id]))!;
    if (saved.status === 'canceled') {
      // Se canceló mientras se enviaba: se pide al motor que pare; el sondeo liquida lo que haya gastado.
      await motor.cancelJob(r.job_id).catch((err: unknown) => logEvent({ level: 'warn', source: 'system', message: 'Contenido: no se pudo pedir al motor que cancele un trabajo ya cancelado', accountId: job.account_id, details: { creative_job_id: job.id, code: err instanceof MotorError ? err.code : 'error' } }));
    }
    return saved;
  } catch (e) {
    if (!(e instanceof MotorError)) throw e;
    // Caída de red o una respuesta que no se entiende (p. ej. 202 sin job_id): el motor pudo haberlo creado, así que no
    // se libera nada; el sondeo lo reenvía con la misma llave y el motor devuelve el mismo trabajo.
    if (e.transient || e.code === 'motor_bad_response') return (await queryOne<JobRow>(`UPDATE creative_jobs SET poll_failures = poll_failures + 1 WHERE id = $1 RETURNING *`, [job.id]))!;
    // El motor lo rechazó sin empezar (402 presupuesto, 409 recorte u ocupado, 400): no gastó nada.
    await rejectCreative(job.ai_spend_id);
    const error = { code: e.code, message: e.message };
    const rejected = await queryOne<JobRow>(
      `UPDATE creative_jobs SET status = 'error', error = $2, spent_usd = 0, charged_usd = 0, finished_at = now(), settled_at = now()
        WHERE id = $1 AND settled_at IS NULL AND status IN ('queued', 'running') RETURNING *`,
      [job.id, JSON.stringify(error)],
    );
    if (!rejected) return getJob(job.account_id, job.id); // se canceló mientras tanto: ese cierre ya avisó
    if (later) await announce(job, 'error', error);       // en línea, quien lo pidió ya recibe el error en la respuesta
    return rejected;
  }
}

export async function schedulePoll(jobId: string, seconds: number, accountId?: string): Promise<void> {
  const acc = accountId ?? (await queryOne<{ account_id: string }>(`SELECT account_id FROM creative_jobs WHERE id = $1`, [jobId]))?.account_id ?? null;
  await scheduleJob({ account_id: acc, type: 'creative_poll', payload: { creative_job_id: jobId }, run_at: new Date(Date.now() + seconds * 1000), dedupe_key: `creative_poll:${jobId}` });
}

/** Espera creciente cuando el motor no responde: 30 s, 1, 2, 4… hasta 10 min. */
const backoff = (failures: number) => Math.min(600, 30 * 2 ** Math.max(0, failures - 1));

/** Una pasada del sondeo de un trabajo (la tarea `creative_poll`). Nunca lanza por fallas del motor. */
export async function pollJob(jobId: string): Promise<void> {
  const job = await queryOne<JobRow>(`SELECT * FROM creative_jobs WHERE id = $1`, [jobId]);
  if (!job || job.settled_at) return;
  if (!job.motor_job_id) {
    if (job.status !== 'queued') return;
    const s = await submit(job, true);
    if (s.status === 'error') return;
    if (!s.motor_job_id) return giveUpOr(s, backoff(s.poll_failures));
    return schedulePoll(job.id, config.motor.pollSeconds, job.account_id);
  }
  let st: MotorJob;
  try {
    st = await motor.getJob(job.motor_job_id);
  } catch (e) {
    if (!(e instanceof MotorError)) throw e;
    const s = (await queryOne<JobRow>(`UPDATE creative_jobs SET poll_failures = poll_failures + 1 WHERE id = $1 RETURNING *`, [job.id]))!;
    // El motor ya no conoce el trabajo (se perdió su cola): no se sabe cuánto gastó; se trata como falla prolongada.
    if (e.code === 'not_found') return finishUnknown(s, 'El servicio de contenido perdió este trabajo. Lo apartado queda en revisión.');
    return giveUpOr(s, backoff(s.poll_failures));
  }
  await query(
    `UPDATE creative_jobs SET progress = $2, log = $3, poll_failures = CASE WHEN $4 = 'done' THEN poll_failures ELSE 0 END,
       status = CASE WHEN status = 'queued' AND $4 <> 'queued' THEN 'running' ELSE status END,
       started_at = CASE WHEN started_at IS NULL AND $4 IN ('running', 'done', 'error') THEN now() ELSE started_at END WHERE id = $1`,
    [job.id, st.progress, JSON.stringify(st.log.slice(-50)), st.status],
  );
  if (st.status === 'queued' || st.status === 'running') return schedulePoll(job.id, config.motor.pollSeconds, job.account_id);
  if (st.status === 'done') {
    const complete = await downloadOutputs(job, st.outputs);
    if (complete === 'later') return schedulePoll(job.id, 1, job.account_id);
    if (complete === 'unreachable') {
      // Red caída al copiar: no es un archivo dañado. Se reintenta con espera creciente; el motor guarda las piezas 30 días.
      const s = (await queryOne<JobRow>(`UPDATE creative_jobs SET poll_failures = poll_failures + 1 WHERE id = $1 RETURNING *`, [job.id]))!;
      if (s.poll_failures < MAX_POLL_FAILURES) return schedulePoll(job.id, backoff(s.poll_failures), job.account_id);
      return finish(job, 'error', st.spent_usd ?? 0, { code: 'download_failed', message: 'No se pudieron copiar las piezas del servicio de contenido. Vuelve a intentarlo.' });
    }
    if (complete === 'failed') {
      const s = (await queryOne<JobRow>(`UPDATE creative_jobs SET poll_failures = poll_failures + 1 WHERE id = $1 RETURNING *`, [job.id]))!;
      if (s.poll_failures < MAX_DOWNLOAD_FAILURES) return schedulePoll(job.id, backoff(s.poll_failures), job.account_id);
      return finish(job, 'error', st.spent_usd ?? 0, { code: 'download_failed', message: 'No se pudieron copiar algunas piezas del servicio de contenido (el archivo no coincidía). Vuelve a intentarlo.' });
    }
    if (job.kind === 'marca') await applyBrandOutputs(job);
    if (job.kind === 'ideas') await applyIdeaOutputs(job);
    if (job.kind === 'recorte') await refreshCutout(job);
    return finish(job, 'done', st.spent_usd ?? 0, null);
  }
  return finish(job, st.status, st.spent_usd ?? 0, st.error ?? (st.status === 'error' ? { code: 'motor_error', message: 'El trabajo no se pudo terminar.' } : null));
}

async function giveUpOr(job: JobRow, retrySeconds: number): Promise<void> {
  if (job.poll_failures < MAX_POLL_FAILURES) return schedulePoll(job.id, retrySeconds, job.account_id);
  return finishUnknown(job, 'No se pudo hablar con el servicio de contenido por mucho tiempo. Lo apartado queda en revisión.');
}

/**
 * No se sabe cuánto gastó el motor: el trabajo termina en error y la reserva queda «incierta» (sigue contando lo
 * apartado, nunca más) hasta que la plataforma la revise en Consumo de IA. No se cobra de más ni se libera a ciegas.
 */
async function finishUnknown(job: JobRow, message: string): Promise<void> {
  if (job.ai_spend_id) await query(`UPDATE ai_spend SET state = 'uncertain', finished_at = now() WHERE id = $1 AND state = 'reserved'`, [job.ai_spend_id]);
  const error = { code: 'motor_unreachable', message };
  const closed = await queryOne<{ was: string }>(
    `UPDATE creative_jobs j SET status = 'error', error = $2, finished_at = now() FROM creative_jobs o WHERE j.id = $1 AND o.id = j.id AND j.settled_at IS NULL RETURNING o.status AS was`,
    [job.id, JSON.stringify(error)],
  );
  await logEvent({ level: 'error', source: 'system', message: 'Contenido: trabajo sin respuesta del motor; reserva en revisión', accountId: job.account_id, details: { creative_job_id: job.id, reserved_usd: Number(job.reserved_usd) } });
  if (closed && closed.was !== 'error') await announce(job, 'error', error); // un solo aviso por trabajo
}

/** Avisa que el trabajo terminó (Grok Bot por webhook y, si lo pidió un agente del Equipo, a ese agente). Todo cierre
 * pasa por aquí, también los que no llegan a liquidarse (rechazo al empezar, motor sin respuesta, cancelado sin id). */
async function announce(job: JobRow, status: 'done' | 'error' | 'canceled', error: { code: string; message: string } | null): Promise<void> {
  await contentFinished(job, status, error);
  await teamContentFinished(job, status, error);
}

/** Cierra el trabajo y liquida: se cobra lo que gastó el motor (nunca más de lo apartado) y lo demás vuelve. */
async function finish(job: JobRow, status: 'done' | 'error' | 'canceled', spent: number, error: { code: string; message: string } | null): Promise<void> {
  const charged = await settleCreative(job.account_id, job.ai_spend_id, spent);
  const done = await queryOne(
    `UPDATE creative_jobs SET status = $2, spent_usd = $3, charged_usd = $4, error = $5, progress = CASE WHEN $2 = 'done' THEN 1 ELSE progress END,
       finished_at = coalesce(finished_at, now()), settled_at = now() WHERE id = $1 AND settled_at IS NULL RETURNING id`,
    [job.id, status, spent, charged, error ? JSON.stringify(error) : null],
  );
  if (!done) return;
  if (spent > Number(job.reserved_usd) + EPS) {
    await logEvent({ level: 'warn', source: 'system', message: 'Contenido: el motor informó más gasto que lo apartado; se cobró solo lo apartado', accountId: job.account_id, details: { creative_job_id: job.id, spent_usd: spent, reserved_usd: Number(job.reserved_usd) } });
  }
  await logEvent({ level: 'info', source: 'admin', message: `Contenido: trabajo «${job.kind}» ${status === 'done' ? 'terminado' : status === 'canceled' ? 'cancelado' : 'con error'}; se cobraron USD ${charged.toFixed(4)} de USD ${Number(job.reserved_usd).toFixed(4)} apartados`, accountId: job.account_id, details: { creative_job_id: job.id, spent_usd: spent, charged_usd: charged } });
  await announce(job, status, error);
}

/**
 * Copia al almacenamiento de Riverrun las piezas que falten, verificando tamaño y SHA-256. `later`: queda trabajo
 * (para no pasar el tiempo de la tarea); `failed`: alguna pieza no coincidió o no se pudo bajar.
 */
async function downloadOutputs(job: JobRow, outputs: MotorOutput[]): Promise<'ok' | 'later' | 'failed' | 'unreachable'> {
  const have = new Set((await query<{ motor_output_id: string }>(`SELECT motor_output_id FROM creative_assets WHERE job_id = $1`, [job.id])).map((r) => r.motor_output_id));
  const started = Date.now();
  let failed = false;
  let unreachable = false;
  for (const o of outputs) {
    if (have.has(o.id)) continue;
    if (Date.now() - started > POLL_BUDGET_MS) return 'later';
    const ext = assetExt(o.kind, o.path);
    if (!ext) {
      await logEvent({ level: 'warn', source: 'system', message: 'Contenido: pieza del motor con tipo no permitido; se omite', accountId: job.account_id, details: { creative_job_id: job.id, output_id: o.id, kind: o.kind } });
      continue;
    }
    const assetId = crypto.randomUUID();
    const rel = assetPath(job.account_id, job.id, assetId, ext);
    try {
      const dest = await prepareDest(rel);
      const r = await motor.downloadTo(job.account_id, job.product_id, o.path, dest, { sha256: o.sha256, bytes: o.bytes, maxBytes: ASSET_MAX_BYTES[o.kind] });
      const meta = Object.fromEntries(Object.entries({ copy: o.copy ?? undefined, width: o.width ?? undefined, height: o.height ?? undefined, duration: o.duration ?? undefined }).filter(([, v]) => v !== undefined));
      const row = await queryOne(
        `INSERT INTO creative_assets (id, account_id, job_id, product_id, kind, platform, format, motor_output_id, motor_path, file_path, sha256, bytes, meta)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT (job_id, motor_output_id) DO NOTHING RETURNING id`,
        [assetId, job.account_id, job.id, job.product_id, o.kind, o.platform ?? '', o.format ?? '', o.id, o.path, rel, r.sha256, r.bytes, JSON.stringify(meta)],
      );
      if (!row) await fs.rm(dest, { force: true });
    } catch (e) {
      if (!(e instanceof MotorError)) throw e;
      if (e.transient) unreachable = true;
      else failed = true;
      await logEvent({ level: 'warn', source: 'system', message: `Contenido: no se pudo copiar una pieza del motor (${e.code})`, accountId: job.account_id, details: { creative_job_id: job.id, output_id: o.id } });
    }
  }
  return failed ? 'failed' : unreachable ? 'unreachable' : 'ok';
}

/** Trabajo `recorte`: el producto queda «por revisar» en Riverrun; sin esto el panel nunca ofrecería aprobarlo. */
async function refreshCutout(job: JobRow): Promise<void> {
  if (!job.product_id) return;
  try {
    await cutout(job.account_id, job.product_id);
  } catch (e) {
    if (!(e instanceof MotorError)) throw e;
    // El trabajo sí terminó: el panel vuelve a preguntar el estado del recorte al abrir el producto.
    await logEvent({ level: 'warn', source: 'system', message: `Contenido: no se pudo leer el recorte al terminar (${e.code})`, accountId: job.account_id, details: { creative_job_id: job.id } });
  }
}

/** Trabajo `marca`: el perfil importado entra «por revisar» y los productos de la tienda se crean (sin fotos). */
async function applyBrandOutputs(job: JobRow): Promise<void> {
  const assets = await query<{ file_path: string; motor_path: string }>(`SELECT file_path, motor_path FROM creative_assets WHERE job_id = $1 AND kind = 'json'`, [job.id]);
  for (const a of assets) {
    try {
      const data: unknown = JSON.parse(await fs.readFile(attachmentAbsolutePath(a.file_path), 'utf8'));
      // perfil.json del motor: {profile: brand.yaml, products: productos.json}.
      const pack = data && typeof data === 'object' && !Array.isArray(data) && 'profile' in data ? (data as { profile: unknown; products?: unknown }) : null;
      if (pack) {
        await applyImportedBrand(job.account_id, pack.profile);
        await importStoreProducts(job.account_id, pack.products ?? []);
      } else if (Array.isArray(data)) await importStoreProducts(job.account_id, data);
      else await applyImportedBrand(job.account_id, data);
    } catch {
      await logEvent({ level: 'warn', source: 'system', message: 'Contenido: no se pudo leer lo que trajo la importación de marca', accountId: job.account_id, details: { creative_job_id: job.id, path: a.motor_path } });
    }
  }
}

/**
 * Cancelar: el motor detiene lo que aún no envía a Higgsfield; el sondeo liquida lo gastado cuando el motor confirma.
 * Un trabajo que nunca llegó al motor se cancela aquí y su reserva se descarta.
 */
export async function cancelJob(accountId: string, id: string): Promise<JobRow> {
  const job = await getJob(accountId, id);
  if (!['queued', 'running'].includes(job.status)) throw new HttpError(409, 'Este trabajo ya terminó.', undefined, { code: 'finished' });
  // Sin id del motor: el envío falló sin respuesta, así que no se sabe si el motor lo recibió. Se cancela aquí (ya no se
  // reenvía) y la reserva queda en revisión, como cuando el motor no responde: ni se cobra ni se libera a ciegas.
  const local = job.motor_job_id ? null : await queryOne<JobRow>(
    `UPDATE creative_jobs SET status = 'canceled', error = $2, finished_at = now() WHERE id = $1 AND motor_job_id IS NULL AND settled_at IS NULL AND status IN ('queued', 'running') RETURNING *`,
    [job.id, JSON.stringify({ code: 'canceled_unknown', message: 'Se canceló antes de saber si el servicio de contenido lo recibió. Lo apartado queda en revisión.' })],
  );
  if (local) {
    if (job.ai_spend_id) await query(`UPDATE ai_spend SET state = 'uncertain', finished_at = now() WHERE id = $1 AND state = 'reserved'`, [job.ai_spend_id]);
    await announce(local, 'canceled', local.error);
  } else {
    const motorJobId = job.motor_job_id ?? (await getJob(accountId, id)).motor_job_id; // el envío pudo terminar mientras tanto
    if (!motorJobId) throw new HttpError(409, 'Este trabajo ya terminó.', undefined, { code: 'finished' });
    try {
      await motor.cancelJob(motorJobId);
    } catch (e) {
      if (!(e instanceof MotorError) || e.code !== 'not_found') throw e;
    }
    await schedulePoll(job.id, 1, accountId);
  }
  await logEvent({ level: 'info', source: 'admin', message: `Contenido: se pidió cancelar el trabajo «${job.kind}»`, accountId, details: { creative_job_id: job.id } });
  return getJob(accountId, id);
}

/**
 * Trabajos abiertos sin su tarea de sondeo pendiente (p. ej. una tarea que falló o se borró): se vuelve a programar.
 * Se llama al arrancar y periódicamente; con el sondeo durable normalmente no encuentra nada.
 */
export async function ensurePolls(): Promise<number> {
  const rows = await query<{ id: string; account_id: string }>(
    `SELECT c.id, c.account_id FROM creative_jobs c WHERE c.status IN ('queued', 'running') AND c.settled_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.type = 'creative_poll' AND j.status IN ('pending', 'running') AND j.payload->>'creative_job_id' = c.id::text)
     LIMIT 200`,
  );
  for (const r of rows) await schedulePoll(r.id, 1, r.account_id);
  return rows.length;
}
