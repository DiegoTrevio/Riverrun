/**
 * Registro de herramientas del Copiloto. Cada herramienta declara su esquema (de ahí sale el JSON Schema que ve el
 * modelo), quién la puede usar, su riesgo según los argumentos, la vista previa que se muestra al confirmar y cómo se
 * ejecuta (siempre por las rutas del panel, con `ctx.call`).
 */
import { z } from 'zod';
import type { ToolSpec } from '../ai/provider.js';
import type { User } from '../types.js';
import type { Caller } from './executor.js';
import type { Link, Page, Preview, UndoRecipe } from './store.js';
import type { CopilotFile } from './files.js';

export type Area = 'cuenta' | 'agente' | 'automatizacion' | 'contactos' | 'conversaciones' | 'agenda' | 'oportunidades' | 'cobros' | 'cotizaciones' | 'datos'
  | 'inventario' | 'contenido' | 'publicaciones';
/** `code`: se confirma escribiendo el código de verificación en la tarjeta (las acciones que en el panel lo piden). */
export type Level = 'read' | 'reversible' | 'confirm' | 'code';

/**
 * Paquetes de herramientas: el modelo recibe siempre el núcleo (`base`) y, además, solo los paquetes que hacen falta (el
 * de la página abierta, los que ya usó en la conversación y los que pide con `usar_herramientas`). Así el catálogo puede
 * crecer sin que cada paso de cada pedido mande todas las herramientas. El orden de esta lista es el orden en que se
 * mandan: no depende de cuándo se cargó cada paquete, así el inicio de la petición se aprovecha de la caché.
 */
export const PACKS = [
  { id: 'base', resumen: 'Lo de siempre: la cuenta, buscar y ver contactos y conversaciones, editar un contacto, etiquetar' },
  { id: 'conversaciones', resumen: 'Atender conversaciones: tomar, asignar, cerrar, enviar mensajes y fotos, secuencias de una conversación' },
  { id: 'contactos', resumen: 'Contactos: tareas, dar de baja, etiquetas en uso' },
  { id: 'agenda', resumen: 'Agenda: horarios libres y citas (crear, mover, cancelar)' },
  { id: 'oportunidades', resumen: 'Embudos de oportunidades: ver y mover tarjetas' },
  { id: 'cobros', resumen: 'Cobros a clientes: crear, editar, marcar pagados, recordar' },
  { id: 'cotizaciones', resumen: 'Cotizaciones y lista de precios; armar el cotizador de un agente desde sus productos, precios y reglas, y probarlo' },
  { id: 'agente', resumen: 'Configurar un agente: instrucciones, trato y reglas, preguntas en orden, objetivo y etapas, cuándo responde, mensajes fijos y guardados, cotizaciones, modelo, encender o apagar' },
  { id: 'agentes', resumen: 'Crear, duplicar o borrar agentes; versiones; probarlo como cliente; pruebas automáticas' },
  { id: 'conocimiento', resumen: 'Lo que sabe el agente: conocimiento, importar de una página o un archivo, fotos y archivos que manda' },
  { id: 'canales', resumen: 'Canales del agente: ver su conexión, asignar, encender o apagar, chat para la web, WhatsApp' },
  { id: 'automatizacion', resumen: 'Automatizar: flujos de mensajes, reglas y secuencias' },
  { id: 'campanas', resumen: 'Campañas masivas: crear, lanzar, cancelar' },
  { id: 'cuenta', resumen: 'Ajustes del negocio: horario y días festivos' },
  { id: 'datos', resumen: 'Estadísticas y panorama del negocio (qué no cuadra, qué falta aprobar)' },
  { id: 'inventario', resumen: 'Inventario de unidades (casas, autos, piezas): ver qué hay, apartar, marcar vendida, cambiar precio o ubicación' },
  { id: 'contenido', resumen: 'Diseños, fotos, videos y anuncios del motor creativo: ver productos, trabajos y piezas; pedir uno nuevo (con costo)' },
  { id: 'publicaciones', resumen: 'Publicaciones en redes: ver el calendario, preparar borradores y publicar o programar' },
] as const;
export type Pack = (typeof PACKS)[number]['id'];
export const PACK_IDS = PACKS.map((p) => p.id) as Pack[];

/** Paquete de cada área cuando la herramienta no dice otro. */
const AREA_PACK: Record<Area, Pack> = {
  cuenta: 'cuenta', agente: 'agente', automatizacion: 'automatizacion', contactos: 'contactos', conversaciones: 'conversaciones',
  agenda: 'agenda', oportunidades: 'oportunidades', cobros: 'cobros', cotizaciones: 'cotizaciones', datos: 'datos',
  inventario: 'inventario', contenido: 'contenido', publicaciones: 'publicaciones',
};

export const packOf = (def: Pick<ToolDef, 'pack' | 'area'>): Pack => def.pack ?? AREA_PACK[def.area];
export interface RiskInfo { level: Level; reasons: string[] }
export interface Target { kind: string; id: string }

/** Lo que tiene a mano una herramienta mientras corre. */
export interface Ctx {
  user: User;
  accountId: string;
  timezone: string;
  call: Caller;
  page: Page;
  threadId: string;
  turnId: string;
  /** Registros que este turno puede cambiar sin confirmación aunque haya leído texto de clientes. */
  scope: Set<string>;
  tainted: boolean;
  /** Al confirmar: la propuesta que la persona vio (su `meta` dice cómo estaba el registro entonces). */
  proposal?: Preview;
  /** Paquetes de herramientas cargados en este pedido. */
  packs?: Set<Pack>;
  /** Carga paquetes en este pedido; devuelve los nombres de las herramientas que quedaron disponibles. */
  loadPacks?: (packs: Pack[]) => string[];
  /** «Confirmar y seguir»: anota lo que falta para cuando se confirme lo propuesto; false si no hay nada por confirmar. */
  planContinuation?: (faltan: string) => Promise<boolean>;
  /** Archivos vigentes adjuntos a esta conversación (las herramientas los leen con `fileForTool`). */
  files?: Map<string, CopilotFile>;
}

export interface ExecResult {
  /** Lo que vuelve al modelo (se recorta antes de mandarlo). */
  data: unknown;
  /** Qué pasó, en una frase («Etiqueté a Ana López como VIP»). */
  title?: string;
  links?: Link[];
  before?: unknown;
  after?: unknown;
  undo?: UndoRecipe | null;
  /** Contactos que tocó (privacidad y alcance). */
  contactIds?: string[];
  /** La respuesta trae texto escrito por clientes. */
  untrusted?: boolean;
  /** Registros que leyó (el alcance de lo que se puede cambiar después). */
  read?: Target[];
  /** Lo que muestra la tarjeta de lo hecho (p. ej. el antes y el después de unas instrucciones). */
  preview?: Preview;
}

export interface ToolDef<A = any> {
  name: string;
  area: Area;
  /** Paquete en el que va (por omisión, el de su área; `base` = siempre presente). */
  pack?: Pack;
  /** Herramienta del propio Copiloto (cargar paquetes…): no deja acción en la conversación. */
  meta?: true;
  /** Roles que la pueden usar (el superadmin puede lo que el administrador). */
  roles: ('admin' | 'agent')[];
  description: string;
  schema: z.ZodType<A>;
  /** Esquema más corto para el modelo cuando el completo repite el de otra herramienta (el servidor valida con `schema`). */
  modelSchema?: z.ZodType;
  /** Texto del paso mientras corre («Buscando contactos…»). */
  label: (args: A) => string;
  risk: (args: A, ctx: Ctx) => Level | RiskInfo | Promise<Level | RiskInfo>;
  /** Vista previa armada por el servidor: la tarjeta de confirmación y el título de la acción. */
  preview?: (args: A, ctx: Ctx) => Preview | Promise<Preview>;
  /** Registros que cambia (para el alcance cuando el turno leyó texto de clientes). */
  targets?: (args: A, ctx: Ctx) => Target[] | Promise<Target[]>;
  /** Eventos de automatización que dispara el cambio (para saber si una regla mandará mensajes). */
  events?: (args: A, ctx: Ctx) => TriggerHint[] | Promise<TriggerHint[]>;
  execute: (args: A, ctx: Ctx) => Promise<ExecResult>;
  /** Deshacer especial (cuando no basta con repetir pasos guardados). */
  undo?: (params: any, ctx: Ctx) => Promise<void>;
  /** Disponible solo si se cumple (p. ej. cobros activados). */
  available?: () => boolean;
  /**
   * Rutas («MÉTODO /ruta/:param») que una propuesta `code` de esta herramienta puede abrir al confirmarse con el código
   * (permiso de un uso, `identity/copilot-grant.ts`). Sin esto, una propuesta `code` no abre ninguna ruta delicada.
   */
  grants?: string[];
  /**
   * También abre esas rutas al aprobar una propuesta `confirm` (no solo `code`). Para herramientas que bajan a `confirm`
   * cuando la cuenta no usa verificación en dos pasos (pedir_contenido): la persona aprueba la tarjeta viendo el costo,
   * igual que en el panel, y el permiso sigue siendo de un uso y solo para esa propuesta.
   */
  grantOnConfirm?: boolean;
  /** Cuántas peticiones a esas rutas hace al ejecutarse (por omisión, 1). */
  grantUses?: number;
}

/** Un evento que dispararía un cambio: el tipo de disparador de las reglas y su valor (etiqueta, campo, etapa…). */
export interface TriggerHint { type: string; value?: string }

export function defineTool<A>(t: ToolDef<A>): ToolDef<A> {
  return t;
}

export function riskInfo(r: Level | RiskInfo): RiskInfo {
  return typeof r === 'string' ? { level: r, reasons: [] } : r;
}

/** ¿Puede este usuario usar la herramienta? */
export function allowed(def: ToolDef, user: User): boolean {
  if (def.available && !def.available()) return false;
  if (user.role === 'superadmin' || user.role === 'admin') return def.roles.includes('admin');
  return def.roles.includes('agent');
}

/** Palabras del JSON Schema cuyo valor es un mapa de nombre → esquema: sus claves son nombres de campos, no palabras. */
const MAPS = new Set(['properties', 'patternProperties', 'definitions', '$defs']);

/**
 * JSON Schema limpio y corto para el modelo (va en cada paso de cada pedido): sin `$schema`, sin el regex largo de los
 * uuid, sin topes de enteros enormes, sin valores por omisión adentro (los pone zod al validar; los de los argumentos de
 * arriba sí van, porque dicen qué pasa si el modelo no los manda, como «avisar al cliente»), sin `type` junto a un `const`
 * y sin `additionalProperties` adentro (zod quita los campos de más; solo el objeto de arriba lo dice).
 */
function clean(node: any): any {
  if (Array.isArray(node)) return node.map(clean);
  if (!node || typeof node !== 'object') return node;
  const out: any = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === '$schema' || k === 'default') continue;
    if (k === 'pattern' && node.format === 'uuid') continue;
    if (k === 'type' && node.const !== undefined) continue;
    if (k === 'additionalProperties' && (v === false || (v && typeof v === 'object' && !Object.keys(v).length))) continue;
    if ((k === 'maximum' && v === Number.MAX_SAFE_INTEGER) || (k === 'minimum' && v === Number.MIN_SAFE_INTEGER)) continue;
    out[k] = MAPS.has(k) && v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([name, s]) => [name, clean(s)])) : clean(v);
  }
  return out;
}

const specs = new WeakMap<ToolDef, ToolSpec>();

export function toolSpec(def: ToolDef): ToolSpec {
  const known = specs.get(def);
  if (known) return known;
  const full: any = z.toJSONSchema(def.modelSchema ?? def.schema, { target: 'draft-7', io: 'input' });
  const schema = clean(full);
  for (const [k, v] of Object.entries<any>(full.properties ?? {})) if (v && 'default' in v) schema.properties[k].default = v.default;
  if (schema.additionalProperties === undefined) schema.additionalProperties = false;
  const spec = { name: def.name, description: def.description, parameters: schema };
  specs.set(def, spec);
  return spec;
}
