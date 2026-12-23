/**
 * El oficio de cada agente, con la base: qué chats de verdad esperan a una persona (Vendedor), qué interesados siguen
 * vivos (Seguimiento), anuncios de piezas vendidas (Auditor), el dictamen que vuelve a Orgánico, el precio inventado que
 * el Revisor no puede aprobar, los chats por calificar (Calidad), los resultados de las redes (Orgánico) y lo que cada
 * agente sabe al empezar su turno (quién está apagado y qué pasó con lo que propuso). El modelo es un guion.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, type Req as AiReq, type CopilotOut } from './harness.js';

const { COPILOT_TOOLS } = await import('../src/copilot/tools/index.js');
const { runAgent } = await import('../src/team/runner.js');
const { ruleTurn } = await import('../src/team/rules.js');
const { chatSample, checkWinner, socialResults } = await import('../src/team/agent-tools.js');
const { ownProposals } = await import('../src/team/turn-context.js');
const ts = await import('../src/team/store.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);

let h: Awaited<ReturnType<typeof createHarness>>;
let owner: Awaited<ReturnType<typeof h.loginAs>>;
let other = '';
let deps: import('../src/team/runner.js').TeamDeps;
let pipeline = '';
let plans: Record<string, (req: AiReq, step: number) => CopilotOut> = {};
const roleOf = (req: AiReq) => /Tu clave en el equipo: (\w+)\./.exec(String(req.messages[0]?.content ?? ''))?.[1] ?? '';
const stepOf = (req: AiReq) => req.messages.filter((m) => m.role === 'assistant').length;
const userText = (req: AiReq) => String(req.messages.find((m) => m.role === 'user')?.content ?? '');
const lastTool = (req: AiReq) => String(req.messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '');
const call = (name: string, args: Record<string, unknown>): CopilotOut => ({ tool_calls: [{ name, arguments: args }] });
const deliver = (resultado: Record<string, unknown>) => call('entregar_tarea', { resultado });

const only = async (...roles: string[]) => {
  await pool.query(`UPDATE team_agents SET enabled = false WHERE account_id = $1`, [h.accountId]);
  for (const role of roles) {
    const r = await owner('PUT', `/api/team/agents/${role}`, { enabled: true });
    assert.equal(r.statusCode, 200, r.body);
  }
};
const tasks = async (where = 'true') => (await pool.query(`SELECT * FROM team_tasks WHERE account_id = $1 AND ${where} ORDER BY created_at`, [h.accountId])).rows;
const turn = (role: 'vendedor' | 'seguimiento' | 'auditor') => ruleTurn({ accountId: h.accountId, role, trigger: 'horario', timezone: 'America/Mexico_City' });

let phoneN = 0;
/** Una conversación con sus mensajes ([quién, hace cuántas horas]) y su estado desde hace `since` horas. */
async function chat(o: { status?: 'bot' | 'human'; since?: number; messages: ['customer' | 'bot' | 'human', number][] }): Promise<string> {
  const phone = `52155${String(++phoneN).padStart(8, '0')}`;
  await h.webhook('Hola', { phone });
  await h.idle();
  const id = (await pool.query(`SELECT c.id FROM conversations c JOIN contacts k ON k.id = c.contact_id WHERE k.phone = $1 AND c.account_id = $2`, [phone, h.accountId])).rows[0].id;
  await pool.query(`DELETE FROM messages WHERE conversation_id = $1`, [id]);
  for (const [sender, hours] of o.messages) {
    await pool.query(`INSERT INTO messages (conversation_id, direction, sender, content, created_at) VALUES ($1, $2, $3, 'texto', now() - make_interval(hours => $4))`, [id, sender === 'customer' ? 'in' : 'out', sender, hours]);
  }
  await pool.query(`UPDATE conversations SET status = $2, status_changed_at = now() - make_interval(hours => $3), last_message_at = now() - make_interval(hours => $4) WHERE id = $1`,
    [id, o.status ?? 'bot', o.since ?? 1, Math.min(...o.messages.map((m) => m[1]))]);
  return id;
}
const card = async (conv: string, stage: string, value = 0) => String((await pool.query(
  `INSERT INTO pipeline_cards (account_id, pipeline_id, conversation_id, stage_id, value, closed_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
  [h.accountId, pipeline, conv, stage, value, stage === 'nuevo' ? null : new Date()])).rows[0].id);

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@oficio.mx', name: 'Dueña', password: 'Of-417-Rv-907-Tz', role: 'admin' });
  owner = await h.loginAs('duena@oficio.mx', 'Of-417-Rv-907-Tz');
  other = (await h.addAccount({ name: 'Otro oficio', admin: { email: 'dueno@otrooficio.mx', name: 'Dueño B', password: 'Of-551-Kq-208-Lm' } })).id;
  deps = { ai: h.ai as any, tools: COPILOT_TOOLS, inject: (o) => h.app.inject(o).then((r) => ({ statusCode: r.statusCode, body: r.body })) };
  h.setScript(() => ({ messages: ['¡Hola!'] }));
  h.setCopilotScript((req) => plans[roleOf(req)]?.(req, stepOf(req)) ?? 'Sin guion.');
  const stages = JSON.stringify([{ id: 'nuevo', name: 'Nuevo', kind: 'open' }, { id: 'ganado', name: 'Ganado', kind: 'won' }, { id: 'perdido', name: 'Perdido', kind: 'lost' }]);
  pipeline = (await pool.query(`INSERT INTO pipelines (account_id, name, stages, currency) VALUES ($1, 'Ventas', $2, 'MXN') RETURNING id`, [h.accountId, stages])).rows[0].id;
});
beforeEach(async () => {
  plans = {};
  if (ok) await pool.query(`DELETE FROM team_tasks WHERE account_id = $1`, [h.accountId]);
});
after(async () => { if (ok) await h.app.close(); });

t('Vendedor: un chat que una persona ya contestó no espera a nadie; el aviso no se repite cada hora', async () => {
  await only('vendedor', 'jefe');
  await chat({ status: 'human', since: 5, messages: [['customer', 6], ['human', 4]] }); // atendido
  await chat({ status: 'human', since: 1, messages: [['customer', 1]] }); // apenas pasó
  assert.ok(!/persona/.test((await turn('vendedor')).summary), 'nadie espera');
  await chat({ status: 'human', since: 5, messages: [['customer', 5]] }); // nadie contestó
  await turn('vendedor');
  let sent = await tasks(`kind = 'hallazgo'`);
  assert.deepEqual(sent.map((s) => [s.title, s.to_agent]), [['1 chat espera a una persona', 'jefe']]);

  // Media hora después las horas cambian, pero es el mismo aviso: no despierta al Jefe otra vez.
  await pool.query(`UPDATE conversations SET status_changed_at = status_changed_at - interval '30 minutes' WHERE account_id = $1`, [h.accountId]);
  assert.match((await turn('vendedor')).summary, /Ya avisé hoy/);
  assert.equal((await tasks(`kind = 'hallazgo'`)).length, 1);
  // El cliente volvió a escribir después de la persona, lleva 3 horas e insiste: ese sí espera. Se duplicaron: avisa de nuevo.
  await chat({ status: 'human', since: 9, messages: [['customer', 9], ['human', 8], ['customer', 3], ['customer', 0]] });
  await turn('vendedor');
  sent = await tasks(`kind = 'hallazgo'`);
  assert.equal(sent.at(-1).title, '2 chats esperan a una persona');
});

t('Seguimiento: quita a quien ya compró, volvió a escribir o atiende una persona; primero los de más valor, y dice cuántos faltan', async () => {
  await only('seguimiento', 'jefe');
  const lead = async (conv: string, value: number, stage = 'nuevo') => {
    const id = await card(conv, stage, value);
    await pool.query(`INSERT INTO team_tasks (account_id, kind, from_agent, to_agent, title, payload, status, created_at, finished_at) VALUES ($1, 'interesado_sin_cierre', 'vendedor', 'seguimiento', 'x', $2, 'done', now() - interval '5 hours', now() - interval '5 hours')`,
      [h.accountId, JSON.stringify({ conversacion_id: conv, tarjeta_id: id, etapa: 'Nuevo', dias_sin_movimiento: 3, valor: value, moneda: 'MXN', anuncio_id: null })]);
    return id;
  };
  const quiet = { messages: [['customer', 60], ['bot', 59]] as ['customer' | 'bot', number][] };
  const alive: string[] = [];
  for (let i = 1; i <= 9; i++) alive.push(await lead(await chat(quiet), i * 1000));
  const bought = await lead(await chat(quiet), 99000, 'ganado');
  const back = await lead(await chat({ messages: [['customer', 60], ['customer', 2]] }), 98000);
  const attended = await lead(await chat({ status: 'human', since: 3, ...quiet }), 97000);
  await turn('seguimiento');
  const [finding] = await tasks(`kind = 'hallazgo'`);
  const lines: string[] = finding.payload.evidencia;
  assert.ok(lines.length <= 8);
  assert.equal(finding.title, '9 interesados sin cierre');
  assert.ok(lines.find((l) => l.startsWith('Tarjeta'))!.startsWith(`Tarjeta #${alive[8]} `), 'el de más valor primero');
  for (const gone of [bought, back, attended]) assert.ok(!lines.some((l) => l.startsWith(`Tarjeta #${gone} `)));
  assert.match(lines.at(-1)!, /interesados más, de menor valor/);
});

/** Un anuncio publicado de una pieza del inventario. */
async function soldAd(name: string, status: string) {
  const item = (await pool.query(`INSERT INTO price_items (account_id, code, name, price_min, status) VALUES ($1, $2, $3, 4250000, $4) RETURNING id`, [h.accountId, name.replaceAll(' ', '-'), name, status])).rows[0].id;
  const product = (await pool.query(`INSERT INTO creative_products (account_id, title, price, currency, source, source_ref) VALUES ($1, $2, '$42,500.00', 'MXN', 'inventario', $3) RETURNING id`, [h.accountId, name, item])).rows[0].id;
  const job = (await pool.query(`INSERT INTO creative_jobs (account_id, product_id, kind, status, idempotency_key, settled_at) VALUES ($1, $2, 'anuncios', 'done', $3, now()) RETURNING id`, [h.accountId, product, `llave-oficio-${name}`])).rows[0].id;
  const asset = (await pool.query(`INSERT INTO creative_assets (account_id, job_id, product_id, kind, motor_output_id, file_path, sha256, bytes) VALUES ($1, $2, $3, 'image', $4, $4, $5, 10) RETURNING id`, [h.accountId, job, product, `out-${name}`, 'd'.repeat(64)])).rows[0].id;
  const conn = (await pool.query(`INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name, synced_at) VALUES ($1, $2, 'meta', 'metaads', 'Motos', now()) RETURNING id`, [h.accountId, `of_${name}`])).rows[0].id;
  return (await pool.query(
    `INSERT INTO ad_whatsapp_drafts (account_id, connection_id, ad_account_id, asset_id, name, headline, body, daily_budget, currency, status, platform_campaign_id, platform_ad_id, launched_at, launch_price)
     VALUES ($1, $2, 'act_1', $3, $4, 'Moto', 'Escríbenos', 150, 'MXN', 'launched', $5, $5, now() - interval '3 days', '$42,500.00') RETURNING id`,
    [h.accountId, conn, asset, `Anuncio ${name}`, `c_${name}`])).rows[0].id as string;
}

t('Auditor: el anuncio de una pieza vendida se lo pasa a Campaña con su id, una vez; sin Campaña, al dueño', async () => {
  await only('auditor', 'campana');
  await soldAd('Moto libre', 'available');
  const draft = await soldAd('Moto vendida', 'sold');
  await turn('auditor');
  await turn('auditor');
  const sent = await tasks(`kind = 'hallazgo' AND title LIKE '%sigue publicado'`);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to_agent, 'campana');
  assert.ok(sent[0].payload.evidencia.includes(`anuncio_id: ${draft}`));
  await pool.query(`DELETE FROM team_tasks WHERE account_id = $1`, [h.accountId]);
  await only('auditor');
  await turn('auditor');
  const [mine] = await tasks(`kind = 'hallazgo' AND title LIKE '%sigue publicado'`);
  assert.equal(mine.to_agent, 'owner');
  assert.ok(!JSON.stringify(mine.payload).includes(draft), 'al dueño no se le enseña un id');
});

t('Probador: una ganadora sin cifras de la campaña en Meta no se acepta', async () => {
  const [a, b] = [await soldAd('Variante A', 'available'), await soldAd('Variante B', 'available')];
  const say = (extra = {}) => checkWinner(h.accountId, { prueba: 'Gancho', borrador_ganadora: a, borradores_perdedores: [b], ...extra });
  assert.match(await say(), /no están al día/);
  assert.match(await say({ borradores_perdedores: ['11111111-2222-4333-8444-555555555555'] }), /no se ha publicado/);
  assert.equal(await say({ borradores_perdedores: [] }), '', 'sin borradores que comparar (prueba solo en Meta) no opina');
  await only('probador', 'estratega');
  let answer = '';
  plans.probador = (req, step) => {
    if (step === 0) return call('pasar_tarea', { para: 'estratega', tipo: 'ganadora', titulo: 'Ganó A', datos: { prueba: 'Gancho', ganadora: 'A', motivo: 'Más chats', cifras: ['A 40'], borrador_ganadora: a, borradores_perdedores: [b] } });
    answer = lastTool(req);
    return 'Sigo esperando.';
  };
  await runAgent(deps, h.accountId, 'probador', 'horario');
  assert.match(answer, /Todavía no hay ganadora/);
  assert.equal((await tasks(`kind = 'ganadora'`)).length, 0);
});

t('Revisor y Orgánico: el precio inventado no se puede aprobar; el dictamen vuelve al momento con el texto', async () => {
  await only('organico', 'revisor_marca');
  const bad = 'Moto vendida a solo $39,900. Escríbenos.';
  const good = 'Moto libre en $42,500. Escríbenos.';
  let text = bad;
  plans.organico = (req, step) => {
    if (step > 0) return 'Mandé el texto a revisión.';
    if (/dictamen del Revisor/.test(userText(req))) return deliver({ resumen: 'Visto.' });
    return call('pasar_tarea', { para: 'revisor_marca', tipo: 'revision_marca', titulo: 'Publicación de la moto', datos: { que: 'Publicación', texto: text } });
  };
  let prompt = '', refused = '';
  plans.revisor_marca = (req, step) => {
    if (step === 0) { prompt = userText(req); return deliver({ dictamen: 'aprobado', motivos: [] }); }
    if (/No se puede aprobar/.test(lastTool(req))) { refused = lastTool(req); return deliver({ dictamen: 'bloquear', motivos: ['El precio real es $42,500'] }); }
    return 'Listo.';
  };
  await runAgent(deps, h.accountId, 'organico', 'horario');
  await runAgent(deps, h.accountId, 'revisor_marca', 'tarea');
  assert.match(prompt, /Revisión automática del texto[\s\S]*39,900/);
  assert.match(refused, /39,900/);
  let [notice] = await tasks(`kind = 'aviso'`);
  assert.deepEqual([notice.to_agent, notice.payload.dictamen, notice.payload.texto], ['organico', 'bloquear', bad]);
  assert.equal((await runAgent(deps, h.accountId, 'organico', 'tarea')).status, 'ok');
  assert.equal((await tasks(`kind = 'aviso'`))[0].status, 'done');

  text = good;
  prompt = '';
  await runAgent(deps, h.accountId, 'organico', 'horario');
  await runAgent(deps, h.accountId, 'revisor_marca', 'tarea');
  assert.ok(!/Revisión automática/.test(prompt), 'el precio real no marca nada');
  notice = (await tasks(`kind = 'aviso'`)).at(-1);
  assert.deepEqual([notice.payload.dictamen, notice.payload.texto], ['aprobado', good]);
});

t('Orgánico: con «cambios» corrige, espera el segundo dictamen y vuelve con el texto aprobado', async () => {
  await only('organico', 'revisor_marca');
  const fixed = 'Moto libre en $42,500. Escríbenos.';
  const seen: string[] = [];
  let refused = '';
  plans.organico = (req, step) => {
    const u = userText(req);
    if (step === 0) seen.push(u);
    if (/"texto_revisado"/.test(u)) return step ? 'Listo.' : deliver({ resumen: 'Publicación preparada.' });
    if (/dictamen del Revisor/.test(u)) {
      if (step === 0) return call('pasar_tarea', { para: 'revisor_marca', tipo: 'revision_marca', titulo: 'Moto, corregida', datos: { que: 'Publicación', texto: fixed } });
      if (step === 1) return deliver({ resumen: 'Ya la mandé.' });
      refused = lastTool(req);
      return 'Espero el dictamen.';
    }
    return step ? 'Listo.' : call('pasar_tarea', { para: 'revisor_marca', tipo: 'revision_marca', titulo: 'Moto', datos: { que: 'Publicación', texto: 'Moto en $39,900.' } });
  };
  plans.revisor_marca = (req, step) => step ? 'Listo.' : deliver(userText(req).includes('39,900') ? { dictamen: 'cambios', motivos: [fixed] } : { dictamen: 'aprobado', motivos: [] });
  await runAgent(deps, h.accountId, 'organico', 'horario');
  await runAgent(deps, h.accountId, 'revisor_marca', 'tarea');
  await runAgent(deps, h.accountId, 'organico', 'tarea');
  assert.match(refused, /falta el dictamen/);
  assert.equal((await tasks(`kind = 'aviso'`))[0].status, 'waiting');
  await runAgent(deps, h.accountId, 'revisor_marca', 'tarea');
  await runAgent(deps, h.accountId, 'organico', 'tarea');
  assert.ok(seen.at(-1)!.includes(fixed) && /aprobado/.test(seen.at(-1)!));
  const notices = await tasks(`kind = 'aviso'`);
  assert.deepEqual(notices.map((n) => n.status), ['done']);
});

t('Calidad de chats: con el Entrenador apagado sus notas se guardan igual (con ellas se mide y no se repite)', async () => {
  await only('calidad_chats');
  plans.calidad_chats = (_req, step) => step ? 'Listo.' : call('pasar_tarea', { para: 'entrenador', tipo: 'calificacion_chats', titulo: 'Notas de hoy', datos: { periodo: 'hoy', conversaciones: 1, promedio: 90, reprobadas: 0 } });
  await runAgent(deps, h.accountId, 'calidad_chats', 'horario');
  assert.equal((await tasks(`kind = 'calificacion_chats'`)).length, 1);
});

t('dentro de una tarea el dictamen vuelve por la tarea que esperaba, sin aviso aparte', async () => {
  await only('contenido', 'revisor_marca');
  const parent = await ts.sendTask({ accountId: h.accountId, from: 'owner', to: 'contenido', kind: 'brief_creativo', title: 'Foto', payload: { mensaje: 'm', publico: 'p', canal: 'redes' } });
  const review = await ts.sendTask({ accountId: h.accountId, from: 'contenido', to: 'revisor_marca', kind: 'revision_marca', title: 'Texto', payload: { que: 'x', texto: 'Hola' }, parentId: parent.id });
  await ts.deliverTask((await ts.claimTask(h.accountId, 'revisor_marca', review.id))!, { dictamen: 'aprobado', motivos: [] });
  assert.equal((await tasks(`kind = 'aviso'`)).length, 0);
});

t('nadie le pasa trabajo a un agente apagado, y cada uno sabe quién lo está', async () => {
  await only('jefe');
  let answer = '', system = '';
  plans.jefe = (req, step) => {
    system = String(req.messages[0].content);
    if (step === 0) return call('pasar_tarea', { para: 'estratega', tipo: 'plan', titulo: 'Vender', datos: { objetivo: 'Vender', pasos: ['Brief'] } });
    answer = lastTool(req);
    return 'Falta encender al Estratega.';
  };
  await runAgent(deps, h.accountId, 'jefe', 'horario');
  assert.match(answer, /Estratega está apagado/);
  assert.match(system, /Apagados \(no les mandes tareas[^)]*\): .*Estratega \(estratega\)/);
  assert.equal((await tasks()).length, 0);
});

t('lo que propuso y lo que decidió el dueño le llega en su siguiente turno; una propuesta espera 3 días', async () => {
  await only('inventario_precios');
  const item = (await pool.query(`SELECT id FROM price_items WHERE account_id = $1 AND name = 'Moto libre'`, [h.accountId])).rows[0].id;
  let prompt = '', inventory = '';
  plans.inventario_precios = (req, step) => {
    prompt = userText(req);
    if (step === 0) return { tool_calls: [{ name: 'cambiar_unidad', arguments: { unidad_id: item, ubicacion: 'Sucursal Norte' } }, { name: 'editar_lista_de_precios', arguments: { concepto_id: item, precio: 41000 } }, { name: 'ver_inventario', arguments: {} }] };
    inventory = lastTool(req);
    return 'Listo.';
  };
  await runAgent(deps, h.accountId, 'inventario_precios', 'horario');
  assert.ok(!/Lo que propusiste/.test(prompt), 'la primera vez no hay nada');
  assert.equal(JSON.parse(inventory).por_completar.sin_fotos.total, 3, 'sin contar la vendida');
  assert.ok(!('sin_ubicacion' in JSON.parse(inventory).por_completar), 'nadie usa ubicación: no le falta a nadie');
  const { rows: [p] } = await pool.query(`SELECT id, thread_id, EXTRACT(EPOCH FROM expires_at - now()) / 3600 AS hours FROM copilot_actions WHERE account_id = $1 AND tool = 'cambiar_unidad'`, [h.accountId]);
  assert.ok(Number(p.hours) > 71 && Number(p.hours) <= 72);
  // Mientras esperaba, la unidad se apartó: aprobar la tarjeta vieja no la pisa.
  await pool.query(`UPDATE price_items SET status = 'reserved' WHERE id = $1`, [item]);
  const stale = async (tool: string) => {
    const a = (await pool.query(`SELECT id, args_hash, preview FROM copilot_actions WHERE account_id = $1 AND tool = $2 AND status = 'proposed'`, [h.accountId, tool])).rows[0];
    const r = await owner('POST', `/api/copilot/actions/${a.id}/confirm`, { seen_hash: a.args_hash });
    const after = (await pool.query(`SELECT status, error FROM copilot_actions WHERE id = $1`, [a.id])).rows[0];
    assert.equal(after.status, 'failed', r.body);
    assert.match(after.error, /cambió desde que se propuso/);
    return a.preview;
  };
  await stale('cambiar_unidad');
  await pool.query(`UPDATE price_items SET price_min = 4400000 WHERE id = $1`, [item]);
  assert.deepEqual((await stale('editar_lista_de_precios')).lines, ['Precio: $42,500 MXN → $41,000 MXN']);
  assert.equal(Number((await pool.query(`SELECT price_min FROM price_items WHERE id = $1`, [item])).rows[0].price_min), 4400000, 'el precio nuevo no se pisa');
  await pool.query(`UPDATE price_items SET price_min = 4250000 WHERE id = $1`, [item]);
  await pool.query(`UPDATE price_items SET status = 'available' WHERE id = $1`, [item]);
  await pool.query(`UPDATE copilot_actions SET status = 'declined' WHERE id = $1`, [p.id]);
  await runAgent(deps, h.accountId, 'inventario_precios', 'horario');
  assert.match(prompt, /«Moto libre»[^\n]*RECHAZADA por el dueño/);
  assert.equal(await ownProposals(other, p.thread_id), '', 'otra cuenta no las ve');
});

t('una tarea larga llega completa: 3 variantes con su texto', async () => {
  await only('campana');
  const payload = { prueba: 'Gancho', variable: 'gancho', metrica: 'costo_por_chat', variantes: ['A', 'B', 'C'].map((n) => ({ nombre: n, texto: `${'x'.repeat(2500)} fin-${n}`, cambio: 'gancho' })) };
  await ts.sendTask({ accountId: h.accountId, from: 'probador', to: 'campana', kind: 'variantes', title: 'Variantes', payload });
  let prompt = '';
  plans.campana = (req, step) => { prompt = userText(req); return step ? 'Listo.' : deliver({ resumen: 'Vistas.' }); };
  await runAgent(deps, h.accountId, 'campana', 'tarea');
  for (const n of ['A', 'B', 'C']) assert.ok(prompt.includes(`fin-${n}`), n);
});

t('Calidad de chats: muestra sin calificar, primero lo perdido, sin texto de clientes ni chats de otra cuenta', async () => {
  await pool.query(`DELETE FROM pipeline_cards WHERE account_id = $1`, [h.accountId]);
  await pool.query(`DELETE FROM conversations WHERE account_id = $1`, [h.accountId]);
  const talk = { messages: [['customer', 9], ['bot', 9], ['customer', 8], ['bot', 8]] as ['customer' | 'bot', number][] };
  const won = await chat(talk); await card(won, 'ganado');
  const open = await chat(talk);
  const lost = await chat(talk); await card(lost, 'perdido');
  await chat({ messages: [['customer', 9], ['bot', 9]] }); // un solo mensaje: no dice nada
  await chat({ messages: [['customer', 1], ['customer', 0], ['bot', 0]] }); // sigue platicando
  const s = await chatSample(h.accountId, 7, 10);
  assert.deepEqual(s.chats.map((c) => [c.conversacion_id, c.resultado]), [[lost, 'perdido'], [open, 'sin venta'], [won, 'vendido']]);
  assert.ok(!JSON.stringify(s).includes('texto'));
  await pool.query(`INSERT INTO team_tasks (account_id, kind, from_agent, to_agent, title, payload) VALUES ($1, 'calificacion_chats', 'calidad_chats', 'entrenador', 'x', $2)`,
    [h.accountId, JSON.stringify({ calificadas: [{ conversacion_id: lost, calificacion: 40, reprobada: true }] })]);
  assert.deepEqual((await chatSample(h.accountId, 7, 10)).chats.map((c) => c.conversacion_id), [open, won]);
  assert.equal((await chatSample(other, 7, 10)).chats.length, 0);
});

t('Orgánico: qué publicación destacó sale de las cifras de la red; con pocos días no opina', async () => {
  const red = (await pool.query(`INSERT INTO social_accounts (account_id, zernio_account_id, profile_id, platform, username, status) VALUES ($1, 'acc_oficio', 'prof', 'instagram', 'motos', 'active') RETURNING id`, [h.accountId])).rows[0].id;
  const day = (ago: number, engagement: number) => pool.query(`INSERT INTO social_account_stats (social_account_id, account_id, day, engagement) VALUES ($1, $2, (now() AT TIME ZONE 'UTC')::date - $3::int, $4)`, [red, h.accountId, ago, engagement]);
  const post = async (text: string, ago: number) => {
    const id = (await pool.query(`INSERT INTO social_publications (account_id, status, text, published_at) VALUES ($1, 'publicada', $2, now() - make_interval(days => $3)) RETURNING id`, [h.accountId, text, ago])).rows[0].id;
    await pool.query(`INSERT INTO social_publication_targets (publication_id, account_id, social_account_id, zernio_account_id, platform, status, published_at) VALUES ($1, $2, $3, 'acc_oficio', 'instagram', 'publicada', now() - make_interval(days => $4))`, [id, h.accountId, red, ago]);
  };
  await post('Comparativa de motos', 3);
  await post('Foto del local', 5);
  await day(3, 90); await day(5, 10);
  let r = await socialResults(h.accountId, 30);
  assert.ok(r.publicaciones.every((p) => 'comparacion' in p), 'dos días no son un promedio');
  for (const ago of [1, 2, 4, 6, 7]) await day(ago, 10);
  r = await socialResults(h.accountId, 30);
  assert.deepEqual(r.publicaciones.map((p) => [p.texto, (p as any).destaca]), [['Comparativa de motos', true], ['Foto del local', false]]);
  assert.equal((await socialResults(other, 30)).publicaciones.length, 0);
});

t('Jefe: su revisión puede ver el panorama del negocio, sin que quede nada por aprobar', async () => {
  await only('jefe');
  let answer = '';
  plans.jefe = (req, step) => {
    if (step === 0) return call('ver_panorama', {});
    answer = lastTool(req);
    return 'Revisé el panorama.';
  };
  assert.equal((await runAgent(deps, h.accountId, 'jefe', 'horario')).status, 'ok');
  assert.match(answer, /no_cuadra/);
  assert.match(answer, /espera_a_una_persona/);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM copilot_actions WHERE account_id = $1 AND tool = 'ver_panorama' AND risk <> 'read'`, [h.accountId])).rows[0].n, 0);
});
