/**
 * Rutas del Copiloto (/api/copilot/*). Cada hilo es de una persona en una cuenta; el superadmin trabaja en la cuenta
 * que elija (`account_id`). La cuenta debe tener el Copiloto encendido.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HttpError, notFound } from '../access.js';
import { fromCopilot } from '../identity/step-up.js';
import { cookieName } from '../auth.js';
import { config } from '../config.js';
import { query, withTransaction } from '../db.js';
import { assertAiAllowed } from '../ai/gate.js';
import { budgetTight } from './allowance.js';
import { maybeContinue } from './continue.js';
import { tidy } from './prompt.js';
import { deleteFile, FILE_LIMITS, getOwnFile, ownFiles, saveCopilotFile, threadFiles } from './files.js';
import { attachmentAbsolutePath } from '../attachments.js';
import { countHit } from '../identity/rate-limit.js';
import { readUpload } from '../routes/util.js';
import fs from 'node:fs/promises';
import * as store from '../store/index.js';
import { parse } from '../routes/util.js';
import { confirmAction, declineAction, undoAction, undoTurn } from './actions.js';
import { approvalResolved } from '../mcp/events.js';
import { parsePage } from './page.js';
import { startTurnInBackground, type RunnerDeps } from './runner.js';
import { safeLink } from './summarize.js';
import * as cs from './store.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const Id = z.string().regex(UUID, 'Id inválido');
/** Un mensaje que es solo un código (6 dígitos, o uno de recuperación con letras, números y guiones). */
const CODE_SHAPE = /^\s*(\d{3}\s?\d{3}|[a-z0-9]{4,5}(-[a-z0-9]{4,5}){1,3})\s*$/i;

/** Cuenta en la que trabaja esta petición, si tiene el Copiloto encendido (o solo hilos del Equipo si `allowTeamOnly`). */
async function copilotAccount(req: FastifyRequest, o: { allowTeamOnly?: boolean } = {}): Promise<{ accountId: string; teamOnly: boolean }> {
  if (!config.copilot.enabled) throw new HttpError(404, 'El Copiloto no está disponible');
  const user = req.user;
  const requested = (req.query as any)?.account_id ?? (req.body as any)?.account_id;
  const accountId = user.role === 'superadmin' ? requested : user.account_id;
  if (!accountId || !UUID.test(String(accountId))) throw new HttpError(400, 'Elige la cuenta en la que quieres usar el Copiloto');
  const account = await store.getAccount(String(accountId));
  if (!account || !account.active) throw notFound('Cuenta no encontrada');
  if (!account.copilot_enabled) {
    if (o.allowTeamOnly) return { accountId: account.id, teamOnly: true };
    throw new HttpError(403, 'El Copiloto no está activado en esta cuenta');
  }
  return { accountId: account.id, teamOnly: false };
}

function sessionCookie(req: FastifyRequest): string {
  const name = cookieName('cp_session');
  const value = (req as any).cookies?.[name];
  if (!value) throw new HttpError(401, 'Inicia sesión');
  return `${name}=${value}`;
}

// --- Lo que ve el panel ----------------------------------------------------------------------------------------------

function messageOut(m: cs.Message) {
  if (m.role === 'tool' || (m.role === 'assistant' && !m.content)) return null;
  return { id: Number(m.id), role: m.role, content: m.redacted ? '' : m.content, redacted: m.redacted, turn_id: m.turn_id, refs: m.refs, files: m.redacted ? [] : m.files ?? [], created_at: m.created_at, rev: Number(m.rev) };
}

function actionOut(a: cs.Action) {
  const undoable = a.status === 'done' && !!a.undo && (!a.undo_until || new Date(a.undo_until).getTime() > Date.now());
  return {
    id: a.id, turn_id: a.turn_id, tool: a.tool, risk: a.risk, status: a.status, title: a.title, preview: a.preview ? { ...a.preview, meta: undefined } : null,
    links: (a.links ?? []).filter((l) => l && typeof l.href === 'string' && safeLink(l.href)).slice(0, 4),
    error: a.error, reasons: a.risk_reasons ?? [], can_undo: undoable, undo_label: undoable ? a.undo?.label ?? 'Deshacer' : null,
    ...(a.status === 'proposed' ? { seen_hash: a.args_hash, expires_at: a.expires_at } : {}),
    created_at: a.created_at, rev: Number(a.rev),
  };
}

function turnOut(t: cs.Turn | null) {
  if (!t) return null;
  return {
    id: t.id, status: t.status, step_label: t.step_label, error: t.error, started_at: t.started_at, finished_at: t.finished_at, steps: t.steps, tool_calls: t.tool_calls, rev: Number(t.rev),
    // «Confirmar y seguir»: si sigue solo de otro pedido y lo que anotó que falta (para la tarjeta).
    origin: t.origin, continue_plan: t.continue_plan ? tidy(t.continue_plan, 300) : '',
  };
}

/** Un archivo adjunto, como lo ve el panel (sin su ruta en disco). */
function fileOut(f: { id: string; name: string; kind: string; size_bytes: number; expires_at: Date }) {
  return { id: f.id, name: f.name, kind: f.kind, size_bytes: f.size_bytes, expires_at: f.expires_at, expired: new Date(f.expires_at).getTime() < Date.now() };
}

const maxRev = (...lists: { rev: string }[][]) => lists.flat().reduce((n, x) => Math.max(n, Number(x.rev)), 0);

export async function copilotRoutes(api: FastifyInstance, deps: RunnerDeps) {
  // Las conversaciones, propuestas y pedidos del Copiloto solo los maneja una persona en el panel: ni el Copiloto ni un
  // asistente externo (MCP) llegan aquí, así nadie confirma ni deshace sus propias propuestas.
  const personOnly = (req: any) => {
    if (fromCopilot(req)) throw new HttpError(403, 'Esto solo lo puede hacer una persona desde el panel');
  };
  const ownThread = async (req: any) => {
    personOnly(req);
    const { accountId } = await copilotAccount(req);
    const thread = await cs.ownThread(parse(Id, req.params.id), req.user.id, accountId);
    if (!thread) throw notFound('Conversación no encontrada');
    return thread;
  };
  const viewThread = async (req: any) => {
    personOnly(req);
    const { accountId, teamOnly } = await copilotAccount(req, { allowTeamOnly: true });
    const found = await cs.accessibleThread(parse(Id, req.params.id), req.user, accountId);
    if (!found) {
      if (teamOnly) throw new HttpError(403, 'El Copiloto no está activado en esta cuenta');
      throw notFound('Conversación no encontrada');
    }
    if (teamOnly && !found.team) throw new HttpError(403, 'El Copiloto no está activado en esta cuenta');
    return found.thread;
  };
  const ownAction = async (req: any) => {
    personOnly(req);
    const { accountId, teamOnly } = await copilotAccount(req, { allowTeamOnly: true });
    const found = await cs.accessibleAction(parse(Id, req.params.id), req.user, accountId);
    if (!found) {
      if (teamOnly) throw new HttpError(403, 'El Copiloto no está activado en esta cuenta');
      throw notFound('Acción no encontrada');
    }
    if (teamOnly && !found.team) throw new HttpError(403, 'El Copiloto no está activado en esta cuenta');
    return found.action;
  };

  api.get('/api/copilot/threads', async (req: any) => {
    const { accountId } = await copilotAccount(req);
    const includeTeam = req.user.role === 'superadmin' || (req.user.role === 'admin' && req.user.account_id === accountId);
    return (await cs.listThreads(req.user.id, accountId, 30, includeTeam)).map((t) => ({ id: t.id, title: t.title || 'Conversación sin título', updated_at: t.updated_at, status: t.status }));
  });

  api.post('/api/copilot/threads', async (req: any) => {
    const { accountId } = await copilotAccount(req);
    const b = parse(z.object({ title: z.string().trim().max(120).default('') }), req.body ?? {});
    const t = await cs.createThread(accountId, req.user.id, b.title);
    return { id: t.id, title: t.title };
  });

  api.patch('/api/copilot/threads/:id', async (req: any) => {
    const thread = await ownThread(req);
    const b = parse(z.object({ title: z.string().trim().min(1).max(120) }), req.body);
    await cs.renameThread(thread.id, b.title);
    return { ok: true };
  });

  api.delete('/api/copilot/threads/:id', async (req: any) => {
    const thread = await ownThread(req);
    if ((await cs.currentTurn(thread.id))?.status === 'running') throw new HttpError(409, 'Espera a que termine o detenlo antes de borrar la conversación');
    await cs.deleteThread(thread.id);
    return { ok: true };
  });

  api.get('/api/copilot/threads/:id', async (req: any) => {
    const thread = await viewThread(req);
    await cs.sweepStale(thread.id);
    const [messages, actions, turn, files] = await Promise.all([cs.threadMessages(thread.id, 300), cs.threadActions(thread.id), cs.currentTurn(thread.id), threadFiles(thread.id)]);
    return {
      thread: { id: thread.id, title: thread.title },
      files: files.map(fileOut),
      messages: messages.map(messageOut).filter(Boolean),
      actions: actions.map(actionOut),
      turn: turnOut(turn),
      rev: Math.max(maxRev(messages, actions), turn ? Number(turn.rev) : 0),
    };
  });

  api.get('/api/copilot/threads/:id/updates', async (req: any) => {
    const thread = await viewThread(req);
    const after = parse(z.coerce.number().int().min(0).default(0), req.query?.after_rev ?? 0);
    await cs.sweepStale(thread.id);
    const u = await cs.updatesSince(thread.id, after);
    return {
      messages: u.messages.map(messageOut).filter(Boolean),
      actions: u.actions.map(actionOut),
      turns: u.turns.map(turnOut),
      rev: Math.max(after, maxRev(u.messages, u.actions, u.turns)),
    };
  });

  api.post('/api/copilot/threads/:id/messages', async (req: any, reply) => {
    const thread = await ownThread(req);
    await assertAiAllowed(thread.account_id);
    const b = parse(z.object({
      text: z.string().trim().max(4000).default(''),
      page: z.object({ hash: z.string().max(300).default('') }).default({ hash: '' }),
      refs: z.array(Id).max(5).default([]),
      // Archivos ya subidos a esta conversación (foto, PDF, CSV…): el pedido puede ser solo el archivo.
      files: z.array(Id).max(FILE_LIMITS.perMessage).default([]),
    }).refine((x) => x.text.length > 0 || x.files.length > 0, 'Escribe qué necesitas'), req.body);
    await cs.sweepStale(thread.id);
    await cs.sweepStaleUser(req.user.id);
    await cs.sweepStaleAccount(thread.account_id);
    // Un código de verificación escrito en el chat (en vez de en la tarjeta) llegaría a la IA y quedaría guardado.
    if (CODE_SHAPE.test(b.text) && (await cs.pendingCodeProposals(thread.id)) > 0) {
      throw new HttpError(400, 'No escribas tu código aquí: escríbelo en la tarjeta de la propuesta.', undefined, { code: 'code_in_chat' });
    }
    if (await budgetTight(thread.account_id)) throw new HttpError(409, 'El presupuesto de IA de la cuenta está por acabarse: el Copiloto se pausa para no dejar sin IA a tu agente. Revísalo en Consumo de IA.');
    const refs = (await cs.actionsByIds(b.refs, thread.id)).map((a) => a.id);
    const files = (await ownFiles(b.files, thread.id, req.user.id)).map((f) => f.id);
    if (files.length !== b.files.length) throw new HttpError(400, 'Uno de los archivos ya no está (vence a las 24 horas): adjúntalo otra vez');
    const cookie = sessionCookie(req);
    const dayCap = config.copilot.accountUsdPerDay;
    // Revisar el uso y abrir el turno van juntos bajo un candado de la cuenta: sin él, pedidos en paralelo leen el mismo
    // uso y todos pasan. El candado solo dura estas dos consultas (no mientras corre el pedido).
    const { turn, used } = await withTransaction(async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('copilot-turns:' || $1::text, 0))`, [thread.account_id]);
      const used = await cs.recentTurns(req.user.id, thread.account_id, client);
      if (used.user_hour >= config.copilot.turnsPerHour) throw new HttpError(429, 'Llegaste al límite de pedidos al Copiloto por hora; intenta en un rato');
      if (used.account_day >= config.copilot.accountTurnsPerDay) throw new HttpError(429, 'La cuenta llegó al límite de pedidos al Copiloto de hoy');
      if (dayCap > 0 && used.account_day_usd >= dayCap) throw new HttpError(429, 'La cuenta llegó al tope de gasto del Copiloto de las últimas 24 horas; intenta más tarde');
      if (config.copilot.concurrentPerAccount > 0 && used.account_running >= config.copilot.concurrentPerAccount) throw new HttpError(429, 'Ya hay varios pedidos al Copiloto en curso en tu cuenta; espera a que terminen');
      return { turn: await cs.startTurn(thread, parsePage(b.page.hash), config.copilot.model, undefined, client), used };
    });
    if (!turn) throw new HttpError(409, 'Todavía estoy trabajando en tu pedido anterior');
    // Un pedido no gasta más de lo que le queda a la cuenta en el día (como turnAllowance, con el uso leído bajo el candado).
    const maxUsd = dayCap > 0 ? dayCap - used.account_day_usd : undefined;
    const message = await cs.addMessage({ thread_id: thread.id, turn_id: turn.id, role: 'user', content: b.text, refs, files });
    await cs.touchThread(thread.id, (b.text || 'Archivo adjunto').slice(0, 60));
    void startTurnInBackground(deps, { thread, turn, user: req.user, cookie, ip: req.ip, refs, maxUsd });
    return reply.code(202).send({ turn: turnOut(turn), message: messageOut(message) });
  });

  api.post('/api/copilot/turns/:id/stop', async (req: any) => {
    personOnly(req);
    const { accountId } = await copilotAccount(req);
    const turn = await cs.getTurn(parse(Id, req.params.id));
    if (!turn || turn.user_id !== req.user.id || turn.account_id !== accountId) throw notFound('Pedido no encontrado');
    await cs.requestStop(turn.id);
    return { ok: true };
  });

  api.post('/api/copilot/turns/:id/undo-all', async (req: any) => {
    personOnly(req);
    const { accountId } = await copilotAccount(req);
    const turn = await cs.getTurn(parse(Id, req.params.id));
    if (!turn || turn.user_id !== req.user.id || turn.account_id !== accountId) throw notFound('Pedido no encontrado');
    if (turn.status === 'running') throw new HttpError(409, 'Espera a que termine el pedido');
    return undoTurn(deps, { turnId: turn.id, user: req.user, cookie: sessionCookie(req), ip: req.ip });
  });

  api.post('/api/copilot/actions/:id/confirm', async (req: any) => {
    const action = await ownAction(req);
    const b = parse(z.object({
      seen_hash: z.string().min(1).max(64), seguir: z.boolean().default(false),
      // Propuestas que se confirman con el código de verificación (o un código de recuperación).
      code: z.string().trim().max(40).optional(),
    }), req.body);
    const cookie = sessionCookie(req);
    const done = await confirmAction(deps, { action, user: req.user, cookie, ip: req.ip, seenHash: b.seen_hash, code: b.code, sessionId: req.sessionId });
    if (['done', 'failed'].includes(done.status)) await approvalResolved(done);
    // «Confirmar y seguir»: si el pedido anotó lo que faltaba, el Copiloto sigue solo (con los mismos límites).
    const continued = b.seguir && done.status === 'done' ? await maybeContinue(deps, { action: done, user: req.user, cookie, ip: req.ip }) : null;
    return { ...actionOut(done), continued_turn: turnOut(continued) };
  });

  api.post('/api/copilot/actions/:id/decline', async (req: any) => {
    const action = await ownAction(req);
    const declined = await declineAction({ action, user: req.user });
    await approvalResolved(declined);
    return actionOut(declined);
  });

  api.post('/api/copilot/actions/:id/undo', async (req: any) => {
    const action = await ownAction(req);
    return actionOut(await undoAction(deps, { action, user: req.user, cookie: sessionCookie(req), ip: req.ip }));
  });

  /** Adjuntar un archivo a la conversación (foto de la cámara o la galería, PDF, CSV, documento): vive 24 horas. */
  api.post('/api/copilot/threads/:id/files', async (req: any) => {
    const thread = await ownThread(req);
    if ((await countHit(`copilot-files:${req.user.id}`, 3600_000)) > 20) throw new HttpError(429, 'Llegaste al límite de archivos por hora; intenta en un rato');
    const { file } = await readUpload(req);
    if (!file) throw new HttpError(400, 'Adjunta un archivo');
    return fileOut(await saveCopilotFile({ accountId: thread.account_id, threadId: thread.id, userId: req.user.id, file }));
  });

  /** Ver un archivo adjunto propio (siempre como descarga y sin adivinar el tipo). */
  api.get('/api/copilot/files/:id', async (req: any, reply) => {
    const { accountId } = await copilotAccount(req);
    const f = await getOwnFile(parse(Id, req.params.id), req.user.id, accountId);
    if (!f || new Date(f.expires_at).getTime() < Date.now()) throw notFound('Archivo no encontrado');
    const name = f.name.replace(/[^\w .()-]/g, '_').slice(0, 120) || 'archivo';
    return reply.header('content-type', f.mime).header('x-content-type-options', 'nosniff').header('cache-control', 'private, no-store')
      .header('content-disposition', `attachment; filename="${name}"`).send(await fs.readFile(attachmentAbsolutePath(f.file_path)));
  });

  api.delete('/api/copilot/files/:id', async (req: any) => {
    const { accountId } = await copilotAccount(req);
    const f = await getOwnFile(parse(Id, req.params.id), req.user.id, accountId);
    if (!f) throw notFound('Archivo no encontrado');
    await deleteFile(f.id);
    return { ok: true };
  });

  /** Etiquetas de la cuenta con cuántos contactos tiene cada una (un agente, solo de sus contactos). */
  api.get('/api/copilot/data/tags', async (req: any) => {
    const { accountId } = await copilotAccount(req);
    return query<{ tag: string; contacts: number }>(
      `SELECT t AS tag, count(DISTINCT ct.id)::int AS contacts FROM contacts ct CROSS JOIN LATERAL jsonb_array_elements_text(ct.tags) t
        WHERE ct.account_id = $1 AND ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM conversations c WHERE c.contact_id = ct.id AND c.assigned_user_id = $2))
        GROUP BY t ORDER BY contacts DESC, t LIMIT 100`,
      [accountId, req.user.role === 'agent' ? req.user.id : null],
    );
  });
}
