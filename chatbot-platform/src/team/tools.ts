/**
 * Herramientas del equipo: las que usa un agente para trabajar con los demás (pasar y entregar tareas) y para su propia
 * memoria. Se arman para cada turno, atadas al agente y a la tarea que tomó: un agente solo ve su bandeja, solo lee
 * sus notas y solo entrega lo suyo. No son del Copiloto ni de MCP (no están en `COPILOT_TOOLS`).
 */
import { z } from 'zod';
import { defineTool, type ToolDef } from '../copilot/registry.js';
import { ToolError } from '../copilot/executor.js';
import { CATALOG, ROLES, type Role } from './catalog.js';
import { CONTRACTS, TASK_KINDS, issues, type TaskKind } from './contracts.js';
import * as ts from './store.js';

/** Lo que el turno sabe de sí mismo (lo cambian las herramientas: si entregó, qué partes pasó). */
export interface RunState {
  accountId: string;
  role: Role;
  task: ts.TaskRow | null;
  delivered: boolean;
  /** Tareas que pasó en este turno. */
  sent: string[];
  notes: number;
}

const SENDABLE = TASK_KINDS.filter((k) => !CONTRACTS[k].systemOnly) as [TaskKind, ...TaskKind[]];
const TARGETS = [...ROLES, 'dueno'] as [string, ...string[]];
/** Notas que un agente puede guardar por turno. */
const NOTES_PER_RUN = 5;

const brief = (t: ts.TaskRow) => ({
  id: t.id, tipo: t.kind, de: t.from_agent === 'owner' ? 'dueno' : t.from_agent, para: t.to_agent === 'owner' ? 'dueno' : t.to_agent,
  titulo: t.title, estado: t.status, ...(t.result ? { resultado: t.result } : {}), ...(t.error ? { error: t.error } : {}),
});

export function teamTools(run: RunState): ToolDef[] {
  const def = CATALOG[run.role];
  const pasar = defineTool({
    name: 'pasar_tarea',
    area: 'cuenta', meta: true, roles: ['admin'],
    description: 'Pasa una tarea a otro agente del equipo (o al dueño: para = dueno) con los datos de su contrato. Queda en su bandeja; su resultado te llega después en ver_tareas.',
    schema: z.object({
      para: z.enum(TARGETS).describe('Clave del agente que la recibe, o dueno'),
      tipo: z.enum(SENDABLE),
      titulo: z.string().trim().min(1).max(200),
      datos: z.record(z.string(), z.unknown()).default({}).describe('Los campos del contrato de ese tipo'),
    }),
    label: (a) => `Pasando «${a.titulo}» a ${a.para}…`,
    risk: () => 'read',
    async execute(a) {
      try {
        const task = await ts.sendTask({
          accountId: run.accountId, from: run.role, to: a.para === 'dueno' ? 'owner' : (a.para as Role), kind: a.tipo, title: a.titulo,
          payload: a.datos, parentId: run.task?.id ?? null,
        });
        run.sent.push(task.id);
        return { title: `Pasé «${task.title}»`, data: { tarea_id: task.id, estado: task.status === 'done' ? 'entregada_al_dueno' : 'en_bandeja' } };
      } catch (e) {
        if (e instanceof ts.TaskError) throw new ToolError(e.code === 'no_encontrado' ? 'no_encontrado' : e.code, e.message);
        throw e;
      }
    },
  });

  const entregar = defineTool({
    name: 'entregar_tarea',
    area: 'cuenta', meta: true, roles: ['admin'],
    description: 'Entrega la tarea que estás haciendo con su resultado (según su contrato). Hazlo una sola vez, al final; si faltó algo esencial, entrégala diciendo qué falta.',
    schema: z.object({ resultado: z.record(z.string(), z.unknown()).describe('El resultado del contrato de la tarea (p. ej. {"resumen": "…"})') }),
    label: () => 'Entregando la tarea…',
    risk: () => 'read',
    async execute(a) {
      const task = run.task;
      if (!task) throw new ToolError('no_disponible', 'No estás haciendo ninguna tarea (es tu trabajo de horario): no hay nada que entregar.');
      if (run.delivered) throw new ToolError('conflicto', 'Ya entregaste esta tarea.');
      const contract = CONTRACTS[task.kind];
      const schema = contract.result ?? z.object({ resumen: z.string().trim().min(1).max(1000) });
      const parsed = schema.safeParse(a.resultado);
      if (!parsed.success) throw new ToolError('datos_invalidos', `El resultado no cumple el contrato de «${task.kind}»: ${issues(parsed.error)}`);
      const ok = await ts.deliverTask(task, parsed.data as Record<string, unknown>);
      if (!ok) throw new ToolError('conflicto', 'La tarea ya no está a tu cargo (la cancelaron o venció su plazo).');
      run.delivered = true;
      return { title: `Entregué «${task.title}»`, data: { estado: 'entregada' } };
    },
  });

  const guardar = defineTool({
    name: 'guardar_nota',
    area: 'cuenta', meta: true, roles: ['admin'],
    description: 'Guarda una nota corta en tu memoria (solo tú la lees en tus próximos turnos): lo que aprendiste del negocio o lo que debes recordar. Sin datos personales de clientes.',
    schema: z.object({ nota: z.string().trim().min(3).max(500) }),
    label: () => 'Guardando una nota…',
    risk: () => 'read',
    async execute(a) {
      if (run.notes >= NOTES_PER_RUN) throw new ToolError('limite', 'Ya guardaste varias notas en este turno.');
      await ts.addNote(run.accountId, run.role, a.nota);
      run.notes++;
      return { title: 'Guardé una nota', data: { estado: 'guardada' } };
    },
  });

  const verNotas = defineTool({
    name: 'ver_notas',
    area: 'cuenta', meta: true, roles: ['admin'],
    description: 'Lee tus notas guardadas (las más nuevas primero). Solo las tuyas.',
    schema: z.object({ limite: z.number().int().min(1).max(50).default(20) }),
    label: () => 'Leyendo mis notas…',
    risk: () => 'read',
    async execute(a) {
      const notes = await ts.listNotes(run.accountId, run.role, a.limite);
      return { title: `Leí ${notes.length} notas`, data: { notas: notes.map((n) => ({ nota: n.note, fecha: n.created_at })) } };
    },
  });

  const verTareas = defineTool({
    name: 'ver_tareas',
    area: 'cuenta', meta: true, roles: ['admin'],
    description: 'Tu bandeja: las tareas que te llegaron y las que pasaste, con su estado y resultado. Solo las tuyas.',
    schema: z.object({ cuales: z.enum(['recibidas', 'pasadas']).default('pasadas') }),
    label: () => 'Revisando mis tareas…',
    risk: () => 'read',
    async execute(a) {
      const rows = (await ts.listTasks(run.accountId, { role: run.role, limit: 60 }))
        .filter((t) => (a.cuales === 'recibidas' ? t.to_agent === run.role : t.from_agent === run.role))
        .slice(0, 20);
      return { title: `Revisé ${rows.length} tareas`, data: { tareas: rows.map(brief) } };
    },
  });

  const all = [pasar, entregar, guardar, verNotas, verTareas] as ToolDef[];
  return all.filter((t) => def.tools.includes(t.name));
}

/** Lo que el agente debe saber de cada contrato que puede mandar o recibir (va a su prompt). */
export function contractGuide(role: Role): string {
  const def = CATALOG[role];
  const kinds = [...new Set([...def.sends, ...def.accepts])] as TaskKind[];
  const shape = (s: z.ZodType) => JSON.stringify((z.toJSONSchema(s, { io: 'input' }) as any).properties ?? {});
  const lines = kinds.map((k) => {
    const c = CONTRACTS[k];
    const to = ROLES.filter((r) => r !== role && CATALOG[r].kind === 'ia' && CATALOG[r].accepts.includes(k));
    const dest = def.sends.includes(k) ? ` Se manda a: ${[...to, ...(c.toOwner ? ['dueno'] : [])].join(', ') || '—'}.` : '';
    return `- ${k}: ${c.about}${dest} Datos: ${shape(c.payload)}${c.result ? ` Resultado: ${shape(c.result)}` : ''}`;
  });
  return lines.join('\n');
}

export { brief as taskBrief };
