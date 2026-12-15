/**
 * Avisos por webhook para las rutinas de Grok Bot (u otro asistente): cuando la persona resuelve algo que pidió un
 * asistente conectado, o cuando termina un trabajo de Contenido, Riverrun manda el evento a los webhooks de la cuenta
 * que lo eligieron. Así una rutina «al recibir un webhook» sigue sola sin preguntar cada rato (docs/grok-bot.md).
 *
 * Un error aquí nunca detiene lo que lo provocó: queda en la bitácora.
 */
import { config } from '../config.js';
import { queryOne } from '../db.js';
import { dispatchEvent } from '../integrations/webhooks.js';
import { logEvent } from '../logs.js';

interface ResolvedAction { id: string; thread_id: string; account_id: string; tool: string; title: string; status: string; error: string | null }

/** Textos cortos y de una línea: el aviso va a la rutina del asistente, no lleva el detalle completo. */
const brief = (text: string | null | undefined, max: number) => (text ? text.replace(/\s+/g, ' ').trim().slice(0, max) : null);

/** Lo que pidió un asistente por MCP (hilo de su llave) y la persona aprobó o descartó. */
export async function approvalResolved(action: ResolvedAction): Promise<void> {
  try {
    const key = await queryOne<{ id: string; name: string }>(`SELECT id, name FROM mcp_keys WHERE thread_id = $1 AND account_id = $2`, [action.thread_id, action.account_id]);
    if (!key) return; // una propuesta del propio Copiloto, no de un asistente externo
    await dispatchEvent(action.account_id, 'ai.approval_resolved', {
      approval: { id: action.id, tool: action.tool, title: brief(action.title, 200), status: action.status, error: brief(action.error, 300), key, resolved_at: new Date().toISOString() },
    });
  } catch (e: unknown) {
    await logEvent({ level: 'error', source: 'system', message: `Webhooks de eventos (ai.approval_resolved): ${e instanceof Error ? e.message : String(e)}`, accountId: action.account_id });
  }
}

interface FinishedJob { id: string; account_id: string; kind: string; product_id: string | null }

/** Un trabajo de Contenido o Publicidad terminó (bien, con error o cancelado). */
export async function contentFinished(job: FinishedJob, status: 'done' | 'error' | 'canceled', error: { code: string; message: string } | null): Promise<void> {
  try {
    const assets = (await queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM creative_assets WHERE job_id = $1`, [job.id]))?.n ?? 0;
    await dispatchEvent(job.account_id, 'content.finished', {
      job: { id: job.id, kind: job.kind, status, product_id: job.product_id, assets, error: brief(error?.message, 300), url: `${config.publicBaseUrl}/#/contenido` },
    });
  } catch (e: unknown) {
    await logEvent({ level: 'error', source: 'system', message: `Webhooks de eventos (content.finished): ${e instanceof Error ? e.message : String(e)}`, accountId: job.account_id });
  }
}
