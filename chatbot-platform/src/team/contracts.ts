/**
 * Contratos de la bandeja del equipo: qué tipos de tarea existen, qué lleva cada una (`payload`) y qué devuelve quien la
 * termina (`result`). Un agente solo se entera de lo que le llega por aquí: no lee la ficha ni la memoria de otro. Así
 * cada uno es independiente (se puede apagar, cambiar o reemplazar) y el equipo sigue funcionando: la tarea espera en
 * la bandeja hasta que su agente la tome, caduca o se cancela, y quien la mandó se entera.
 */
import { z } from 'zod';
import { queryOne } from '../db.js';

const text = (max: number) => z.string().trim().min(1).max(max);
const list = (max: number, each: number) => z.array(text(each)).max(max);
const Id = z.string().uuid();

export const TASK_KINDS = ['objetivo', 'plan', 'brief_creativo', 'revision_marca', 'pieza_lista', 'campana_lista', 'hallazgo', 'reporte', 'aviso'] as const;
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
    }),
    result: z.object({ resumen: text(1000), trabajo: text(200).optional() }),
    fromOwner: true,
  },
  revision_marca: {
    about: 'Pedir que se revise una pieza o un texto contra la marca y las reglas (precios, promesas, tono) antes de usarlo.',
    payload: z.object({ que: text(200), texto: text(3000), producto_id: Id.optional(), contexto: text(600).optional() }),
    result: z.object({ dictamen: z.enum(['aprobado', 'cambios', 'bloquear']), motivos: list(8, 300).default([]) }),
    fromOwner: true,
  },
  pieza_lista: {
    about: 'Una pieza aprobada por marca, lista para que Campaña u Orgánico la usen.',
    payload: z.object({ que: text(200), texto: text(3000), producto_id: Id.optional(), trabajo: text(200).optional() }),
    result: z.object({ resumen: text(1000) }),
  },
  campana_lista: {
    about: 'Una campaña preparada que espera la aprobación del dueño (nunca se lanza ni gasta sola).',
    payload: z.object({ resumen: text(1000), presupuesto_diario: z.number().min(0).max(100000).optional(), pendiente_de_aprobar: list(10, 300).default([]) }),
    toOwner: true,
  },
  hallazgo: {
    about: 'Algo que alguien del equipo encontró y otro debe saber o atender (con las cifras que lo muestran).',
    payload: z.object({ hallazgo: text(600), evidencia: list(8, 300).default([]), sugerencia: text(400).optional() }),
    result: z.object({ resumen: text(1000) }),
    toOwner: true,
  },
  reporte: {
    about: 'El reporte para el dueño: qué pasó, con cifras reales del negocio, y qué se recomienda.',
    payload: z.object({ periodo: text(60), resumen: text(2000), cifras: list(12, 200).default([]), recomendaciones: list(6, 300).default([]) }),
    toOwner: true,
  },
  aviso: {
    about: 'Aviso del sistema: una tarea que mandaste falló o caducó.',
    payload: z.object({ tarea_id: Id, estado: z.enum(['failed', 'expired', 'cancelled']), titulo: text(200), motivo: text(500).optional() }),
    systemOnly: true,
  },
};

export const isTaskKind = (k: string): k is TaskKind => (TASK_KINDS as readonly string[]).includes(k);

/** Revisa lo que dice la tarea contra datos reales de la cuenta (un agente no puede pedir piezas de productos inventados). */
export async function checkPayload(accountId: string, kind: TaskKind, payload: Record<string, unknown>): Promise<string | null> {
  const productId = typeof payload.producto_id === 'string' ? payload.producto_id : null;
  if (productId && (kind === 'brief_creativo' || kind === 'revision_marca' || kind === 'pieza_lista')) {
    const found = await queryOne(`SELECT 1 FROM creative_products WHERE id = $1 AND account_id = $2`, [productId, accountId]);
    if (!found) return 'Ese producto_id no existe en el catálogo de Contenido de este negocio (usa ver_contenido para ver los productos).';
  }
  return null;
}

/** Errores de zod en una línea corta. */
export const issues = (e: z.ZodError) => e.issues.slice(0, 6).map((i) => `${i.path.join('.') || 'datos'}: ${i.message}`).join('; ');
