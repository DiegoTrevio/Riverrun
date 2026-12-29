/**
 * Contratos de la bandeja del equipo: qué tipos de tarea existen, qué lleva cada una (`payload`) y qué devuelve quien la
 * termina (`result`). Un agente solo se entera de lo que le llega por aquí: no lee la ficha ni la memoria de otro. Así
 * cada uno es independiente (se puede apagar, cambiar o reemplazar) y el equipo sigue funcionando: la tarea espera en
 * la bandeja hasta que su agente la tome, caduca o se cancela, y quien la mandó se entera.
 */
import { z } from 'zod';
import { query, queryOne } from '../db.js';
import { fidelityHold } from '../creative/fidelity.js';
import { VISUAL_STYLES } from '../creative/looks.js';

const text = (max: number) => z.string().trim().min(1).max(max);
const list = (max: number, each: number) => z.array(text(each)).max(max);
const Id = z.string().uuid();
const Money = z.number().min(0).max(100_000_000);
/** El id de un anuncio en Meta (el mismo formato que acepta src/ads/referral.ts). */
const AdId = z.string().regex(/^[\w.:-]{1,80}$/);

/**
 * Lo que sí le avisa al dueño en el momento (lo demás le llega en el resumen diario del Jefe, src/team/digest.ts).
 * Lista cerrada y explícita: un aviso urgente nunca aprueba nada, solo avisa antes.
 */
export const URGENT = {
  campana_pausada: 'Una campaña se pausó (o no se pudo pausar) por gastar de más.',
  pago_o_precio: 'Un problema de pago o de precio: un precio anunciado distinto al real, un cobro rechazado o en disputa.',
  agente_sin_presupuesto: 'Un agente se detuvo porque llegó a su tope del mes o al presupuesto de IA de la cuenta.',
  agente_bajo_nivel: 'Un agente bajó un escalón de autonomía solo porque su calificación cayó de 60 %.',
} as const;
export type UrgentKind = keyof typeof URGENT;
export const URGENT_KINDS = Object.keys(URGENT) as [UrgentKind, ...UrgentKind[]];
/** Los urgentes que un agente puede marcar en un hallazgo (bajar de nivel solo lo avisa el sistema). */
export const AGENT_URGENT_KINDS = URGENT_KINDS.filter((k) => k !== 'agente_bajo_nivel') as [UrgentKind, ...UrgentKind[]];

export const TASK_KINDS = [
  'objetivo', 'plan', 'brief_creativo', 'revision_marca', 'pieza_lista', 'variantes', 'ganadora', 'campana_lista', 'resultados_anuncios',
  'venta', 'interesado_sin_cierre', 'calificacion_chats', 'hallazgo', 'reporte', 'aviso', 'pieza_terminada',
] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export interface Contract {
  /** Qué es, en una frase (va al prompt del agente que la puede mandar o recibir). */
  about: string;
  payload: z.ZodType;
  /** Lo que devuelve `entregar_tarea` (sin esto, un resumen libre). */
  result?: z.ZodType;
  /** El dueño la puede mandar desde el panel. */
  fromOwner?: boolean;
  /** Se le puede mandar al dueño (queda entregada al momento y le llega un aviso). */
  toOwner?: boolean;
  /** Solo la crea el sistema (avisos de tareas que fallaron o caducaron); todos los agentes la aceptan. */
  systemOnly?: boolean;
}

export const CONTRACTS: Record<TaskKind, Contract> = {
  objetivo: {
    about: 'Una meta del dueño para el equipo (vender más de algo, llenar la agenda, lanzar un producto).',
    payload: z.object({
      objetivo: text(1000),
      fecha_limite: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      presupuesto_usd: z.number().min(0).max(100000).optional(),
    }),
    result: z.object({ resumen: text(1000), plan: list(10, 300).optional() }),
    fromOwner: true,
  },
  plan: {
    about: 'Una parte del plan para un agente: qué lograr, en pasos, y cómo se medirá.',
    payload: z.object({ objetivo: text(600), pasos: list(10, 300).min(1), metricas: list(6, 200).optional() }),
    result: z.object({ resumen: text(1000), hecho: list(10, 300).optional() }),
    fromOwner: true,
  },
  brief_creativo: {
    about: 'Encargo de una pieza (foto, diseño, video o anuncio) de un producto real del catálogo de Contenido.',
    payload: z.object({
      producto_id: Id.optional(),
      producto: text(120).optional(),
      mensaje: text(600),
      publico: text(300),
      canal: z.enum(['anuncio_whatsapp', 'redes', 'catalogo', 'otro']),
      formato: text(100).optional(),
      /** Qué pieza se pide: decide el tipo de trabajo del motor creativo. */
      pieza: z.enum(['foto', 'diseno', 'video', 'anuncio']).optional(),
      /** Realista o no (animación 3D, caricatura…). Sin él, lo que diga `pedido` o realista. */
      estilo_visual: z.enum(VISUAL_STYLES).optional(),
      /** Lo que pidió el dueño o el cliente, en sus palabras: va tal cual como brief del motor. */
      pedido: text(1500).optional(),
      /** Lo más que se gastaría al día en el anuncio, con su moneda: llega hasta Campaña, que no lo puede pasar. */
      presupuesto_diario: z.number().positive().max(1_000_000).optional(),
      moneda: z.string().trim().regex(/^[A-Za-z]{3}$/).optional(),
      /** La meta de costo por chat o por venta, en palabras y con su moneda. */
      meta_costo: text(120).optional(),
    }),
    result: z.object({ resumen: text(1000), trabajo: text(200).optional() }),
    fromOwner: true,
  },
  revision_marca: {
    about: 'Pedir que se revise una pieza o un texto contra la marca y las reglas (precios, promesas, tono) antes de usarlo.',
    payload: z.object({ que: text(200), texto: text(3000), producto_id: Id.optional(), contexto: text(600).optional(), pieza_ids: z.array(Id).max(12).optional() }),
    result: z.object({ dictamen: z.enum(['aprobado', 'cambios', 'bloquear']), motivos: list(8, 300).default([]) }),
    fromOwner: true,
  },
  pieza_lista: {
    about: 'Una pieza aprobada por marca, lista para que Campaña, Orgánico o el Probador de creativos la usen.',
    payload: z.object({
      que: text(200), texto: text(3000), producto_id: Id.optional(), trabajo: text(200).optional(),
      /** Las piezas terminadas (ids de ver_contenido → piezas): Campaña usa una como pieza_id del anuncio. */
      pieza_ids: z.array(Id).min(1).max(12).optional(),
    }),
    result: z.object({ resumen: text(1000) }),
  },
  variantes: {
    about: 'Del Probador de creativos a Campaña: 2 o 3 variantes de una pieza aprobada para armarlas como borradores y compararlas (cambia una sola cosa entre ellas).',
    payload: z.object({
      prueba: text(200),
      producto_id: Id.optional(),
      /** Qué cambia entre las variantes (una sola variable: foto, gancho, texto, llamada a la acción…). */
      variable: text(120),
      variantes: z.array(z.object({ nombre: text(60), texto: text(3000), cambio: text(300), pieza_id: Id.optional() }).strict()).min(2).max(3),
      metrica: z.enum(['costo_por_chat', 'costo_por_venta']),
      /** Días mínimos corriendo y chats mínimos por variante antes de declarar ganadora. */
      dias_minimos: z.number().int().min(1).max(30).default(3),
      chats_minimos: z.number().int().min(1).max(1000).default(10),
    }).strict(),
    result: z.object({ resumen: text(1000), borradores: list(3, 200).default([]) }),
  },
  ganadora: {
    about: 'Del Probador de creativos al Estratega: qué variante ganó, por qué y con qué cifras (del revisor de campañas).',
    payload: z.object({
      prueba: text(200),
      ganadora: text(120),
      perdedoras: list(2, 120).default([]),
      motivo: text(600),
      cifras: list(8, 200).min(1),
      /** Los borradores de la ganadora y de las perdedoras: con ellos el Auditor mide si la ganadora siguió ganando. */
      borrador_ganadora: Id.optional(),
      borradores_perdedores: z.array(Id).max(2).default([]),
      metrica: z.enum(['costo_por_chat', 'costo_por_venta']).default('costo_por_chat'),
    }).strict(),
    result: z.object({ resumen: text(1000) }),
  },
  campana_lista: {
    about: 'Una campaña preparada que espera la aprobación del dueño (nunca se lanza ni gasta sola). Le llega en el resumen diario del Jefe.',
    payload: z.object({ resumen: text(1000), presupuesto_diario: z.number().min(0).max(100000).optional(), pendiente_de_aprobar: list(10, 300).default([]) }),
    toOwner: true,
  },
  resultados_anuncios: {
    about: 'Del Auditor: las decisiones del revisor de campañas de las últimas 24 horas con sus cifras reales (chats, ventas, costo) y las ventas que llegaron de cada anuncio.',
    payload: z.object({
      periodo: text(60),
      decisiones: z.array(z.object({
        anuncio: text(200),
        borrador_id: Id,
        veredicto: z.enum(['esperar', 'seguir', 'vigilar', 'pausar', 'escalar', 'revisar']),
        regla: text(40),
        gasto: Money,
        chats: z.number().int().min(0),
        ventas: z.number().int().min(0),
        costo_por_chat: Money.nullable(),
        costo_por_venta: Money.nullable(),
        moneda: z.string().max(3),
      }).strict()).max(20),
      ventas_registradas: z.number().int().min(0).default(0),
    }).strict(),
    result: z.object({ resumen: text(1000) }),
  },
  venta: {
    about: 'Del Vendedor al Auditor: una venta cerrada (tarjeta del embudo en una columna «ganado») con el anuncio del que vino el chat.',
    payload: z.object({
      venta_id: Id,
      conversacion_id: Id,
      tarjeta_id: z.string().regex(/^\d{1,18}$/),
      valor: Money,
      moneda: z.string().max(3),
      ganada_en: z.string().datetime({ offset: true }),
      anuncio_id: AdId.nullable(),
      borrador_id: Id.nullable(),
      anuncio: z.string().max(200).nullable(),
    }).strict(),
    result: z.object({ registrada: z.boolean(), resumen: text(1000) }),
  },
  interesado_sin_cierre: {
    about: 'Del Vendedor a Seguimiento: alguien que mostró interés (avanzó en el embudo o pidió cotización) y dejó de contestar sin comprar.',
    payload: z.object({
      conversacion_id: Id,
      tarjeta_id: z.string().regex(/^\d{1,18}$/),
      etapa: text(120),
      dias_sin_movimiento: z.number().int().min(0).max(365),
      valor: Money.optional(),
      moneda: z.string().max(3).optional(),
      anuncio_id: AdId.nullable().default(null),
    }).strict(),
    result: z.object({ resumen: text(1000) }),
  },
  calificacion_chats: {
    about: 'De Calidad de chats al Entrenador: cuántas conversaciones calificó con la rúbrica, el promedio y los errores que más se repiten.',
    payload: z.object({
      periodo: text(60),
      conversaciones: z.number().int().min(1).max(500),
      promedio: z.number().min(0).max(100),
      reprobadas: z.number().int().min(0).max(500),
      errores: list(8, 300).default([]),
      /** Cada conversación calificada (solo su id y su nota): con esto se mide si la nota coincidió con cómo terminó el chat. */
      calificadas: z.array(z.object({
        conversacion_id: Id,
        calificacion: z.number().min(0).max(100),
        reprobada: z.boolean().default(false),
      }).strict()).max(50).default([]),
    }).strict(),
    result: z.object({ resumen: text(1000) }),
  },
  hallazgo: {
    about: 'Algo que alguien del equipo encontró y otro debe saber o atender (con las cifras que lo muestran). Al dueño le llega en el resumen diario, salvo que sea urgente (urgencia).',
    payload: z.object({
      hallazgo: text(600), evidencia: list(8, 300).default([]), sugerencia: text(400).optional(),
      /** Solo si es uno de los casos urgentes (URGENT): al dueño le llega en el momento. */
      urgencia: z.enum(AGENT_URGENT_KINDS).optional(),
    }),
    result: z.object({ resumen: text(1000) }),
    toOwner: true,
  },
  reporte: {
    about: 'El reporte del lunes para el dueño (lo hace el Jefe): qué pasó, con cifras reales del negocio, y qué se recomienda.',
    payload: z.object({ periodo: text(60), resumen: text(2000), cifras: list(12, 200).default([]), recomendaciones: list(6, 300).default([]) }),
    toOwner: true,
  },
  aviso: {
    about: 'Aviso del sistema: una tarea que mandaste falló o caducó, o (estado done) el Revisor de marca ya dictaminó un texto que mandaste en tu revisión de horario.',
    payload: z.object({
      tarea_id: Id, estado: z.enum(['failed', 'expired', 'cancelled', 'done']), titulo: text(200), motivo: text(500).optional(),
      /** Solo con «done»: el dictamen y el texto que se revisó, para seguir con ese mismo texto. */
      dictamen: z.enum(['aprobado', 'cambios', 'bloquear']).optional(), motivos: list(8, 300).optional(),
      que: text(200).optional(), texto: text(3000).optional(), producto_id: Id.optional(), pieza_ids: z.array(Id).max(12).optional(),
    }),
    systemOnly: true,
  },
  pieza_terminada: {
    about: 'Aviso del sistema: el motor creativo terminó (o no pudo terminar) un trabajo que pediste y el dueño aprobó. Trae las piezas listas y el encargo original.',
    payload: z.object({
      trabajo_id: Id,
      tipo: text(40),
      estado: z.enum(['done', 'error', 'canceled']),
      piezas: z.array(z.object({ id: Id, tipo: text(20), formato: z.string().max(80), red: z.string().max(40), por_confirmar: z.boolean().optional() })).max(20).default([]),
      error: text(500).optional(),
      encargo: z.record(z.string(), z.unknown()).optional(),
    }),
    systemOnly: true,
  },
};

export const isTaskKind = (k: string): k is TaskKind => (TASK_KINDS as readonly string[]).includes(k);

/** Revisa lo que dice la tarea contra datos reales de la cuenta (un agente no puede pedir piezas de productos inventados). */
export async function checkPayload(accountId: string, kind: TaskKind, payload: Record<string, unknown>): Promise<string | null> {
  const productId = typeof payload.producto_id === 'string' ? payload.producto_id : null;
  if (productId && (kind === 'brief_creativo' || kind === 'revision_marca' || kind === 'pieza_lista' || kind === 'variantes')) {
    const found = await queryOne(`SELECT 1 FROM creative_products WHERE id = $1 AND account_id = $2`, [productId, accountId]);
    if (!found) return 'Ese producto_id no existe en el catálogo de Contenido de este negocio (usa ver_contenido para ver los productos).';
  }
  const rawPieces = kind === 'pieza_lista' || kind === 'revision_marca'
    ? (Array.isArray(payload.pieza_ids) ? payload.pieza_ids : [])
    : kind === 'variantes' && Array.isArray(payload.variantes)
      ? (payload.variantes as { pieza_id?: unknown }[]).map((v) => v?.pieza_id)
      : [];
  const pieceIds = [...new Set(rawPieces.filter((id): id is string => typeof id === 'string'))];
  if (pieceIds.length) {
    const found = await query<{ meta: unknown }>(`SELECT meta FROM creative_assets WHERE id = ANY($1::uuid[]) AND account_id = $2`, [pieceIds, accountId]);
    if (found.length !== pieceIds.length) return 'Alguna de esas piezas no existe en Contenido o Publicidad de este negocio (usa ver_contenido o ver_anuncios_whatsapp para ver los ids reales).';
    if (found.some((p) => fidelityHold(p.meta))) return 'Alguna de esas piezas espera a que el dueño la compare con la foto real y la confirme en el panel. No la pases todavía: te llega otra pieza_terminada cuando la confirme.';
  }
  // Lo que viene de las reglas también se revisa: la venta, la conversación y el anuncio son de esta cuenta.
  if (kind === 'venta' || kind === 'interesado_sin_cierre') {
    const conv = await queryOne(`SELECT 1 FROM conversations WHERE id = $1 AND account_id = $2`, [payload.conversacion_id, accountId]);
    if (!conv) return 'Esa conversación no existe en este negocio.';
  }
  if (kind === 'venta') {
    const sale = await queryOne(`SELECT 1 FROM team_sales WHERE id = $1 AND account_id = $2`, [payload.venta_id, accountId]);
    if (!sale) return 'Esa venta no está registrada en este negocio.';
  }
  if (kind === 'calificacion_chats' && Array.isArray(payload.calificadas) && payload.calificadas.length) {
    const convs = [...new Set((payload.calificadas as { conversacion_id: string }[]).map((c) => c.conversacion_id))];
    const n = (await queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM conversations WHERE id = ANY($1::uuid[]) AND account_id = $2`, [convs, accountId]))?.n ?? 0;
    if (n !== convs.length) return 'Alguna de esas conversaciones no existe en este negocio.';
  }
  const drafts = kind === 'venta' ? [payload.borrador_id]
    : kind === 'resultados_anuncios' ? (payload.decisiones as { borrador_id: string }[]).map((d) => d.borrador_id)
      : kind === 'ganadora' ? [payload.borrador_ganadora, ...((payload.borradores_perdedores as string[] | undefined) ?? [])] : [];
  const ids = [...new Set(drafts.filter((d): d is string => typeof d === 'string'))];
  if (ids.length) {
    const n = (await queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM ad_whatsapp_drafts WHERE id = ANY($1::uuid[]) AND account_id = $2`, [ids, accountId]))?.n ?? 0;
    if (n !== ids.length) return 'Ese anuncio no existe en este negocio.';
  }
  return null;
}

/** Errores de zod en una línea corta. */
export const issues = (e: z.ZodError) => e.issues.slice(0, 6).map((i) => `${i.path.join('.') || 'datos'}: ${i.message}`).join('; ');
