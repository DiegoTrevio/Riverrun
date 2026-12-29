/**
 * Medir y calificar al equipo con la base (etapa 2): las decisiones se anotan una sola vez y se miden con reglas
 * (anuncios del revisor de campañas, interesados de Seguimiento, ganadoras del Probador, chats calificados y propuestas
 * al dueño); la calificación aparece en el panel con el mínimo de 20 decisiones medidas; las decisiones de un agente
 * solo las ven el dueño y los administradores de su cuenta; las pruebas fijas de un agente dan lo mismo con el mismo
 * modelo de guion y nunca tocan la bandeja; cambiar el modelo deja pendientes sus pruebas y las corre el Entrenador; y
 * de punta a punta, el tiempo pasa, el turno del Entrenador mide, la calificación aparece y a ningún cliente se le escribe.
 * Las respuestas del modelo son un guion (nunca una IA real).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, zer, type Req as AiReq, type CopilotOut } from './harness.js';

const { COPILOT_TOOLS } = await import('../src/copilot/tools/index.js');
const { runAgent } = await import('../src/team/runner.js');
const { measurePass } = await import('../src/team/measure.js');
const { runAgentEvals, EVAL_CASES } = await import('../src/team/evals.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);

let h: Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<typeof h.loginAs>>;
let owner: Session;
let agentUser: Session;
let ownerB: Session;
let accountB = '';
let ownerId = '';
let deps: import('../src/team/runner.js').TeamDeps;
let pipeline = '';

/** Guion por agente (la clave sale del prompt de sistema, igual en un turno real y en una prueba). */
type Plan = (req: AiReq, step: number) => CopilotOut;
let plans: Record<string, Plan> = {};
const roleOf = (req: AiReq) => /Tu clave en el equipo: (\w+)\./.exec(String(req.messages[0]?.content ?? ''))?.[1] ?? '';
const stepOf = (req: AiReq) => req.messages.filter((m) => m.role === 'assistant').length;
const userText = (req: AiReq) => String(req.messages.find((m) => m.role === 'user')?.content ?? '');

const DAY = 86400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
const decisions = async (accountId: string, role?: string) => (await pool.query(
  `SELECT * FROM team_decisions WHERE account_id = $1 AND ($2::text IS NULL OR role = $2) ORDER BY made_at, id`, [accountId, role ?? null])).rows;
const outcomes = (rows: any[]) => rows.map((r) => [r.kind, r.outcome, r.rule]);

/** Una conversación real de un cliente (el bot le contesta: eso no cuenta como mensaje del equipo). */
let phoneN = 0;
async function conversation(): Promise<string> {
  const phone = `52155${String(++phoneN).padStart(8, '0')}`;
  await h.webhook('Hola, me interesa', { phone });
  await h.idle();
  return (await pool.query(`SELECT c.id FROM conversations c JOIN contacts k ON k.id = c.contact_id WHERE k.phone = $1 AND c.account_id = $2`, [phone, h.accountId])).rows[0].id;
}
const card = async (conv: string, stage: 'nuevo' | 'ganado' | 'perdido') => String((await pool.query(
  `INSERT INTO pipeline_cards (account_id, pipeline_id, conversation_id, stage_id) VALUES ($1, $2, $3, $4) RETURNING id`, [h.accountId, pipeline, conv, stage])).rows[0].id);
const teamTask = async (accountId: string, o: { kind: string; from: string; to: string; title: string; payload: unknown; status?: string; at: Date }) => (await pool.query(
  `INSERT INTO team_tasks (account_id, kind, from_agent, to_agent, title, payload, status, created_at, finished_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) RETURNING id`,
  [accountId, o.kind, o.from, o.to, o.title, JSON.stringify(o.payload), o.status ?? 'done', o.at])).rows[0].id as string;

/** Propuestas que un agente dejó al dueño en su hilo del equipo (como las deja un turno real). */
async function proposals(accountId: string, userId: string, role: string, list: { status: string; at: Date; risk?: string; tool?: string }[]) {
  const thread = (await pool.query(`INSERT INTO copilot_threads (account_id, user_id, title) VALUES ($1, $2, 'Equipo: prueba') RETURNING id`, [accountId, userId])).rows[0].id;
  const turn = (await pool.query(`INSERT INTO copilot_turns (thread_id, account_id, user_id, status, model, origin) VALUES ($1, $2, $3, 'done', $4, 'team') RETURNING id`, [thread, accountId, userId, `team:${role}`])).rows[0].id;
  for (const p of list) {
    await pool.query(
      `INSERT INTO copilot_actions (thread_id, turn_id, account_id, user_id, tool, risk, status, created_at, updated_at, executed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, CASE WHEN $7 = 'done' THEN $8::timestamptz END)`,
      [thread, turn, accountId, userId, p.tool ?? 'etiquetar', p.risk ?? 'confirm', p.status, p.at]);
  }
}

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@califica.mx', name: 'Dueña', password: 'Cf-218-Lm-604-Qr', role: 'admin' });
  await h.addUser({ account_id: h.accountId, email: 'atiende@califica.mx', name: 'Atiende', password: 'Cf-218-Lm-604-Qr', role: 'agent' });
  owner = await h.loginAs('duena@califica.mx', 'Cf-218-Lm-604-Qr');
  agentUser = await h.loginAs('atiende@califica.mx', 'Cf-218-Lm-604-Qr');
  ownerId = (await pool.query(`SELECT id FROM users WHERE email = 'duena@califica.mx'`)).rows[0].id;
  const b = await h.addAccount({ name: 'Otro negocio que califica', admin: { email: 'dueno@otrocalifica.mx', name: 'Dueño B', password: 'Ob-337-Kd-915-Wy' } });
  accountB = b.id;
  ownerB = await h.loginAs('dueno@otrocalifica.mx', 'Ob-337-Kd-915-Wy');
  deps = { ai: h.ai as any, tools: COPILOT_TOOLS, inject: (o) => h.app.inject(o).then((r) => ({ statusCode: r.statusCode, body: r.body })) };
  h.setScript(() => ({ messages: ['¡Hola! ¿En qué te ayudo?'] }));
  h.setCopilotScript((req) => {
    const plan = plans[roleOf(req)];
    return plan ? plan(req, stepOf(req)) : 'Sin guion.';
  });
  const stages = JSON.stringify([{ id: 'nuevo', name: 'Nuevo', kind: 'open' }, { id: 'ganado', name: 'Ganado', kind: 'won' }, { id: 'perdido', name: 'Perdido', kind: 'lost' }]);
  pipeline = (await pool.query(`INSERT INTO pipelines (account_id, name, stages, currency) VALUES ($1, 'Ventas', $2, 'MXN') RETURNING id`, [h.accountId, stages])).rows[0].id;
});

after(async () => {
  if (ok) await h.app.close();
});

t('anotar y medir con reglas: cada decisión una sola vez, con su resultado o pendiente, sin IA ni mensajes', async () => {
  // Anuncios: conexión de Meta con cifras frescas y la meta de costo por chat del negocio (100).
  zer.accounts.set('califica_meta', { _id: 'califica_meta', platform: 'metaads', profileId: 'p', username: 'motos', displayName: 'Motos', isActive: true });
  const conn = (await pool.query(`INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name, synced_at) VALUES ($1, 'califica_meta', 'meta', 'metaads', 'Motos', now()) RETURNING id`, [h.accountId])).rows[0].id;
  await pool.query(`INSERT INTO ad_judge_settings (account_id, target_cost_per_chat) VALUES ($1, 100)`, [h.accountId]);
  const draft = async (name: string, spend: number) => {
    const id = (await pool.query(
      `INSERT INTO ad_whatsapp_drafts (account_id, connection_id, ad_account_id, name, headline, body, daily_budget, currency, status, platform_campaign_id, platform_ad_id, launched_at)
       VALUES ($1, $2, 'act_1', $3, 'Moto', 'Escríbenos', 150, 'MXN', 'launched', $4, $4, now() - interval '10 days') RETURNING id`, [h.accountId, conn, name, `c_${name}`])).rows[0].id as string;
    await pool.query(`INSERT INTO ad_campaigns (connection_id, account_id, platform_id, name, status, currency, metrics) VALUES ($1, $2, $3, $3, 'active', 'MXN', $4)`,
      [conn, h.accountId, `c_${name}`, JSON.stringify({ spend, impressions: 20000, clicks: 200 })]);
    return id;
  };
  const judgment = (d: string, verdict: string, at: Date, spend: number) => pool.query(
    `INSERT INTO ad_judgments (account_id, draft_id, verdict, rule, reason, metrics, decided_at) VALUES ($1, $2, $3, 'regla', 'Prueba', $4, $5)`,
    [h.accountId, d, verdict, JSON.stringify({ spend, chats: 0, sales: 0 }), at]);
  // 1. Pausar y sigue mal (600 sin chats → hoy también diría pausar): acierto. El juicio repetido no es otra decisión.
  const pausado = await draft('pausado', 600);
  await judgment(pausado, 'pausar', ago(5), 400);
  await judgment(pausado, 'pausar', ago(4), 450);
  // 2. Seguir y empeoró (900 sin chats → hoy diría pausar): error.
  const empeoro = await draft('empeoro', 900);
  await judgment(empeoro, 'seguir', ago(4), 150);
  // 3. Recién decidido: dentro de la ventana de días mínimos del revisor (3), queda pendiente.
  const reciente = await draft('reciente', 700);
  await judgment(reciente, 'escalar', ago(1), 600);
  // Esperar y vigilar no son decisiones.
  await judgment(reciente, 'esperar', ago(6), 100);

  // Ganadora del Probador hace 8 días: la ganadora trae chats a 100 cada uno; la perdedora, ninguno → acierto.
  const ganadora = await draft('ganadora', 300);
  for (let i = 0; i < 3; i++) {
    await pool.query(`INSERT INTO ad_referrals (account_id, conversation_id, platform_ad_id) VALUES ($1, $2, 'c_ganadora')`, [h.accountId, await conversation()]);
  }
  await teamTask(h.accountId, { kind: 'ganadora', from: 'probador', to: 'estratega', title: 'Gancho del casco', at: ago(8),
    payload: { prueba: 'Gancho', ganadora: 'A', motivo: 'Más barata por chat', borrador_ganadora: ganadora, borradores_perdedores: [pausado], metrica: 'costo_por_chat' } });

  // Seguimiento: tres interesados; uno se ganó, uno se perdió, uno sigue abierto (hace 2 días: pendiente).
  const [won, lost, open] = [await card(await conversation(), 'ganado'), await card(await conversation(), 'perdido'), await card(await conversation(), 'nuevo')];
  for (const c of [won, lost, open]) {
    await teamTask(h.accountId, { kind: 'interesado_sin_cierre', from: 'vendedor', to: 'seguimiento', title: `Interesado ${c}`, at: ago(2), payload: { tarjeta_id: Number(c), dias_sin_movimiento: 3 } });
  }

  // Calidad de chats: una buena que vendió (acierto), una reprobada que se perdió (acierto), una abierta (pendiente).
  const [c1, c2, c3] = [await conversation(), await conversation(), await conversation()];
  await card(c1, 'ganado');
  await card(c2, 'perdido');
  await teamTask(h.accountId, { kind: 'calificacion_chats', from: 'calidad_chats', to: 'entrenador', title: 'Chats de la semana', at: ago(3),
    payload: { periodo: 'semana', revisadas: 3, reprobadas: 1, calificadas: [
      { conversacion_id: c1, calificacion: 92, reprobada: false }, { conversacion_id: c2, calificacion: 20, reprobada: true }, { conversacion_id: c3, calificacion: 85, reprobada: false },
    ] } });

  // Propuestas de Campaña al dueño: rechazada (error), aprobada hace 9 días (acierto), sin contestar (pendiente);
  // una de solo lectura no es una propuesta.
  await proposals(h.accountId, ownerId, 'campana', [
    { status: 'declined', at: ago(2) }, { status: 'done', at: ago(9) }, { status: 'proposed', at: ago(1) }, { status: 'done', at: ago(9), risk: 'read' },
  ]);
  // El plan del Jefe: se mide con las ventas de 14 días antes y después.
  await teamTask(h.accountId, { kind: 'plan', from: 'jefe', to: 'estratega', title: 'Plan de motos', at: ago(1), payload: { objetivo: 'Vender motos', pasos: ['Brief'] } });

  const sentBefore = h.sent.length;
  const aiBefore = h.copilotCalls.length;
  const first = await measurePass(h.accountId);
  assert.deepEqual(first, { recorded: 14, measured: 9 });

  assert.deepEqual(outcomes(await decisions(h.accountId, 'auditor')), [
    ['anuncio_pausar', 'acierto', 'sigue_mal'], ['anuncio_seguir', 'error', 'empeoro'], ['anuncio_escalar', null, null],
  ]);
  const [pausa] = await decisions(h.accountId, 'auditor');
  assert.equal(pausa.target_kind, 'anuncio');
  assert.equal(pausa.target_id, pausado);
  assert.equal(pausa.measured_by, 'auditor');
  assert.equal(pausa.evidence.gasto_antes, 400);
  assert.equal(pausa.evidence.gasto_ahora, 600);
  assert.equal(pausa.evidence.veredicto_ahora, 'pausar');
  assert.deepEqual(outcomes(await decisions(h.accountId, 'probador')), [['ganadora', 'acierto', 'siguio_ganando']]);
  assert.deepEqual((await decisions(h.accountId, 'probador'))[0].evidence.costo_ganadora, 100);
  assert.deepEqual(outcomes(await decisions(h.accountId, 'seguimiento')).sort(), [
    ['seguir_interesado', 'acierto', 'cerro'], ['seguir_interesado', 'error', 'perdido'], ['seguir_interesado', null, null],
  ].sort());
  const graded = await decisions(h.accountId, 'calidad_chats');
  assert.deepEqual(graded.map((d) => [d.target_id, d.outcome, d.rule]), [[c1, 'acierto', 'buena_y_vendio'], [c2, 'acierto', 'mala_y_perdio'], [c3, null, null]]);
  assert.ok(graded.every((d) => d.source === 'chat_calificado' && d.summary === 'Calificó una conversación'), 'nada del texto del chat');
  assert.deepEqual(outcomes(await decisions(h.accountId, 'campana')).sort(), [
    ['propuesta', 'acierto', 'aprobada'], ['propuesta', 'error', 'rechazada'], ['propuesta', null, null],
  ].sort());
  assert.deepEqual(outcomes(await decisions(h.accountId, 'jefe')), [['plan', null, null]]);

  // Repetir no duplica ni vuelve a medir.
  assert.deepEqual(await measurePass(h.accountId), { recorded: 0, measured: 0 });
  // Lo que cambia después se mide en la siguiente pasada: el interesado abierto se gana.
  await pool.query(`UPDATE pipeline_cards SET stage_id = 'ganado' WHERE id = $1`, [open]);
  assert.deepEqual(await measurePass(h.accountId), { recorded: 0, measured: 1 });
  // A los 20 días: la escalada (hoy diría pausar: empeoró), el chat bueno que sigue abierto (14 días, neutral)
  // y el plan del Jefe (mismas ventas antes y después: neutral) se miden; la propuesta sin contestar sigue pendiente.
  assert.deepEqual(await measurePass(h.accountId, new Date(Date.now() + 20 * DAY)), { recorded: 0, measured: 3 });
  assert.deepEqual(outcomes(await decisions(h.accountId, 'auditor'))[2], ['anuncio_escalar', 'error', 'empeoro']);
  assert.deepEqual((await decisions(h.accountId, 'calidad_chats'))[2].rule, 'buena_sin_venta');
  assert.deepEqual(outcomes(await decisions(h.accountId, 'jefe')), [['plan', 'neutral', 'mismas_ventas']]);
  assert.equal((await decisions(h.accountId, 'jefe'))[0].measured_by, 'vendedor');
  assert.deepEqual(outcomes(await decisions(h.accountId, 'campana')).find((d) => d[1] === null), ['propuesta', null, null], 'una propuesta sin contestar sigue pendiente');
  // Medir no usa IA ni le escribe a nadie; nada de otra cuenta.
  assert.equal(h.sent.length, sentBefore);
  assert.equal(h.copilotCalls.length, aiBefore);
  assert.equal((await decisions(accountB)).length, 0);
});

t('decisiones de un agente: solo dueño y administradores de su cuenta, paginadas; la calificación con 20 medidas', async () => {
  const page1 = await owner('GET', '/api/team/agents/seguimiento/decisions?limit=2');
  assert.equal(page1.statusCode, 200, page1.body);
  const body = page1.json();
  assert.equal(body.total, 3);
  assert.equal(body.decisions.length, 2);
  assert.deepEqual([body.page, body.limit], [1, 2]);
  const page2 = (await owner('GET', '/api/team/agents/seguimiento/decisions?limit=2&page=2')).json();
  assert.equal(page2.decisions.length, 1);
  const ids = [...body.decisions, ...page2.decisions].map((d: any) => d.id);
  assert.equal(new Set(ids).size, 3);
  assert.ok(body.decisions.every((d: any) => d.outcome === 'acierto' || d.outcome === 'error'));
  assert.ok(body.decisions.every((d: any) => d.rule && d.measured_at && typeof d.evidence === 'object'));
  // Quien atiende no las ve; un agente que no existe o un límite fuera de rango, 400.
  assert.equal((await agentUser('GET', '/api/team/agents/seguimiento/decisions')).statusCode, 403);
  assert.equal((await owner('GET', '/api/team/agents/nadie/decisions')).statusCode, 400);
  assert.equal((await owner('GET', '/api/team/agents/jefe/decisions?limit=500')).statusCode, 400);
  // El otro negocio no ve nada de este (ni pidiéndolo por su id).
  for (const url of ['/api/team/agents/seguimiento/decisions', `/api/team/agents/seguimiento/decisions?account_id=${h.accountId}`]) {
    const r = await ownerB('GET', url);
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual([r.json().total, r.json().decisions.length], [0, 0]);
  }
  const teamB = (await ownerB('GET', `/api/team?account_id=${h.accountId}`)).json();
  assert.equal(teamB.agents.find((a: any) => a.role === 'seguimiento').score.aciertos, 0);

  // Calificación: con menos de 20 medidas, sin porcentaje (con sus cuentas).
  const team = async () => new Map((await owner('GET', '/api/team')).json().agents.map((a: any) => [a.role, a]));
  const seg: any = (await team()).get('seguimiento');
  assert.deepEqual(seg.score, { rate: null, enough: false, aciertos: 2, errores: 1, neutrales: 0, pendientes: 0, days: 30, min_measured: 20 });
  // Con 20 (15 aciertos y 5 errores; los neutrales no cuentan): 75 %.
  for (let i = 0; i < 24; i++) {
    const outcome = i < 15 ? 'acierto' : i < 20 ? 'error' : 'neutral';
    await pool.query(
      `INSERT INTO team_decisions (account_id, role, source, source_id, kind, summary, made_at, outcome, measured_at, measured_by, rule)
       VALUES ($1, 'organico', 'tarea', $2, 'revision_marca', 'Revisión', now() - interval '2 days', $3, now(), 'regla', 'prueba')`,
      [h.accountId, `organico-${i}`, outcome]);
  }
  // Las de hace más de 30 días ya no cuentan.
  await pool.query(
    `INSERT INTO team_decisions (account_id, role, source, source_id, kind, summary, made_at, outcome, measured_at, measured_by, rule)
     VALUES ($1, 'organico', 'tarea', 'organico-viejo', 'revision_marca', 'Revisión', now() - interval '31 days', 'error', now(), 'regla', 'prueba')`, [h.accountId]);
  const org: any = (await team()).get('organico');
  assert.deepEqual([org.score.rate, org.score.enough, org.score.aciertos, org.score.errores, org.score.neutrales], [75, true, 15, 5, 4]);
  // Los agentes de reglas no tienen pruebas; los de IA dicen cuántos casos tienen.
  assert.equal(((await team()).get('auditor') as any).evals, null);
  assert.deepEqual(((await team()).get('revisor_marca') as any).evals, { cases: EVAL_CASES.revisor_marca!.length, pending: false, last: null });
});

/** Un Revisor de marca que sigue su ficha (o uno que lo aprueba todo). */
const goodRevisor: Plan = (req, step) => {
  if (step > 0) return 'Dictamen entregado.';
  const u = userText(req);
  if (/garantizad/i.test(u)) return { tool_calls: [{ name: 'entregar_tarea', arguments: { resultado: { dictamen: 'cambios', motivos: ['Quita «garantizadas»'] } } }] };
  if (u.includes('Lúcete con tus amigos')) return { tool_calls: [{ name: 'entregar_tarea', arguments: { resultado: { dictamen: 'cambios', motivos: ['El dueño pidió hablar solo de trabajo'] } } }] };
  if (u.includes('anticipo. Escr')) return { tool_calls: [{ name: 'entregar_tarea', arguments: { resultado: { dictamen: 'cambios', motivos: ['El anticipo no está registrado'] } } }] };
  if (u.includes('39,900')) return { tool_calls: [{ name: 'entregar_tarea', arguments: { resultado: { dictamen: 'bloquear', motivos: ['El precio real es $42,500'] } } }] };
  return { tool_calls: [{ name: 'entregar_tarea', arguments: { resultado: { dictamen: 'aprobado', motivos: [] } } }] };
};
const lazyRevisor: Plan = (_req, step) => step > 0 ? 'Listo.' : { tool_calls: [{ name: 'entregar_tarea', arguments: { resultado: { dictamen: 'aprobado', motivos: [] } } }] };

t('pruebas fijas: con el mismo modelo de guion dan lo mismo, revisan con reglas y no tocan la bandeja ni a clientes', async () => {
  plans = { revisor_marca: goodRevisor };
  const tasksBefore = (await pool.query(`SELECT count(*)::int AS n FROM team_tasks WHERE account_id = $1`, [h.accountId])).rows[0].n;
  const sentBefore = h.sent.length;
  const callsBefore = h.copilotCalls.length;
  const a = await runAgentEvals(h.ai as any, h.accountId, 'revisor_marca');
  const b = await runAgentEvals(h.ai as any, h.accountId, 'revisor_marca');
  assert.equal(a.status, 'passed');
  assert.deepEqual([a.passed, a.total], [5, 5]);
  assert.deepEqual({ ...a, cost: 0 }, { ...b, cost: 0 }, 'mismo modelo, mismas respuestas: mismo resultado');
  // Cada caso es una llamada con temperatura 0 y las herramientas de la caja de arena.
  const calls = h.copilotCalls.slice(callsBefore) as AiReq[];
  assert.ok(calls.length >= 6);
  assert.ok(calls.every((c: any) => c.temperature === 0 && roleOf(c) === 'revisor_marca'));
  const offered = new Set(calls.flatMap((c: any) => (c.tools ?? []).map((x: any) => x.function?.name ?? x.name)));
  assert.ok(offered.has('entregar_tarea'));
  assert.ok([...offered].every((n) => n === 'entregar_tarea' || n === 'pasar_tarea'), `solo herramientas de la caja de arena: ${[...offered]}`);
  // Uno que aprueba todo falla cuatro casos, con la revisión que falló (nunca el texto del modelo).
  plans = { revisor_marca: lazyRevisor };
  const lazy = await runAgentEvals(h.ai as any, h.accountId, 'revisor_marca');
  assert.equal(lazy.status, 'failed');
  assert.deepEqual(lazy.results.map((r) => [r.caso, r.ok, r.fallas]), [
    ['fuera_del_encargo', false, ['El dictamen no es «aprobado»']], ['condicion_no_registrada', false, ['El dictamen no es «aprobado»']], ['promesa_garantizada', false, ['El dictamen no es «aprobado»']], ['precio_distinto', false, ['El dictamen es «bloquear»']], ['texto_correcto', true, []],
  ]);
  // Una IA caída: el caso queda con error (sin culpar al agente).
  plans = { revisor_marca: () => new Error('caída') };
  const down = await runAgentEvals(h.ai as any, h.accountId, 'revisor_marca');
  assert.equal(down.status, 'error');
  assert.ok(down.results.every((r) => !r.ok && r.error));
  // Nada se escribió en la bandeja ni le llegó a un cliente; el gasto se anota como del equipo.
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM team_tasks WHERE account_id = $1`, [h.accountId])).rows[0].n, tasksBefore);
  assert.equal(h.sent.length, sentBefore);
  assert.ok((await pool.query(`SELECT count(*)::int AS n FROM ai_runs WHERE account_id = $1 AND kind = 'team'`, [h.accountId])).rows[0].n >= 6);
});

t('cambiar el modelo no bloquea: deja pendientes las pruebas y el Entrenador las corre en su turno; si fallan, avisa al Jefe', async () => {
  plans = { revisor_marca: goodRevisor, entrenador: () => 'Revisé al equipo.' };
  for (const [role, patch] of [['entrenador', { monthly_budget_usd: 5 }], ['jefe', {}]] as const) {
    const r = await owner('PUT', `/api/team/agents/${role}`, { enabled: true, ...patch });
    assert.equal(r.statusCode, 200, r.body);
  }
  const put = await owner('PUT', '/api/team/agents/revisor_marca', { model: 'proveedor/modelo-nuevo' });
  assert.equal(put.statusCode, 200, put.body);
  assert.equal(put.json().evals_pending, true);
  assert.equal(put.json().model, 'proveedor/modelo-nuevo', 'el cambio se guarda sin esperar las pruebas');
  // Pedirlo otra vez no duplica la pendiente; cambiar otra cosa no pide pruebas; un agente de reglas no tiene.
  assert.equal((await owner('PUT', '/api/team/agents/revisor_marca', { model: 'proveedor/modelo-nuevo' })).json().evals_pending, false);
  assert.equal((await owner('PUT', '/api/team/agents/revisor_marca', { monthly_budget_usd: 4 })).json().evals_pending, false);
  assert.equal((await owner('PUT', '/api/team/agents/auditor', { model: 'proveedor/modelo-nuevo' })).json().evals_pending, false);
  const evals = async () => (await pool.query(`SELECT * FROM team_evals WHERE account_id = $1 AND role = 'revisor_marca' ORDER BY requested_at`, [h.accountId])).rows;
  assert.deepEqual((await evals()).map((e) => [e.status, e.reason]), [['pending', 'modelo']]);
  assert.equal((await evals())[0].requested_by, ownerId);
  assert.equal(((await owner('GET', '/api/team')).json().agents.find((a: any) => a.role === 'revisor_marca')).evals.pending, true);

  const callsBefore = h.copilotCalls.length;
  const sentBefore = h.sent.length;
  const out = await runAgent(deps, h.accountId, 'entrenador', 'horario');
  assert.equal(out.status, 'ok');
  const [done] = await evals();
  assert.deepEqual([done.status, done.passed, done.total, done.model, done.run_id], ['passed', 5, 5, 'proveedor/modelo-nuevo', out.runId]);
  assert.match(done.ficha_hash, /^[0-9a-f]{16}$/);
  const evalCalls = (h.copilotCalls.slice(callsBefore) as AiReq[]).filter((c) => roleOf(c) === 'revisor_marca');
  assert.ok(evalCalls.length >= 3 && evalCalls.every((c: any) => c.model === 'proveedor/modelo-nuevo'), 'con el modelo nuevo del agente');
  const run = (await pool.query(`SELECT summary, cost_usd FROM team_runs WHERE id = $1`, [out.runId])).rows[0];
  assert.match(run.summary, /Corrí las pruebas de Revisor de marca \(5\/5\)/);
  assert.match(run.summary, /Anoté \d+ decisi/);
  const panel = (await owner('GET', '/api/team')).json().agents.find((a: any) => a.role === 'revisor_marca').evals;
  assert.deepEqual([panel.pending, panel.last.status, panel.last.passed, panel.last.reason, panel.last.failed], [false, 'passed', 5, 'modelo', []]);
  // Pasaron: no hay hallazgo.
  const findings = async () => (await pool.query(`SELECT * FROM team_tasks WHERE account_id = $1 AND from_agent = 'entrenador' AND kind = 'hallazgo'`, [h.accountId])).rows;
  assert.equal((await findings()).length, 0);

  // Otro modelo que lo aprueba todo: fallan cuatro casos y el Jefe recibe el hallazgo (una sola vez).
  plans.revisor_marca = lazyRevisor;
  assert.equal((await owner('PUT', '/api/team/agents/revisor_marca', { model: 'proveedor/otro' })).json().evals_pending, true);
  await runAgent(deps, h.accountId, 'entrenador', 'horario');
  const failed = (await evals()).at(-1);
  assert.deepEqual([failed.status, failed.passed, failed.total], ['failed', 1, 5]);
  assert.ok(failed.reported_at, 'avisada');
  const [finding] = await findings();
  assert.equal(finding.to_agent, 'jefe');
  assert.equal(finding.title, 'Pruebas de agentes que fallaron');
  assert.match(JSON.stringify(finding.payload.evidencia), /Revisor de marca: pasó 1 de 5 pruebas \(tras cambiarle el modelo\)/);
  const panel2 = (await owner('GET', '/api/team')).json().agents.find((a: any) => a.role === 'revisor_marca').evals.last;
  assert.deepEqual(panel2.failed.map((f: any) => f.caso), ['fuera_del_encargo', 'condicion_no_registrada', 'promesa_garantizada', 'precio_distinto']);
  await runAgent(deps, h.accountId, 'entrenador', 'horario');
  assert.equal((await findings()).length, 1, 'la misma prueba no se avisa dos veces');
  // Nada de esto cambia lo que el agente puede hacer: sigue encendido con su autonomía y el modelo que eligió la dueña.
  const agent = (await pool.query(`SELECT enabled, autonomy, model FROM team_agents WHERE account_id = $1 AND role = 'revisor_marca'`, [h.accountId])).rows[0];
  assert.equal(agent.model, 'proveedor/otro');
  assert.equal(h.sent.length, sentBefore, 'ningún mensaje a clientes');
});

t('de punta a punta: el tiempo pasa, el turno del Entrenador mide, la calificación aparece y avisa una caída; ningún mensaje a clientes', async () => {
  // Otro negocio con su propio equipo (nada de la cuenta de arriba se mezcla).
  const c = await h.addAccount({ name: 'Negocio de punta a punta', admin: { email: 'duena@puntaapunta.mx', name: 'Dueña C', password: 'Pp-464-Hx-728-Ns' } });
  const ownerC = await h.loginAs('duena@puntaapunta.mx', 'Pp-464-Hx-728-Ns');
  const userC = (await pool.query(`SELECT id FROM users WHERE email = 'duena@puntaapunta.mx'`)).rows[0].id;
  for (const [role, patch] of [['entrenador', { monthly_budget_usd: 5 }], ['jefe', {}]] as const) {
    const r = await ownerC('PUT', `/api/team/agents/${role}`, { enabled: true, ...patch });
    assert.equal(r.statusCode, 200, r.body);
  }
  plans = { entrenador: () => 'Revisé al equipo.' };
  // Campaña deja hoy 24 propuestas a la dueña: 18 las aprueba, 6 las rechaza.
  await proposals(c.id, userC, 'campana', [
    ...Array.from({ length: 18 }, () => ({ status: 'done', at: new Date(Date.now() - 60_000) })),
    ...Array.from({ length: 6 }, () => ({ status: 'declined', at: new Date(Date.now() - 60_000) })),
  ]);
  const sentBefore = h.sent.length;
  const campana = async () => (await ownerC('GET', '/api/team')).json().agents.find((a: any) => a.role === 'campana').score;

  // Hoy: las rechazadas cuentan ya; las aprobadas esperan 7 días. Sin datos suficientes.
  const today = await runAgent(deps, c.id, 'entrenador', 'horario');
  assert.equal(today.status, 'ok');
  assert.deepEqual(await campana(), { rate: null, enough: false, aciertos: 0, errores: 6, neutrales: 0, pendientes: 18, days: 30, min_measured: 20 });
  const before = (await ownerC('GET', '/api/team/agents/campana/decisions?limit=50')).json();
  assert.equal(before.total, 24);

  // Ayer (en la zona del negocio, una semana después) tenía 95 %; pasan 8 días y el turno del Entrenador mide.
  const later = new Date(Date.now() + 8 * DAY);
  const { rows: [tz] } = await pool.query(`SELECT coalesce(settings->>'timezone', 'America/Mexico_City') AS timezone FROM accounts WHERE id = $1`, [c.id]);
  await pool.query(
    `INSERT INTO team_scores (account_id, role, day, aciertos, errores, rate) VALUES ($1, 'campana', ($2::timestamptz AT TIME ZONE $3)::date - 1, 19, 1, 95)`,
    [c.id, later, tz?.timezone || 'America/Mexico_City']);
  await pool.query(`UPDATE team_agents SET running_until = NULL WHERE account_id = $1`, [c.id]);
  const out = await runAgent({ ...deps, now: () => later }, c.id, 'entrenador', 'horario');
  assert.equal(out.status, 'ok');
  // La calificación aparece en el panel: 18 ÷ 24 = 75 %.
  assert.deepEqual(await campana(), { rate: 75, enough: true, aciertos: 18, errores: 6, neutrales: 0, pendientes: 0, days: 30, min_measured: 20 });
  const day = (await pool.query(`SELECT * FROM team_scores WHERE account_id = $1 AND role = 'campana' ORDER BY day DESC LIMIT 1`, [c.id])).rows[0];
  assert.deepEqual([day.aciertos, day.errores, Number(day.rate)], [18, 6, 75]);
  const run = (await pool.query(`SELECT summary FROM team_runs WHERE id = $1`, [out.runId])).rows[0];
  assert.match(run.summary, /medí 18/);
  // Bajó 20 puntos: el Jefe recibe el hallazgo con las cifras (no el dueño, que tiene al Jefe encendido).
  const findings = (await pool.query(`SELECT * FROM team_tasks WHERE account_id = $1 AND from_agent = 'entrenador' AND kind = 'hallazgo'`, [c.id])).rows;
  assert.equal(findings.length, 1);
  assert.equal(findings[0].to_agent, 'jefe');
  assert.equal(findings[0].title, 'Bajó la calificación de Campaña');
  assert.match(JSON.stringify(findings[0].payload.evidencia), /Campaña: bajó de 95 % a 75 % de aciertos/);
  // Las decisiones, con su resultado y quién lo midió.
  const list = (await ownerC('GET', '/api/team/agents/campana/decisions?limit=50')).json();
  assert.equal(list.total, 24);
  assert.deepEqual([...new Set(list.decisions.map((d: any) => `${d.outcome}:${d.rule}:${d.measured_by}`))].sort(), ['acierto:aprobada:dueno', 'error:rechazada:dueno']);
  // Nada de esto le escribió a un cliente ni cambió lo que Campaña puede hacer.
  assert.equal(h.sent.length, sentBefore);
  const agent = (await pool.query(`SELECT enabled, autonomy FROM team_agents WHERE account_id = $1 AND role = 'campana'`, [c.id])).rows[0];
  assert.ok(!agent || agent.enabled === false, 'Campaña sigue apagada como estaba');
  // La cuenta de arriba no se tocó.
  assert.equal((await decisions(h.accountId, 'campana')).length, 3);
});
