/**
 * El encargo llega completo al motor creativo: cuando un agente pide contenido (pedir_contenido) por una tarea que trae
 * lo que pidió el dueño, sus palabras van primero en el `brief` y su estilo visual se respeta, aunque el agente los haya
 * resumido u olvidado. Se completa antes de la propuesta: el dueño aprueba justo lo que se va a mandar.
 */
import { JobInput } from '../creative/jobs.js';
import { BRIEF_MAX } from '../creative/service.js';
import { normalize } from '../engine/text.js';

interface OrderTask { kind: string; payload: Record<string, unknown> }
interface ContentArgs { tipo: string; producto_id?: string; opciones: Record<string, unknown> }

/** ¿Este tipo de trabajo tiene esa opción? Las opciones son estrictas: una de más rechaza el pedido. */
function accepts(kind: string, option: string): boolean {
  const input = JobInput.options.find((o) => o.shape.kind.value === kind);
  if (!input) return false;
  let options: any = input.shape.options;
  while (options && !options.shape && typeof options.unwrap === 'function') options = options.unwrap();
  return !!options?.shape && option in options.shape;
}

/** Lo que pidió el dueño en la tarea: el brief creativo o, si el motor ya contestó, el encargo que la originó. */
function orderOf(task: OrderTask): Record<string, unknown> | null {
  if (task.kind === 'brief_creativo') return task.payload;
  if (task.kind !== 'pieza_terminada') return null;
  // Cada reintento guarda como encargo el aviso anterior completo: el original es el de más adentro.
  let order: Record<string, unknown> | null = null;
  for (let next = task.payload.encargo; next && typeof next === 'object'; next = (next as Record<string, unknown>).encargo) order = next as Record<string, unknown>;
  return order;
}

export function completeOrder<T>(tool: string, args: T, task: OrderTask | null | undefined): T {
  if (tool !== 'pedir_contenido' || !task) return args;
  const a = args as ContentArgs;
  const order = orderOf(task);
  // Otro producto que el del encargo: es otro pedido.
  if (!order || (order.producto_id && a.producto_id && order.producto_id !== a.producto_id)) return args;
  const asked = typeof order.pedido === 'string' ? order.pedido.trim() : '';
  const style = typeof order.estilo_visual === 'string' ? order.estilo_visual : '';
  const brief = typeof a.opciones.brief === 'string' ? a.opciones.brief.trim() : '';
  const opciones = {
    ...a.opciones,
    ...(asked && accepts(a.tipo, 'brief') && !normalize(brief).includes(normalize(asked)) ? { brief: [asked, brief].filter(Boolean).join('\n').slice(0, BRIEF_MAX).trim() } : {}),
    ...(style && accepts(a.tipo, 'estilo_visual') ? { estilo_visual: style } : {}),
  };
  return { ...a, opciones } as T;
}
