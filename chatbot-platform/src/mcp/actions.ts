/**
 * Cambios que pide un asistente externo por MCP (etapa 2). Usan las mismas piezas que el Copiloto: el riesgo de cada
 * herramienta (`assessRisk`), las acciones con «Deshacer» y las propuestas con su tarjeta de confirmar. Todo queda en un
 * hilo del Copiloto de la persona dueña de la llave («Grok Bot (asistente de IA)»), donde ve lo hecho y aprueba lo
 * pendiente. Un asistente externo nunca confirma: solo una persona en el panel.
 *
 * Autonomía de la llave:
 *  - `approve`: todo lo que cambia algo queda pendiente de aprobación.
 *  - `reversible`: lo que se puede deshacer se aplica al momento (con «Deshacer»), salvo que active reglas que mandan
 *    algo hacia afuera o que la llave haya leído texto de clientes en los últimos minutos (`tainted_until`): entonces,
 *    como en el Copiloto, la configuración y los registros que no se nombraron se aprueban. Lo demás queda pendiente.
 * Su IA (pruebas, instrucciones, flujos) cuenta para el tope del día del Copiloto de la cuenta.
 * Lo que manda mensajes, cobra, publica o borra ya es `confirm` (o `code`) en el Copiloto, así que siempre se aprueba.
 */
import { query, queryOne } from '../db.js';
import { config } from '../config.js';
import { logEvent } from '../logs.js';
import { notifyUsers } from '../automation/store.js';
import { trackSubSpend, type SubSpend } from '../ai/sub-spend.js';
import { limited } from '../identity/rate-limit.js';
import { budgetTight } from '../copilot/allowance.js';
import { makeCaller, ToolError, type Inject } from '../copilot/executor.js';
import type { Ctx, RiskInfo, ToolDef } from '../copilot/registry.js';
import { assessRisk } from '../copilot/risk.js';
import { genericPreview } from '../copilot/runner.js';
import * as cs from '../copilot/store.js';
import type { User } from '../types.js';
import type { McpKey } from './keys.js';

/** Lo que espera una propuesta de un asistente externo (la persona puede tardar más que en el Copiloto). */
export const MCP_PROPOSAL_HOURS = 24;
/** Propuestas pendientes por llave: más que esto suele ser un asistente en bucle. */
export const MCP_MAX_PENDING = 20;
/** Propuestas nuevas por llave y hora (también acota los avisos a la persona). */
export const MCP_PROPOSALS_PER_HOUR = 30;

const isTainted = (key: McpKey) => !!key.tainted_until && new Date(key.tainted_until).getTime() > Date.now();

/** Por qué no puede correr algo que gasta IA ahora (tope del día del Copiloto o presupuesto por acabarse), o null. */
async function spendBlocked(key: McpKey): Promise<string | null> {
  const dayCap = config.copilot.accountUsdPerDay;
  if (dayCap > 0 && (await cs.recentTurns(key.user_id, key.account_id)).account_day_usd >= dayCap) return 'La cuenta llegó al tope de gasto de IA del Copiloto de las últimas 24 horas; intenta más tarde.';
  if (await budgetTight(key.account_id)) return 'El presupuesto de IA de la cuenta está por acabarse: los cambios se pausan para no dejar sin IA al agente que atiende a los clientes.';
  return null;
}

export interface ChangeOutcome { text: string; isError: boolean; code?: string }

const json = (value: unknown) => JSON.stringify(value);
const fail = (code: string, mensaje: string): ChangeOutcome => ({ text: json({ error: code, mensaje }), isError: true, code });

/** Hilo del Copiloto de la llave: el que ya tiene, o uno nuevo con el nombre de la llave. */
export async function threadForKey(key: McpKey): Promise<cs.Thread> {
  if (key.thread_id) {
    const own = await cs.ownThread(key.thread_id, key.user_id, key.account_id);
    if (own) return own;
  }
  const thread = await cs.createThread(key.account_id, key.user_id, `${key.name} (asistente de IA)`);
  // Si dos peticiones lo crean a la vez, se queda el que se anotó primero (el otro queda vacío; no se borra por si la
  // otra petición ya escribió en él).
  const kept = await queryOne<{ thread_id: string }>(
    `UPDATE mcp_keys SET thread_id = CASE WHEN thread_id IS NULL OR thread_id = $3 THEN $2 ELSE thread_id END WHERE id = $1 RETURNING thread_id`,
    [key.id, thread.id, key.thread_id],
  );
  const id = kept?.thread_id ?? thread.id;
  key.thread_id = id;
  return id === thread.id ? thread : (await cs.ownThread(id, key.user_id, key.account_id)) ?? thread;
}

/** Un turno ya terminado para cada cambio: no choca con un pedido del Copiloto que la persona tenga en curso. */
async function turnFor(thread: cs.Thread, key: McpKey): Promise<cs.Turn> {
  return (await queryOne<cs.Turn>(
    `INSERT INTO copilot_turns (thread_id, account_id, user_id, model, origin, status, finished_at, tainted)
     VALUES ($1, $2, $3, $4, 'mcp', 'done', now(), true) RETURNING *`,
    // Siempre contaminado: lo que pide un asistente externo puede venir de texto de clientes, y si la persona sigue
    // escribiendo en ese hilo, el Copiloto lo trata así.
    [thread.id, thread.account_id, thread.user_id, `mcp:${key.name}`.slice(0, 120)],
  ))!;
}

/** El riesgo según la autonomía de la llave: con `approve`, lo reversible también se aprueba. */
export function riskForKey(risk: RiskInfo, key: Pick<McpKey, 'autonomy'>): RiskInfo {
  if (key.autonomy === 'approve' && risk.level === 'reversible') {
    return { level: 'confirm', reasons: [...risk.reasons, 'Esta conexión pide aprobación para todos sus cambios.'] };
  }
  return risk;
}

export async function runChange(o: {
  inject: Inject; key: McpKey; user: User; cookie: string; ip: string; timezone: string; def: ToolDef; args: unknown;
}): Promise<ChangeOutcome> {
  const { key, user, def, args } = o;
  if (key.autonomy === 'read') return fail('sin_permiso', 'Esta llave es de solo consulta.');
  const thread = await threadForKey(key);
  const turn = await turnFor(thread, key);
  const label = def.label(args);
  await cs.addMessage({ thread_id: thread.id, turn_id: turn.id, role: 'event', content: `«${key.name}» pidió: ${label}` });
  const caller = (actionId?: string) => makeCaller({ inject: o.inject, cookie: o.cookie, accountId: key.account_id, superadmin: user.role === 'superadmin', ip: o.ip, actionId, userAgent: 'riverrun-mcp' });
  const ctx: Ctx = {
    user, accountId: key.account_id, timezone: o.timezone, page: {}, threadId: thread.id, turnId: turn.id, scope: new Set(),
    // Con `reversible`, lo reversible se aplica solo mientras la llave no haya leído texto de clientes hace poco.
    tainted: key.autonomy !== 'reversible' || isTainted(key), files: new Map(), call: caller(),
  };
  let risk: RiskInfo;
  try {
    risk = riskForKey(await assessRisk(def, args, ctx), key);
  } catch (e) {
    return fail('no_disponible', e instanceof ToolError ? e.message : 'No se pudo revisar esta acción.');
  }
  const who = `Asistente de IA «${key.name}» (${user.email})`;
  // Lo que corre al momento puede gastar IA: respeta el tope del día del Copiloto y el presupuesto de la cuenta.
  const spend = async <T>(fn: () => Promise<T>): Promise<T> => {
    const sub: SubSpend = { usd: 0, calls: 0 };
    try {
      return await trackSubSpend(sub, fn);
    } finally {
      if (sub.usd > 0) await cs.addSubCost(turn.id, sub.usd).catch(() => undefined);
    }
  };
  if (risk.level === 'read' || risk.level === 'reversible') {
    const blocked = await spendBlocked(key);
    if (blocked) return fail('limite', blocked);
  }

  // Pruebas y simulaciones: no cambian nada, pero pueden llamar con POST y gastar IA (por eso no son de solo consulta).
  if (risk.level === 'read') {
    const r = await spend(() => def.execute(args, ctx));
    await cs.insertAction({ thread_id: thread.id, turn_id: turn.id, account_id: key.account_id, user_id: user.id, tool: def.name, args: args as Record<string, unknown>, risk: 'read', status: 'done', title: r.title ?? label, links: r.links ?? [], contact_ids: r.contactIds ?? [], executed_at: new Date() });
    return { text: json({ estado: 'hecho', resumen: r.title ?? label, resultado: r.data }), isError: false };
  }

  if (risk.level === 'reversible') {
    const action = await cs.insertAction({ thread_id: thread.id, turn_id: turn.id, account_id: key.account_id, user_id: user.id, tool: def.name, args: args as Record<string, unknown>, risk: 'reversible', risk_reasons: risk.reasons, status: 'executing', title: label });
    try {
      const r = await cs.withLease(action.id, () => spend(() => def.execute(args, { ...ctx, call: caller(action.id) })));
      const title = r.title ?? label;
      await cs.updateAction(action.id, {
        status: 'done', title, result: r.data ?? null, links: r.links ?? [], before: r.before ?? null, after: r.after ?? null, undo: r.undo ?? null,
        undo_until: r.undo ? new Date(Date.now() + config.copilot.undoDays * 86400_000) : null, contact_ids: r.contactIds ?? [], executed_at: new Date(),
        ...(r.preview ? { preview: r.preview } : {}),
      });
      await cs.touchThread(thread.id);
      await logEvent({ level: 'info', source: 'copilot', message: `${who}: ${title}`, accountId: key.account_id, details: { copilot_action_id: action.id, tool: def.name, mcp_key_id: key.id, risk: 'reversible' } }).catch(() => undefined);
      return {
        text: json({ estado: 'hecho', accion: `A${action.id.slice(0, 8)}`, resumen: title, resultado: r.data, ...(r.undo ? { nota: 'La persona lo puede deshacer en Riverrun.' } : {}) }),
        isError: false,
      };
    } catch (e) {
      await cs.updateAction(action.id, { status: 'failed', error: e instanceof ToolError ? e.message : 'La acción falló en el servidor.' });
      throw e;
    }
  }

  // Confirmar (o confirmar con código): queda la propuesta en el hilo; solo una persona la confirma en el panel.
  const withCode = risk.level === 'code';
  if (withCode && !config.copilot.codeActions) return fail('sin_permiso', 'Esta acción la tiene que hacer una persona desde el panel de Riverrun.');
  if (await limited(`mcp-proposals:${key.id}`, MCP_PROPOSALS_PER_HOUR, 3600_000)) return fail('limite', 'Esta conexión ya pidió muchas aprobaciones en la última hora. Espera a que la persona las revise.');
  const pending = (await queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM copilot_actions WHERE thread_id = $1 AND status = 'proposed' AND (expires_at IS NULL OR expires_at > now())`, [thread.id]))?.n ?? 0;
  if (pending >= MCP_MAX_PENDING) return fail('limite', `Ya hay ${pending} cambios esperando aprobación de esta conexión. Espera a que la persona los revise.`);
  const preview = def.preview ? await def.preview(args, ctx) : genericPreview(def, args);
  const contactIds = def.targets ? (await def.targets(args, ctx)).filter((t) => t.kind === 'contact').map((t) => t.id) : [];
  const action = await cs.insertAction({
    thread_id: thread.id, turn_id: turn.id, account_id: key.account_id, user_id: user.id, tool: def.name,
    args: args as Record<string, unknown>, args_hash: cs.argsHash(def.name, args, preview), risk: withCode ? 'code' : 'confirm', risk_reasons: risk.reasons,
    status: 'proposed', title: preview.title, preview, contact_ids: contactIds, expires_at: new Date(Date.now() + MCP_PROPOSAL_HOURS * 3600_000),
  });
  if (contactIds.length) await cs.markTurn(turn.id, { contactIds });
  await cs.touchThread(thread.id);
  await notifyUsers(key.account_id, [key.user_id], {
    kind: 'alert',
    title: `«${key.name}» espera tu aprobación`,
    body: `${preview.title}. Revísalo en el Copiloto, en la conversación «${thread.title}».`,
  }).catch((e) => logEvent({ level: 'error', source: 'system', message: `MCP: no se pudo avisar de una aprobación: ${e?.message ?? e}`, accountId: key.account_id }));
  await logEvent({ level: 'info', source: 'copilot', message: `${who} propuso: ${preview.title}`, accountId: key.account_id, details: { copilot_action_id: action.id, tool: def.name, mcp_key_id: key.id, risk: action.risk } }).catch(() => undefined);
  return {
    text: json({
      estado: 'pendiente_de_aprobacion', accion: `A${action.id.slice(0, 8)}`, resumen: preview.title, ...(risk.reasons.length ? { motivo: risk.reasons } : {}),
      nota: `Todavía no se hace: una persona del negocio lo aprueba en Riverrun (Copiloto, conversación «${thread.title}») en las próximas ${MCP_PROPOSAL_HOURS} horas. Consulta ver_aprobaciones para saber si se aprobó.${withCode ? ' Lo confirma con su código de verificación en el panel: nunca le pidas ese código.' : ''}`,
    }),
    isError: false,
  };
}

const STATUS: Record<string, string> = {
  proposed: 'pendiente_de_aprobacion', executing: 'en_curso', done: 'hecho', failed: 'fallo', declined: 'rechazado',
  expired: 'caduco', undoing: 'deshaciendo', undone: 'deshecho', unknown: 'sin_confirmar',
};

/** Lo que pidió esta llave y en qué quedó (para `ver_aprobaciones`). */
export async function keyActions(key: McpKey): Promise<unknown> {
  if (!key.thread_id) return { acciones: [] };
  const rows = await query<{ id: string; tool: string; title: string; status: string; error: string; created_at: Date; expires_at: Date | null; executed_at: Date | null }>(
    `SELECT id, tool, title, status, error, created_at, expires_at, executed_at FROM copilot_actions
      WHERE thread_id = $1 AND risk <> 'read' ORDER BY created_at DESC LIMIT 30`,
    [key.thread_id],
  );
  return {
    acciones: rows.map((r) => {
      const expired = r.status === 'proposed' && r.expires_at && new Date(r.expires_at).getTime() < Date.now();
      return {
        accion: `A${r.id.slice(0, 8)}`, herramienta: r.tool, resumen: r.title, estado: expired ? 'caduco' : STATUS[r.status] ?? r.status,
        pedido: r.created_at, ...(r.executed_at ? { hecho: r.executed_at } : {}), ...(r.error ? { error: r.error } : {}),
      };
    }),
  };
}
