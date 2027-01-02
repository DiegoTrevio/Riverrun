/**
 * Herramientas del negocio para el Copiloto y los asistentes externos (MCP, etapa 3): inventario de unidades, contenido
 * del motor creativo (Contenido y Publicidad) y publicaciones en redes. Todas llaman las rutas del panel con la sesión de
 * quien pide, así aplican los mismos permisos, límites y revisiones.
 *
 * Reglas de riesgo:
 *  - Cambiar una unidad del inventario es reversible (se guarda cómo estaba para «Deshacer»).
 *  - Pedir contenido gasta dinero del complemento: se confirma con el código de verificación (la ruta solo lo acepta
 *    con el permiso de un uso que da ese código).
 *  - Un borrador de publicación es reversible; publicar o programar sale a las redes del negocio y se confirma.
 *  - Traer el inventario a Contenido es reversible (Deshacer quita los productos que creó) y no gasta.
 *  - Anuncio pagado: armarlo y revisarlo con Meta es reversible (no publica ni gasta); pausarlo se confirma.
 *    Publicarlo gasta dinero de la tarjeta del negocio cada día: eso queda en el panel (Anuncios), escribiendo el
 *    presupuesto y con el código de verificación; ni el Copiloto ni los asistentes externos lo publican.
 */
import { createHash } from 'node:crypto';
import { metaMcpEnabled } from '../../ads/meta-mcp.js';
import { zernioEnabled } from '../../channels/zernio.js';
import { config } from '../../config.js';
import { sectionOf } from '../../creative/jobs.js';
import { CREATIVE_KINDS } from '../../creative/motor-client.js';
import { z } from 'zod';
import { path, ToolError } from '../executor.js';
import { defineTool, type Ctx, type ToolDef } from '../registry.js';
import { links } from '../summarize.js';
import { stableJson } from '../store.js';
import { Id } from './common.js';

const Money = z.number().positive().max(1_000_000_000).describe('En la moneda de la lista de precios, con hasta 2 decimales');
const cents = (n: number) => Math.round(n * 100);
const money = (c: number | null) => (c === null || c === undefined ? null : c / 100);

/* ------------------------------ Inventario ------------------------------ */

const STATUS_ES = { available: 'disponible', reserved: 'apartada', sold: 'vendida' } as const;
const STATUS_EN = { disponible: 'available', apartada: 'reserved', vendida: 'sold' } as const;
type StatusEs = keyof typeof STATUS_EN;

interface Item {
  id: string; code: string; name: string; description: string; unit: string; price_mode: string; price_min: number | null; price_max: number | null;
  active: boolean; family: string; attributes: Record<string, string>; status: keyof typeof STATUS_ES; location: string; listing_url: string;
  status_changed_at: string | null; photos: string[];
}

const itemOut = (i: Item) => ({
  id: i.id, codigo: i.code, nombre: i.name, descripcion: i.description.slice(0, 300), unidad: i.unit, precio: money(i.price_min), precio_maximo: money(i.price_max),
  estado: STATUS_ES[i.status] ?? i.status, ubicacion: i.location, enlace: i.listing_url, familia: i.family, atributos: i.attributes, fotos: i.photos.length,
  activo: i.active, estado_desde: i.status_changed_at,
});

/** Lo que «Deshacer» devuelve a como estaba. */
const unitShape = (i: Item) => ({ status: i.status, location: i.location, listing_url: i.listing_url, price_min: i.price_min, price_max: i.price_max });

async function items(ctx: Ctx): Promise<Item[]> {
  return (await ctx.call.get<Item[]>('/api/price-items')) ?? [];
}
async function itemById(ctx: Ctx, id: string): Promise<Item> {
  const item = (await items(ctx)).find((i) => i.id === id);
  if (!item) throw new ToolError('no_encontrado', 'Esa unidad no está en el inventario');
  return item;
}

/** Unidades activas sin vender a las que les falta algo para anunciarse, contadas sobre todo el inventario. */
function incomplete(all: Item[]) {
  const live = all.filter((i) => i.active && i.status !== 'sold');
  const names = (list: Item[]) => (list.length ? { total: list.length, ejemplos: list.slice(0, 8).map((i) => i.name) } : undefined);
  // La ubicación solo cuenta donde se usa (casas, autos por sucursal): si nadie la tiene, no le falta a nadie.
  const located = live.some((i) => i.location);
  const out = {
    sin_fotos: names(live.filter((i) => !i.photos.length)),
    sin_precio: names(live.filter((i) => i.price_min === null)),
    sin_ubicacion: located ? names(live.filter((i) => !i.location)) : undefined,
  };
  return Object.values(out).some(Boolean) ? out : undefined;
}

export const verInventario = defineTool({
  name: 'ver_inventario',
  area: 'inventario',
  roles: ['admin', 'agent'],
  description: 'Unidades del inventario (lista de precios): casas, autos o piezas con su precio, estado (disponible, apartada, vendida), ubicación, enlace, atributos y cuántas fotos tiene. Filtra por texto, estado o familia.',
  schema: z.object({
    texto: z.string().trim().max(100).optional().describe('Busca en código, nombre, descripción, ubicación y atributos'),
    estado: z.enum(['disponible', 'apartada', 'vendida']).optional(),
    familia: z.string().trim().max(60).optional(),
    solo_activas: z.boolean().default(true),
    limite: z.number().int().min(1).max(100).default(30),
  }),
  label: () => 'Revisando el inventario…',
  risk: () => 'read',
  async execute(a, ctx) {
    const q = (a.texto ?? '').toLowerCase();
    const all = await items(ctx);
    const found = all.filter((i) => (!a.solo_activas || i.active)
      && (!a.estado || i.status === STATUS_EN[a.estado as StatusEs])
      && (!a.familia || i.family.toLowerCase() === a.familia.toLowerCase())
      && (!q || [i.code, i.name, i.description, i.location, ...Object.values(i.attributes ?? {})].some((v) => String(v).toLowerCase().includes(q))));
    const counts = { disponible: 0, apartada: 0, vendida: 0 };
    for (const i of all) if (i.active && STATUS_ES[i.status]) counts[STATUS_ES[i.status]]++;
    return {
      title: `Revisé el inventario: ${found.length} unidad${found.length === 1 ? '' : 'es'}`,
      links: [links.prices('Ver inventario')],
      data: { total_activas: counts, por_completar: incomplete(all), encontradas: found.length, unidades: found.slice(0, a.limite).map(itemOut) },
    };
  },
});

export const cambiarUnidad = defineTool({
  name: 'cambiar_unidad',
  area: 'inventario',
  roles: ['admin'],
  description: 'Cambia una unidad del inventario: su estado (disponible, apartada, vendida), ubicación, enlace a su ficha o precio. Para agregar unidades nuevas usa editar_lista_de_precios.',
  schema: z.object({
    unidad_id: Id,
    estado: z.enum(['disponible', 'apartada', 'vendida']).optional(),
    ubicacion: z.string().trim().max(200).optional(),
    enlace: z.union([z.string().trim().url().max(500), z.literal('')]).optional(),
    precio: Money.optional(),
  }).refine((a) => a.estado !== undefined || a.ubicacion !== undefined || a.enlace !== undefined || a.precio !== undefined, 'Indica qué cambiar'),
  label: (a) => (a.estado ? `Marcando la unidad como ${a.estado}…` : 'Cambiando una unidad del inventario…'),
  risk: () => 'reversible',
  targets: (a) => [{ kind: 'price_item', id: a.unidad_id }],
  async preview(a, ctx) {
    const i = await itemById(ctx, a.unidad_id);
    return {
      title: `Cambiar «${i.name}» en el inventario`,
      lines: [
        ...(a.estado ? [`Estado: ${STATUS_ES[i.status]} → ${a.estado}`] : []),
        ...(a.ubicacion !== undefined ? [`Ubicación: ${i.location || '—'} → ${a.ubicacion || '—'}`] : []),
        ...(a.enlace !== undefined ? [`Enlace: ${i.listing_url || '—'} → ${a.enlace || '—'}`] : []),
        ...(a.precio !== undefined ? [`Precio: ${money(i.price_min) ?? '—'} → ${a.precio}`] : []),
      ],
      meta: { shape: unitShape(i) },
    };
  },
  async execute(a, ctx) {
    const before = await itemById(ctx, a.unidad_id);
    // Una propuesta puede esperar días: si la unidad se vendió o cambió de precio mientras tanto, no se pisa.
    const seen = ctx.proposal?.meta?.shape;
    if (seen && stableJson(seen) !== stableJson(unitShape(before))) throw new ToolError('conflicto', 'La unidad cambió desde que se propuso esto; revísala y pídelo de nuevo si todavía hace falta.');
    const saved = await ctx.call.send<Item>('PUT', path`/api/price-items/${a.unidad_id}`, {
      ...(a.estado ? { status: STATUS_EN[a.estado as StatusEs] } : {}), ...(a.ubicacion !== undefined ? { location: a.ubicacion } : {}),
      ...(a.enlace !== undefined ? { listing_url: a.enlace } : {}), ...(a.precio !== undefined ? { price_min: cents(a.precio) } : {}),
    });
    return {
      title: `Cambié «${saved.name}»${a.estado ? `: ahora está ${a.estado}` : ''}`,
      links: [links.prices('Ver inventario')],
      before: unitShape(before), after: unitShape(saved),
      undo: { label: 'Deshacer', custom: { tool: 'cambiar_unidad', params: { id: saved.id, before: unitShape(before), after: unitShape(saved) } } },
      data: itemOut(saved),
    };
  },
  async undo(p: { id: string; before: ReturnType<typeof unitShape>; after: ReturnType<typeof unitShape> }, ctx) {
    const now = await itemById(ctx, p.id);
    if (stableJson(unitShape(now)) !== stableJson(p.after)) throw new ToolError('conflicto', 'La unidad cambió después; para no perder esos cambios, no la regresé.');
    await ctx.call.send('PUT', path`/api/price-items/${p.id}`, p.before);
  },
});

/* ------------------------------ Contenido (motor creativo) ------------------------------ */

const Section = z.enum(['contenido', 'publicidad']).default('contenido');
const BASE = { contenido: '/api/creative', publicidad: '/api/advertising' } as const;

/** Los textos con que se hizo una pieza de anuncio, para publicarla con los mismos (y no escribir otros). */
const adCopy = (copy: any) => {
  const text = copy?.texto_principal || copy?.texto || copy?.titulo_largo;
  return text ? { titulo: copy.headline || undefined, texto: text, enfoque: copy.angulo || undefined } : {};
};

export const verContenido = defineTool({
  name: 'ver_contenido',
  area: 'contenido',
  roles: ['admin', 'agent'],
  description: 'Contenido del motor creativo: los productos con sus fotos, los trabajos pedidos (imágenes, diseños, videos, anuncios) con su estado y costo, o las piezas terminadas. «publicidad» ve los anuncios.',
  schema: z.object({
    que: z.enum(['productos', 'trabajos', 'piezas']).default('trabajos'),
    apartado: Section,
    producto_id: Id.optional(),
    trabajo_id: Id.optional().describe('Solo piezas: las de este trabajo'),
    estado: z.enum(['queued', 'running', 'done', 'error', 'canceled']).optional().describe('Solo trabajos'),
    limite: z.number().int().min(1).max(50).default(20),
  }),
  label: (a) => `Revisando ${a.que === 'productos' ? 'los productos' : a.que === 'piezas' ? 'las piezas' : 'los trabajos'} de ${a.apartado === 'publicidad' ? 'Publicidad' : 'Contenido'}…`,
  risk: () => 'read',
  async execute(a, ctx) {
    const base = BASE[a.apartado];
    const qs = (o: Record<string, string | undefined>) => {
      const p = new URLSearchParams(Object.entries(o).filter(([, v]) => v) as [string, string][]).toString();
      return p ? `?${p}` : '';
    };
    let rows: any[];
    if (a.que === 'productos') {
      rows = ((await ctx.call.get<any[]>('/api/creative/products')) ?? []).filter((p) => !a.producto_id || p.id === a.producto_id)
        .map((p) => ({ id: p.id, titulo: p.title, precio: p.price, moneda: p.currency, tipo: p.subject_type, fotos: p.photos?.length ?? 0, recorte: p.cutout_status, listo_para_el_motor: p.synced }));
    } else if (a.que === 'piezas') {
      rows = ((await ctx.call.get<any[]>(`${base}/assets${qs({ product_id: a.producto_id, job_id: a.trabajo_id })}`)) ?? [])
        .map((x) => ({ id: x.id, trabajo_id: x.job_id, producto_id: x.product_id, tipo: x.kind, red: x.platform, formato: x.format, creada: x.created_at,
          ...adCopy(x.meta?.copy),
          ...(x.hold ? { por_confirmar: 'El dueño tiene que compararla con la foto real y confirmarla en el panel antes de usarla.', problemas: x.hold.problems } : {}) }));
    } else {
      rows = ((await ctx.call.get<any[]>(`${base}/jobs${qs({ product_id: a.producto_id, status: a.estado })}`)) ?? [])
        .map((j) => ({ id: j.id, tipo: j.kind, producto_id: j.product_id, estado: j.status, avance: j.progress, estimado_usd: j.estimate_usd, gastado_usd: j.charged_usd ?? j.spent_usd, error: j.error?.message, pedido: j.created_at }));
    }
    return {
      title: `Revisé ${a.que} de ${a.apartado === 'publicidad' ? 'Publicidad' : 'Contenido'}: ${rows.length}`,
      links: [links.content(a.apartado)],
      data: { total: rows.length, [a.que]: rows.slice(0, a.limite) },
    };
  },
});

/** Tipos que se piden de un producto (la marca y el recorte se hacen desde el panel). */
const CONTENT_KINDS = CREATIVE_KINDS.filter((k) => k !== 'marca' && k !== 'recorte') as unknown as [string, ...string[]];
/**
 * Guía corta de opciones para quien pide (Copiloto, agentes del Equipo y Grok Bot): lo que más cambia el resultado.
 * Las opciones completas por tipo están en src/creative/jobs.ts (`JobInput`); el servidor revisa todo antes de cobrar.
 */
export const CONTENT_OPTIONS_GUIDE = [
  'brief: lo que pidió el cliente o el dueño, en sus palabras (lugar, ambiente, temporada, público); nunca precios.',
  'estilo_visual: realista | animacion_3d | caricatura | ilustracion | plastilina | anime. Uno para todo el trabajo; si el pedido dice «animado», «caricatura» o «que no sea realista», pásalo así. Sin él: lo que diga el brief, o realista.',
  'comercial → calidad: borrador (probar, barato) | economico | final (redes) | realista | realista_hd | realista_kling (tu producto real en cada toma; solo con estilo realista) | cine. Para probar una idea, borrador; para entregar, final o realista.',
  'video_guion / video_presentador → guion {titulo, escenas: [{visual, voz}] (máx. 6), cierre}, formato vertical|cuadrado|retrato|horizontal, duracion 4-30 s, idioma es|en|pt|fr; video_presentador además presentador (sofia, mateo, valeria o un personaje).',
  'imagenes (solo), variaciones (cantidad 1-4, formato 4:5|1:1|9:16|16:9), disenos (plantillas), fotos_estudio y marketplace (cantidad 1-4, formato), anuncios (plataformas meta|tiktok|google, objetivo whatsapp|formulario|visita|sitio, variantes 1-5: cada una con otro enfoque de venta y sin costo extra, promocion: solo una oferta que el dueño ya autorizó, tal cual, máx. 60 letras), conceptos (cantidad 1-8), video_anuncio (gratis; objetivo, duracion 6-60, gancho: frase de los primeros segundos, máx. 60 letras).',
].join(' ');

const ContentRequest = z.object({
  apartado: Section,
  tipo: z.enum(CONTENT_KINDS).describe('Tipo de trabajo: imagenes, disenos, fotos_estudio, marketplace, variaciones, comercial, video_guion, video_presentador (Contenido) o anuncios, anuncios_graficos, conceptos, video_anuncio (Publicidad)'),
  producto_id: Id.optional(),
  opciones: z.record(z.string(), z.unknown()).default({}).describe(`Opciones del tipo de trabajo. ${CONTENT_OPTIONS_GUIDE}`),
});
type ContentRequestT = z.infer<typeof ContentRequest>;
const jobBody = (a: ContentRequestT) => ({ kind: a.tipo, ...(a.producto_id ? { product_id: a.producto_id } : {}), options: a.opciones });

const contentSection = (tipo: string): 'contenido' | 'publicidad' => (sectionOf(tipo) === 'advertising' ? 'publicidad' : 'contenido');

export const pedirContenido = defineTool({
  name: 'pedir_contenido',
  area: 'contenido',
  roles: ['admin'],
  description: 'Pide al motor creativo imágenes, diseños, videos o anuncios de un producto, en el estilo visual pedido (realista, animación 3D, caricatura…). Gasta dinero: una persona aprueba el costo en la tarjeta.',
  schema: ContentRequest,
  label: (a) => `Preparando el pedido de ${a.tipo}…`,
  // Con verificación en dos pasos se confirma con el código. Sin ella, la persona lo aprueba en la tarjeta viendo el costo,
  // igual que al pedirlo desde Contenido en el panel (que no pide código): si no, ni el Copiloto ni el Equipo podrían
  // pedir contenido nunca en una cuenta sin verificación en dos pasos.
  risk: () => (config.copilot.codeActions
    ? { level: 'code', reasons: ['Gasta dinero del complemento de contenido.'] }
    : { level: 'confirm', reasons: ['Gasta dinero del complemento de contenido: revisa el costo antes de aprobar.'] }),
  grants: ['POST /api/creative/jobs', 'POST /api/advertising/jobs'],
  grantOnConfirm: true,
  async preview(a, ctx) {
    const sec = contentSection(a.tipo);
    const est = await ctx.call.send<any>('POST', `${BASE[sec]}/estimate`, jobBody(a));
    if (est?.blocked?.message) {
      throw new ToolError(est.blocked.code === 'invalid' ? 'datos_invalidos' : 'conflicto', est.blocked.message);
    }
    const worst = Number(est?.worst_usd ?? est?.usd ?? est?.estimate_usd ?? 0);
    const estUsd = Number(est?.usd ?? est?.estimate_usd ?? worst);
    const where = sec === 'publicidad' ? 'Publicidad' : 'Contenido';
    return {
      title: worst === 0
        ? `Pedir ${a.tipo} en ${where} (sin costo)`
        : `Pedir ${a.tipo} en ${where} (hasta ${worst.toFixed(2)} USD)`,
      lines: [
        worst === 0
          ? 'Sin costo (trabajo gratuito o ya generado).'
          : `Costo estimado: ${estUsd.toFixed(2)} USD; como máximo ${worst.toFixed(2)} USD.`,
        ...Object.entries(a.opciones).slice(0, 8).map(([k, v]) => `${k}: ${typeof v === 'string' ? v.slice(0, 120) : JSON.stringify(v).slice(0, 120)}`),
      ],
      meta: { worst_usd: worst },
    };
  },
  async execute(a, ctx) {
    const rawSeen = ctx.proposal?.meta?.worst_usd;
    const seen = typeof rawSeen === 'number' ? rawSeen : Number(rawSeen);
    if (rawSeen === undefined || rawSeen === null || !Number.isFinite(seen) || seen < 0) {
      throw new ToolError('sin_permiso', 'El costo se confirma en la tarjeta antes de pedirlo.');
    }
    const sec = contentSection(a.tipo);
    const job = await ctx.call.send<any>('POST', `${BASE[sec]}/jobs`, {
      ...jobBody(a), confirm_usd: seen, // Mismo pedido confirmado dos veces = un solo trabajo; otro pedido del mismo turno no choca.
      idempotency_key: `cp-${createHash('sha256').update(`${ctx.turnId}:${stableJson(a)}`).digest('hex').slice(0, 40)}`,
    });
    return {
      title: `Pedí ${a.tipo}: el motor ya está trabajando`,
      links: [links.content(sec)],
      data: { trabajo_id: job.id, estado: job.status, estimado_usd: job.estimate_usd, maximo_usd: job.worst_usd },
    };
  },
});

export const cancelarContenido = defineTool({
  name: 'cancelar_contenido',
  area: 'contenido',
  roles: ['admin'],
  description: 'Cancela un trabajo del motor creativo que sigue en cola o en curso (se cobra lo que ya se gastó).',
  schema: z.object({ apartado: Section, trabajo_id: Id }),
  label: () => 'Cancelando un trabajo de contenido…',
  risk: () => 'confirm',
  async preview(a, ctx) {
    const j = await ctx.call.get<any>(`${BASE[a.apartado]}${path`/jobs/${a.trabajo_id}`}`);
    return { title: `Cancelar el trabajo de ${j?.kind ?? 'contenido'} (${j?.status ?? '—'})`, lines: ['Se cobra lo que ya se gastó.'] };
  },
  async execute(a, ctx) {
    const j = await ctx.call.send<any>('POST', `${BASE[a.apartado]}${path`/jobs/${a.trabajo_id}/cancel`}`);
    return { title: `Cancelé el trabajo de ${j.kind}`, links: [links.content(a.apartado)], data: { trabajo_id: j.id, estado: j.status } };
  },
});

export const traerInventarioAContenido = defineTool({
  name: 'traer_inventario_a_contenido',
  area: 'contenido',
  roles: ['admin'],
  description: 'Trae a Contenido los conceptos del inventario con su precio y sus fotos, para pedir fotos, videos o anuncios al motor creativo. Sin ids trae los activos y disponibles; si ya estaban, los actualiza. No gasta.',
  schema: z.object({ unidad_ids: z.array(Id).max(100).optional().describe('Ids de ver_inventario; vacío = todo lo disponible') }),
  label: () => 'Trayendo el inventario a Contenido…',
  risk: () => 'reversible',
  async execute(a, ctx) {
    const r = await ctx.call.send<any>('POST', '/api/creative/products/from-inventory', a.unidad_ids?.length ? { item_ids: a.unidad_ids } : {});
    return {
      title: `Traje el inventario a Contenido: ${r.created} nuevos, ${r.updated} actualizados`,
      links: [links.content('contenido')],
      ...(r.created_ids?.length ? { undo: { label: 'Deshacer', custom: { tool: 'traer_inventario_a_contenido', params: { ids: r.created_ids } } } } : {}),
      data: {
        nuevos: r.created, actualizados: r.updated, fotos_copiadas: r.photos_added, producto_ids: r.product_ids,
        omitidos: r.skipped?.length ? r.skipped.slice(0, 20).map((x: any) => ({ unidad_id: x.item_id, nombre: x.name, motivo: x.reason })) : undefined,
        siguiente: 'Una propiedad (casa, departamento, terreno) solo usa sus fotos reales: diseños, anuncios o video_anuncio. Con producto_id se piden fotos o videos con pedir_contenido (gasta, con código) y el anuncio con preparar_anuncio_whatsapp.',
      },
    };
  },
  // Deshacer quita solo los productos que este paso creó (los que ya existían se quedan como estaban).
  async undo(p: { ids: string[] }, ctx) {
    for (const id of p.ids ?? []) {
      try { await ctx.call.send('DELETE', path`/api/creative/products/${id}`); }
      catch (e: any) { if (e?.status !== 404) throw e; }
    }
  },
});

/* ------------------------------ Publicaciones ------------------------------ */

export const verPublicaciones = defineTool({
  name: 'ver_publicaciones',
  area: 'publicaciones',
  roles: ['admin'],
  description: 'Las redes conectadas (con su id para publicar) y el calendario de publicaciones: borradores, programadas, publicadas y con error. Sin mes: lo próximo y lo reciente.',
  schema: z.object({ mes: z.string().regex(/^\d{4}-\d{2}$/).optional().describe('AAAA-MM') }),
  label: () => 'Revisando las publicaciones…',
  risk: () => 'read',
  async execute(a, ctx) {
    const [accounts, pubs] = await Promise.all([
      ctx.call.get<any[]>('/api/social-accounts'),
      ctx.call.get<any>(`/api/social-publications${a.mes ? `?month=${a.mes}` : ''}`),
    ]);
    const list: any[] = Array.isArray(pubs) ? pubs : pubs?.publications ?? pubs?.items ?? [];
    return {
      title: `Revisé las publicaciones: ${list.length}`,
      links: [links.publications()],
      data: {
        redes: (Array.isArray(accounts) ? accounts : []).filter((x) => x.status !== 'disconnected').map((x) => ({ id: x.id, red: x.platform, usuario: x.username || x.display_name })),
        publicaciones: list.slice(0, 40).map((p) => ({
          id: p.id, estado: p.status, texto: String(p.text ?? '').slice(0, 280), cuando: p.scheduled_for ?? p.published_at ?? p.created_at,
          redes: (p.targets ?? []).map((t: any) => t.platform ?? t.social_account_id), error: p.error ?? undefined,
        })),
      },
    };
  },
});

const Publish = z.object({
  texto: z.string().max(5000).default(''),
  redes: z.array(Id).min(1).max(20).describe('Ids de las redes (ver_publicaciones)'),
  piezas: z.array(Id).max(10).default([]).describe('Ids de piezas del motor creativo (ver_contenido, que=piezas) para usar como fotos o video'),
  modo: z.enum(['borrador', 'ahora', 'programar']).default('borrador'),
  fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('AAAA-MM-DD, en el horario del negocio (solo programar)'),
  hora: z.string().regex(/^\d{2}:\d{2}$/).optional().describe('HH:MM (solo programar)'),
}).refine((a) => a.modo !== 'programar' || (a.fecha && a.hora), 'Para programar indica fecha y hora')
  .refine((a) => a.texto.trim() || a.piezas.length, 'Escribe el texto o elige una pieza');
const MODE = { borrador: 'draft', ahora: 'now', programar: 'schedule' } as const;

export const publicar = defineTool({
  name: 'publicar',
  area: 'publicaciones',
  roles: ['admin'],
  description: 'Prepara una publicación para las redes del negocio, con texto y piezas del motor creativo. «borrador» la deja para revisarla en el panel; «ahora» o «programar» la publica (se confirma antes).',
  schema: Publish,
  label: (a) => (a.modo === 'borrador' ? 'Preparando un borrador de publicación…' : 'Preparando una publicación…'),
  risk: (a) => (a.modo === 'borrador' ? 'reversible' : { level: 'confirm', reasons: ['Se publica en las redes del negocio.'] }),
  async preview(a) {
    return {
      title: a.modo === 'ahora' ? 'Publicar ahora en las redes' : a.modo === 'programar' ? `Programar una publicación para el ${a.fecha} a las ${a.hora}` : 'Guardar un borrador de publicación',
      lines: [`Redes: ${a.redes.length}`, `Piezas: ${a.piezas.length}`],
      quote: a.texto.slice(0, 1500),
    };
  },
  async execute(a, ctx) {
    const media = [];
    for (const id of a.piezas) media.push(await ctx.call.send<any>('POST', '/api/social-media/from-asset', { asset_id: id }));
    const p = await ctx.call.send<any>('POST', '/api/social-publications', {
      text: a.texto, media, targets: a.redes.map((id) => ({ social_account_id: id })), mode: MODE[a.modo],
      ...(a.modo === 'programar' ? { date: a.fecha, time: a.hora } : {}),
    });
    const draft = a.modo === 'borrador';
    return {
      title: draft ? 'Guardé un borrador de publicación' : a.modo === 'ahora' ? 'Mandé la publicación a las redes' : `Programé la publicación para el ${a.fecha} a las ${a.hora}`,
      links: [links.publications()],
      ...(draft ? { undo: { label: 'Deshacer', custom: { tool: 'publicar', params: { id: p.id, also: p.also ?? [] } } } } : {}),
      data: { publicacion_id: p.id, estado: p.status },
    };
  },
  async undo(p: { id: string; also?: string[] }, ctx) {
    // Con redes directas y de Zernio se guardaron dos borradores: se borran los dos o ninguno.
    const ids = [p.id, ...(p.also ?? [])];
    for (const id of ids) {
      const pub = await ctx.call.get<any>(path`/api/social-publications/${id}`);
      if (pub?.status && pub.status !== 'borrador') throw new ToolError('conflicto', 'Esa publicación ya no es un borrador; no la borré.');
    }
    for (const id of ids) await ctx.call.send('DELETE', path`/api/social-publications/${id}`);
  },
});


/* ------------------------------ Anuncios pagados ------------------------------ */

const AD_TO: Record<string, string> = { whatsapp: 'WhatsApp', messenger: 'Messenger', instagram: 'Instagram', web: 'una página web' };
const WEB_CTA = { mas_informacion: 'LEARN_MORE', comprar: 'SHOP_NOW', reservar: 'BOOK_NOW', registrarte: 'SIGN_UP', contactarnos: 'CONTACT_US', cotizar: 'GET_QUOTE', postularme: 'APPLY_NOW' } as const;
const SPECIAL = { ninguna: '', empleo: 'EMPLOYMENT', vivienda: 'HOUSING', credito: 'FINANCIAL_PRODUCTS_SERVICES' } as const;

const AD_STATUS: Record<string, string> = {
  draft: 'borrador', checked: 'revisado por Meta', launching: 'publicándose', unconfirmed: 'sin confirmar (no se sabe si Meta lo publicó; no armes otro igual)', launched: 'publicado', paused: 'pausado', failed: 'no se publicó',
};
const adOut = (d: any) => ({
  id: d.id, nombre: d.name, lleva_a: AD_TO[d.destination] ?? 'WhatsApp', pagina: d.link_url || undefined, termina: d.ends_on ?? undefined, estado: AD_STATUS[d.status] ?? d.status, listo_para_publicar: d.ready_to_launch, presupuesto_diario: d.daily_budget ?? 'Meta no lo indica',
  moneda: d.currency, titulo: d.headline, texto: String(d.body ?? '').slice(0, 300), paises: d.countries, edades: `${d.age_min}-${d.age_max}`,
  problemas: d.problems?.length ? d.problems : undefined, avisos: d.warnings?.length ? d.warnings : undefined, error: d.error || undefined,
  publicado: d.launched_at ?? undefined,
});

export const verAnunciosWhatsapp = defineTool({
  name: 'ver_anuncios_whatsapp',
  area: 'contenido',
  roles: ['admin'],
  description: 'Anuncios pagados de Facebook e Instagram (a WhatsApp, Messenger, Instagram o una página web): borradores y publicados con su estado, cuentas publicitarias de Meta (con su id) y fotos y videos que se pueden usar.',
  schema: z.object({}),
  label: () => 'Revisando los anuncios…',
  risk: () => 'read',
  available: zernioEnabled,
  async execute(_a, ctx) {
    const w = await ctx.call.get<any>('/api/ads/whatsapp');
    return {
      title: `Revisé los anuncios: ${w.drafts.length}`,
      links: [links.ads()],
      data: {
        publicar_encendido: w.launch_enabled,
        tope_diario: w.max_daily_budget,
        cuentas_publicitarias: w.ad_accounts.map((a: any) => ({ conexion_id: a.connection_id, cuenta_id: a.platform_id, nombre: a.name, moneda: a.currency })),
        piezas: w.assets.slice(0, 20).map((a: any) => ({ id: a.id, tipo: a.kind === 'video' ? 'video' : 'foto', formato: a.format, red: a.platform, ...(a.name ? { nombre: a.name } : {}), ...(a.product_id ? { producto_id: a.product_id, producto: a.product } : {}) })),
        anuncios: w.drafts.slice(0, 30).map(adOut),
        nota: 'Publicar (gasta cada día) lo hace la persona en Anuncios, escribiendo el presupuesto y con su código.',
      },
    };
  },
});

const AdDraft = z.object({
  conexion_id: Id.describe('conexion_id de la cuenta publicitaria (ver_anuncios_whatsapp)'),
  cuenta_id: z.string().min(1).max(120).describe('cuenta_id de la cuenta publicitaria (ver_anuncios_whatsapp)'),
  pieza_id: Id.describe('Id de una foto o un video disponible en ver_anuncios_whatsapp (del motor creativo o subido a mano en Anuncios)'),
  nombre: z.string().min(1).max(120).describe('Nombre interno'),
  titulo: z.string().min(1).max(60),
  texto: z.string().min(1).max(1000),
  presupuesto_diario: z.number().positive().max(1_000_000).describe('En la moneda de la cuenta publicitaria'),
  paises: z.array(z.string().regex(/^[A-Za-z]{2}$/)).min(1).max(25).default(['MX']).describe('Códigos de dos letras'),
  edad_min: z.number().int().min(13).max(65).default(18),
  edad_max: z.number().int().min(13).max(65).default(65),
  destino: z.enum(['whatsapp', 'messenger', 'instagram', 'web']).default('whatsapp').describe('Qué abre el anuncio: un chat o una página web'),
  pagina: z.string().max(500).default('').describe('Solo con destino web: dirección completa con https:// que dio la persona o que está en la información del negocio; nunca inventada'),
  boton: z.enum(['mas_informacion', 'comprar', 'reservar', 'registrarte', 'contactarnos', 'cotizar', 'postularme']).default('mas_informacion').describe('Solo con destino web: texto del botón'),
  categoria_especial: z.enum(['ninguna', 'empleo', 'vivienda', 'credito']).default('ninguna').describe('Obligatoria si anuncia vacantes, venta o renta de vivienda, o créditos y servicios financieros; Meta fija las edades de 18 a 65'),
  termina: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Último día que se muestra (AAAA-MM-DD); sin él, sigue hasta que lo pausen'),
  bienvenida: z.string().max(300).default('').describe('Mensaje que el cliente ve al abrir el chat (opcional)'),
  texto_escrito: z.string().max(160).default('').describe('Lo que el cliente ya trae escrito (obligatorio si hay bienvenida)'),
});

export const prepararAnuncioWhatsapp = defineTool({
  name: 'preparar_anuncio_whatsapp',
  area: 'contenido',
  roles: ['admin'],
  description: 'Arma en borrador un anuncio pagado de Facebook e Instagram (a un chat o a una página web) y Meta lo revisa sin publicarlo ni gastar. Devuelve si lo aceptaría y qué falta. Publicarlo lo hace la persona en Anuncios.',
  schema: AdDraft,
  label: () => 'Armando un anuncio…',
  risk: () => 'reversible',
  available: zernioEnabled,
  async preview(a, ctx) {
    let acctName = a.cuenta_id;
    let currency = '';
    try {
      const w = await ctx.call.get<any>('/api/ads/whatsapp');
      const acct = w?.ad_accounts?.find((x: any) => x.connection_id === a.conexion_id && x.platform_id === a.cuenta_id);
      if (acct) { acctName = acct.name || a.cuenta_id; currency = acct.currency || ''; }
    } catch { /* sin bloquear la tarjeta si aún no responde */ }
    const budget = currency ? `${a.presupuesto_diario} ${currency}/día` : `${a.presupuesto_diario}/día`;
    return {
      title: `Armar anuncio a ${AD_TO[a.destino]} «${a.nombre}»`,
      lines: [
        `Cuenta publicitaria: ${acctName}`,
        `Título: ${a.titulo}`,
        `Presupuesto diario: ${budget} · Países: ${a.paises.map((c) => c.toUpperCase()).join(', ')} · Edad: ${a.categoria_especial === 'ninguna' ? `${a.edad_min}–${a.edad_max}` : '18–65'}`,
        ...(a.destino === 'web' ? [`Página que se abre: ${a.pagina || 'falta escribirla'}`] : []),
        ...(a.termina ? [`Último día: ${a.termina}`] : []),
        ...(a.categoria_especial !== 'ninguna' ? [`Se declara a Meta como anuncio de ${a.categoria_especial === 'credito' ? 'crédito' : a.categoria_especial}`] : []),
        ...(a.bienvenida ? [`Mensaje de bienvenida: ${a.bienvenida}`] : []),
        ...(a.texto_escrito ? [`Texto prellenado: ${a.texto_escrito}`] : []),
        'Solo guarda el borrador y pide a Meta revisarlo: no publica ni gasta.',
      ],
      quote: a.texto,
    };
  },
  async execute(a, ctx) {
    const d = await ctx.call.send<any>('POST', '/api/ads/whatsapp', {
      connection_id: a.conexion_id, ad_account_id: a.cuenta_id, asset_id: a.pieza_id, name: a.nombre, headline: a.titulo, body: a.texto,
      daily_budget: a.presupuesto_diario, countries: a.paises.map((c) => c.toUpperCase()), age_min: a.edad_min, age_max: a.edad_max,
      welcome_text: a.bienvenida, prefill_text: a.texto_escrito,
      destination: a.destino, link_url: a.pagina, cta: WEB_CTA[a.boton], special_category: SPECIAL[a.categoria_especial], ends_on: a.termina ?? null,
    });
    let checked = d;
    let checkError: string | undefined;
    try { checked = await ctx.call.send<any>('POST', path`/api/ads/whatsapp/${d.id}/check`, {}); }
    catch (e: any) { checkError = e?.message || 'Meta no pudo revisarlo ahora; se puede revisar en Anuncios.'; }
    return {
      title: `Armé el anuncio a ${AD_TO[a.destino]} «${a.nombre}»`,
      links: [links.ads()],
      undo: { label: 'Deshacer', custom: { tool: 'preparar_anuncio_whatsapp', params: { id: d.id } } },
      data: { ...adOut(checked), error_al_revisar: checkError, siguiente: 'Para publicarlo, la persona pulsa «Publicar» en Anuncios.' },
    };
  },
  async undo(p: { id: string }, ctx) {
    await ctx.call.send('DELETE', path`/api/ads/whatsapp/${p.id}`);
  },
});

export const pausarAnuncioWhatsapp = defineTool({
  name: 'pausar_anuncio_whatsapp',
  area: 'contenido',
  roles: ['admin'],
  description: 'Pausa un anuncio publicado: deja de mostrarse y de gastar. Se confirma antes. Reanudarlo se hace en Anuncios.',
  schema: z.object({ anuncio_id: Id }),
  label: () => 'Preparando la pausa del anuncio…',
  risk: () => ({ level: 'confirm', reasons: ['El anuncio deja de mostrarse en Facebook e Instagram.'] }),
  available: () => zernioEnabled() || metaMcpEnabled(),
  async preview(a, ctx) {
    const w = await ctx.call.get<any>('/api/ads/whatsapp');
    const d = w.drafts.find((x: any) => x.id === a.anuncio_id);
    if (!d) throw new ToolError('no_encontrado', 'Ese anuncio no existe');
    if (d.status !== 'launched') throw new ToolError('datos_invalidos', `El anuncio está ${AD_STATUS[d.status] ?? d.status}; solo se pausan los publicados.`);
    return { title: `Pausar el anuncio «${d.name}»`, lines: [d.daily_budget == null ? 'Presupuesto diario: Meta no lo indica.' : `Presupuesto: ${d.daily_budget} ${d.currency} al día.`] };
  },
  async execute(a, ctx) {
    await ctx.call.send('POST', path`/api/ads/whatsapp/${a.anuncio_id}/pause`, {});
    return { title: 'Pausé el anuncio', links: [links.ads()], data: { estado: 'pausado' } };
  },
});

const VERDICT_ES: Record<string, string> = {
  esperar: 'esperar', seguir: 'seguir', vigilar: 'vigilar', pausar: 'pausar', escalar: 'sugerir más presupuesto', revisar: 'revisar en Meta',
};

export const verRevisorCampanas = defineTool({
  name: 'ver_revisor_campanas',
  area: 'contenido',
  roles: ['admin'],
  description: 'Revisor de campañas: metas de costo por chat y por venta, y por cada anuncio publicado que abre un chat su gasto, chats, ventas y veredicto (seguir, vigilar, pausar…) con su porqué. Solo lee.',
  schema: z.object({}),
  label: () => 'Revisando el revisor de campañas…',
  risk: () => 'read',
  available: () => zernioEnabled() || metaMcpEnabled(),
  async execute(_a, ctx) {
    const j = await ctx.call.get<any>('/api/ads/judge');
    return {
      title: `Revisé el revisor de campañas: ${j.results.length} anuncios`,
      links: [links.ads()],
      data: {
        metas: {
          costo_por_chat: j.settings.target_cost_per_chat, costo_por_venta: j.settings.target_cost_per_sale, dias_minimos: j.settings.min_days,
          impresiones_minimas: j.settings.min_impressions, pausa_automatica: j.settings.auto_pause, encendido: j.settings.enabled,
        },
        anuncios: j.results.slice(0, 30).map((r: any) => ({
          id: r.draft_id, nombre: r.name, estado: AD_STATUS[r.status] ?? r.status, moneda: r.currency, gasto: r.spend, chats: r.chats,
          costo_por_chat: r.cost_per_chat ?? undefined, ventas: r.sales, costo_por_venta: r.cost_per_sale ?? undefined,
          veredicto: VERDICT_ES[r.verdict] ?? r.verdict, por_que: r.reason, presupuesto_sugerido: r.suggested_budget ?? undefined,
        })),
        ultimas_decisiones: j.judgments.slice(0, 10).map((x: any) => ({
          anuncio: x.name, veredicto: VERDICT_ES[x.verdict] ?? x.verdict, accion: x.action, cuando: x.decided_at,
        })),
        nota: 'El revisor solo pausa (si la pausa automática está encendida); nunca reanuda ni sube presupuestos: eso lo decide la persona.',
      },
    };
  },
});

export const BUSINESS_TOOLS: ToolDef[] = [verInventario, cambiarUnidad, verContenido, pedirContenido, cancelarContenido, verPublicaciones, publicar,
  verAnunciosWhatsapp, prepararAnuncioWhatsapp, pausarAnuncioWhatsapp, verRevisorCampanas, traerInventarioAContenido];
