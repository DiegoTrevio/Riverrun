/**
 * Regresiones del Equipo de agentes y el circuito de publicidad:
 *  - Aprobación y lectura de hilos del Equipo por cuenta maestra (superadmin) y segundos administradores,
 *    incluso cuando `copilot_enabled = false`, manteniendo privados los hilos personales y bloqueados a agentes/otras cuentas.
 *  - Fallback a superadmin cuando un perfil aún no tiene administrador local.
 *  - `pedir_contenido`: trabajos gratuitos (`worst_usd = 0`), estimado real (`est.usd`), y enrutado automático de tipos de
 *    Publicidad (`anuncios`, `conceptos`, etc.) aunque `apartado` se omita.
 *  - `preparar_anuncio_whatsapp`: vista previa legible en modo `approve` (con cuenta, moneda, presupuesto y texto completo).
 *  - `teamSetup`: reconoce WhatsApp Business oficial por Zernio (`type = 'zernio'`, `platform = 'whatsapp'`).
 *  - `contracts`: valida `pieza_ids` y `variantes[].pieza_id` contra `creative_assets` de la cuenta.
 *  - `wakeParent`: dispara el despertar al instante cuando una subtarea reabre una tarea en espera.
 *  - `channels/meta`: extrae la atribución `ad` de webhooks directos de Messenger e Instagram (mensaje y postback, nunca eco).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fake, fakeUrl } from './creative-fake.js';

process.env.MFA_REQUIRED = 'false';
process.env.MOTOR_URL = fakeUrl;
process.env.MOTOR_TOKEN = fake.token;

const { createHarness, dbAvailable, pool, zer } = await import('./harness.js');
const { config } = await import('../src/config.js');
const { COPILOT_TOOLS } = await import('../src/copilot/tools/index.js');
const { runAgent } = await import('../src/team/runner.js');
const ts = await import('../src/team/store.js');
const { instagramAdapter, messengerAdapter } = await import('../src/channels/meta.js');

type AiReq = import('./harness.js').Req;
const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
const stepOf = (req: AiReq) => req.messages.filter((m) => m.role === 'assistant').length;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

let h: Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<typeof h.loginAs>>;
let admin1: Session;
let admin2: Session;
let agentUser: Session;
let otherAdmin: Session;
let accountB = '';
let productId = '';
let deps: import('../src/team/runner.js').TeamDeps;

async function createAsset(accountId: string, prodId: string, file: string) {
  const job = (await pool.query(
    `INSERT INTO creative_jobs (account_id, product_id, kind, status, idempotency_key, settled_at)
     VALUES ($1, $2, 'anuncios', 'done', $3, now()) RETURNING id`,
    [accountId, prodId, `fix-${accountId.slice(0, 8)}-${file}`],
  )).rows[0].id as string;
  const rel = `${accountId}/creativo/${file}`;
  fs.mkdirSync(path.join(config.uploadsDir, accountId, 'creativo'), { recursive: true });
  fs.writeFileSync(path.join(config.uploadsDir, rel), PNG);
  return (await pool.query(
    `INSERT INTO creative_assets (account_id, job_id, product_id, kind, motor_output_id, file_path, sha256, bytes)
     VALUES ($1, $2, $3, 'image', $4, $5, $6, $7) RETURNING id`,
    [accountId, job, prodId, `out-${file}`, rel, 'a'.repeat(64), PNG.length],
  )).rows[0].id as string;
}

before(async () => {
  if (!ok) return;
  fake.reset();
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'admin1@fix.mx', name: 'Admin Uno', password: 'Fx-518-Qa-719-Vx', role: 'admin' });
  await h.addUser({ account_id: h.accountId, email: 'admin2@fix.mx', name: 'Admin Dos', password: 'Fx-518-Qa-719-Vx', role: 'admin' });
  await h.addUser({ account_id: h.accountId, email: 'agente@fix.mx', name: 'Agente', password: 'Fx-518-Qa-719-Vx', role: 'agent' });
  const b = await h.addAccount({ name: 'Otro negocio', admin: { email: 'otra@fix.mx', name: 'Otra', password: 'Fx-518-Qa-719-Vx' } });
  accountB = b.id;
  await pool.query('UPDATE users SET email_verified_at = now()');
  admin1 = await h.loginAs('admin1@fix.mx', 'Fx-518-Qa-719-Vx');
  admin2 = await h.loginAs('admin2@fix.mx', 'Fx-518-Qa-719-Vx');
  agentUser = await h.loginAs('agente@fix.mx', 'Fx-518-Qa-719-Vx');
  otherAdmin = await h.loginAs('otra@fix.mx', 'Fx-518-Qa-719-Vx');
  await pool.query(`UPDATE accounts SET creative_enabled = true WHERE id = $1`, [h.accountId]);
  productId = (await pool.query(
    `INSERT INTO creative_products (account_id, title, price, currency) VALUES ($1, 'Tenis Runner', '1290', 'MXN') RETURNING id`,
    [h.accountId],
  )).rows[0].id as string;
  deps = { ai: h.ai as any, tools: COPILOT_TOOLS, inject: (o) => h.app.inject(o).then((r) => ({ statusCode: r.statusCode, body: r.body })) };
});

after(async () => {
  ts.onTaskSent(null);
  if (h) await h.app.close();
});

t('superadmin y segundo admin ven y aprueban propuestas del Equipo incluso con copilot_enabled = false; hilos personales siguen privados', async () => {
  // Primero creamos un hilo personal de admin1 mientras el Copiloto está encendido.
  await pool.query(`UPDATE accounts SET copilot_enabled = true WHERE id = $1`, [h.accountId]);
  const personalRes = await admin1('POST', '/api/copilot/threads', { title: 'Privado de Admin Uno' });
  assert.equal(personalRes.statusCode, 200, personalRes.body);
  const personalThreadId = personalRes.json().id as string;

  // Apagamos el Copiloto de la cuenta: el Equipo debe poder seguir aprobándose sin encender Copiloto.
  await pool.query(`UPDATE accounts SET copilot_enabled = false WHERE id = $1`, [h.accountId]);
  assert.equal((await admin1('POST', '/api/copilot/threads', { title: 'Bloqueado' })).statusCode, 403);
  assert.equal((await admin1('GET', `/api/copilot/threads/${personalThreadId}`)).statusCode, 403);

  // Encendemos Contenido y corremos un pedido de pago con est.usd distinto a worst_usd.
  assert.equal((await admin1('PUT', '/api/team/agents/contenido', { enabled: true })).statusCode, 200);
  const task1 = await admin1('POST', '/api/team/tasks', {
    to: 'contenido', kind: 'brief_creativo', title: 'Fotos del tenis',
    payload: { producto_id: productId, mensaje: 'Corre ligero', publico: 'Corredores', canal: 'anuncio_whatsapp' },
  });
  assert.equal(task1.statusCode, 200, task1.body);

  fake.estimate = { usd: 0.16, worst_usd: 0.32, free: false, items: [{ what: 'imagen', usd: 0.16 }], blocked: null };
  h.setCopilotScript((req: AiReq) => {
    if (stepOf(req) === 0) {
      return { tool_calls: [{ name: 'pedir_contenido', arguments: { apartado: 'contenido', tipo: 'variaciones', producto_id: productId, opciones: { cantidad: 2, formato: '4:5' } } }] };
    }
    if (stepOf(req) === 1) return { tool_calls: [{ name: 'entregar_tarea', arguments: { resultado: { resumen: 'Propuse las fotos.' } } }] };
    return 'Listo.';
  });
  const out = await runAgent(deps, h.accountId, 'contenido', 'tarea');
  assert.equal(out.status, 'ok', JSON.stringify(out));

  const { rows: [ag] } = await pool.query(`SELECT thread_id FROM team_agents WHERE account_id = $1 AND role = 'contenido'`, [h.accountId]);
  const teamThreadId = ag.thread_id as string;
  const { rows: [proposal] } = await pool.query(
    `SELECT id, args_hash, preview FROM copilot_actions WHERE account_id = $1 AND thread_id = $2 AND tool = 'pedir_contenido' ORDER BY created_at DESC LIMIT 1`,
    [h.accountId, teamThreadId],
  );
  // Verifica que el estimado real (0.16 USD) se muestre distinto del máximo (0.32 USD).
  assert.match((proposal.preview.lines as string[])[0], /0\.16 USD.*0\.32 USD/);

  // Segundo admin ve el hilo del Equipo incluso con copilot_enabled = false, mientras listar hilos del Copiloto sigue dando 403.
  assert.equal((await admin2('GET', `/api/copilot/threads/${teamThreadId}`)).statusCode, 200);
  assert.equal((await admin2('GET', '/api/copilot/threads')).statusCode, 403);

  // Agente y otro negocio no ven el hilo del Equipo ni pueden confirmar (403 con Copiloto apagado; 404 con Copiloto encendido).
  assert.equal((await agentUser('GET', `/api/copilot/threads/${teamThreadId}`)).statusCode, 403);
  assert.equal((await agentUser('POST', `/api/copilot/actions/${proposal.id}/confirm`, { seen_hash: proposal.args_hash })).statusCode, 403);
  assert.equal((await otherAdmin('GET', `/api/copilot/threads/${teamThreadId}`)).statusCode, 404);
  assert.equal((await otherAdmin('POST', `/api/copilot/actions/${proposal.id}/confirm`, { seen_hash: proposal.args_hash })).statusCode, 404);

  // Superadmin (cuenta maestra) abre el hilo y aprueba la propuesta del Equipo aunque copilot_enabled = false.
  const superThread = await h.authed('GET', `/api/copilot/threads/${teamThreadId}?account_id=${h.accountId}`);
  assert.equal(superThread.statusCode, 200, superThread.body);
  const superConfirm = await h.authed('POST', `/api/copilot/actions/${proposal.id}/confirm?account_id=${h.accountId}`, { seen_hash: proposal.args_hash });
  assert.equal(superConfirm.statusCode, 200, superConfirm.body);
  assert.equal(fake.jobs.size, 1, 'superadmin confirmó el pedido de contenido');

  // Con copilot_enabled = true: admin2 ve el hilo del Equipo en la lista, pero el hilo personal de admin1 sigue siendo privado
  // para admin2 y superadmin, y un agente recibe 404 en el hilo del Equipo.
  await pool.query(`UPDATE accounts SET copilot_enabled = true WHERE id = $1`, [h.accountId]);
  const list2 = await admin2('GET', '/api/copilot/threads');
  assert.equal(list2.statusCode, 200, list2.body);
  assert.ok(list2.json().some((x: any) => x.id === teamThreadId), 'admin2 ve hilos del Equipo en la lista');
  assert.ok(!list2.json().some((x: any) => x.id === personalThreadId), 'admin2 no ve el hilo personal de admin1');
  assert.equal((await admin2('GET', `/api/copilot/threads/${personalThreadId}`)).statusCode, 404);
  assert.equal((await h.authed('GET', `/api/copilot/threads/${personalThreadId}?account_id=${h.accountId}`)).statusCode, 404);
  assert.equal((await agentUser('GET', `/api/copilot/threads/${teamThreadId}`)).statusCode, 404);

  // Segundo admin también puede rechazar otra propuesta del Equipo cuando copilot_enabled = false.
  await pool.query(`UPDATE accounts SET copilot_enabled = false WHERE id = $1`, [h.accountId]);
  const task2 = await admin2('POST', '/api/team/tasks', {
    to: 'contenido', kind: 'brief_creativo', title: 'Otra tanda',
    payload: { producto_id: productId, mensaje: 'Otra', publico: 'Todos', canal: 'redes' },
  });
  assert.equal(task2.statusCode, 200, task2.body);
  const out2 = await runAgent(deps, h.accountId, 'contenido', 'tarea');
  assert.equal(out2.status, 'ok', JSON.stringify(out2));
  const { rows: [proposal2] } = await pool.query(
    `SELECT id FROM copilot_actions WHERE account_id = $1 AND thread_id = $2 AND status = 'proposed' ORDER BY created_at DESC LIMIT 1`,
    [h.accountId, teamThreadId],
  );
  const dec = await admin2('POST', `/api/copilot/actions/${proposal2.id}/decline`, {});
  assert.equal(dec.statusCode, 200, dec.body);
  assert.equal(dec.json().status, 'declined');
  await pool.query(`UPDATE accounts SET copilot_enabled = true WHERE id = $1`, [h.accountId]);
});

t('pedir_contenido permite trabajos gratuitos (worst_usd = 0) y enruta tipos de Publicidad automáticamente aunque apartado sea contenido', async () => {
  fake.reset();
  await pool.query(`UPDATE creative_jobs SET status = 'done' WHERE product_id = $1`, [productId]);
  // Trabajo gratuito de Publicidad (`anuncios`) pedido con apartado = 'contenido' (el default).
  fake.estimate = { usd: 0, worst_usd: 0, free: true, items: [], blocked: null };

  const task = await admin1('POST', '/api/team/tasks', {
    to: 'contenido', kind: 'brief_creativo', title: 'Anuncios gratis ya generados',
    payload: { producto_id: productId, mensaje: 'Lanzamiento', publico: 'Deportistas', canal: 'anuncio_whatsapp' },
  });
  assert.equal(task.statusCode, 200, task.body);

  h.setCopilotScript((req: AiReq) => {
    if (stepOf(req) === 0) {
      return { tool_calls: [{ name: 'pedir_contenido', arguments: { tipo: 'anuncios', producto_id: productId, opciones: { plataformas: ['meta'], objetivo: 'whatsapp' } } }] };
    }
    if (stepOf(req) === 1) return { tool_calls: [{ name: 'entregar_tarea', arguments: { resultado: { resumen: 'Propuse los anuncios.' } } }] };
    return 'Listo.';
  });
  const out = await runAgent(deps, h.accountId, 'contenido', 'tarea');
  assert.equal(out.status, 'ok', JSON.stringify(out));

  const { rows: [proposal] } = await pool.query(
    `SELECT id, args_hash, preview FROM copilot_actions WHERE account_id = $1 AND tool = 'pedir_contenido' AND status = 'proposed' ORDER BY created_at DESC LIMIT 1`,
    [h.accountId],
  );
  assert.ok(proposal, 'la propuesta se creó sin 400 por apartado');
  assert.match(proposal.preview.title, /Publicidad.*sin costo/i);
  assert.equal(proposal.preview.meta.worst_usd, 0);

  const confirm = await admin1('POST', `/api/copilot/actions/${proposal.id}/confirm`, { seen_hash: proposal.args_hash });
  assert.equal(confirm.statusCode, 200, confirm.body);
  const { rows: [done] } = await pool.query(`SELECT status, error FROM copilot_actions WHERE id = $1`, [proposal.id]);
  assert.equal(done.status, 'done', JSON.stringify(done.error));
  assert.equal(fake.jobs.size, 1, 'el motor recibió el trabajo gratuito de publicidad');
  assert.equal([...fake.jobs.values()][0].kind, 'anuncios');
});

t('perfil sin administrador local usa el fallback de superadmin y corre agentes correctamente', async () => {
  const noAdmin = await h.addAccount({ name: 'Perfil sin admin' });
  const en = await h.authed('PUT', `/api/team/agents/estratega?account_id=${noAdmin.id}`, { enabled: true });
  assert.equal(en.statusCode, 200, en.body);
  const tk = await h.authed('POST', `/api/team/tasks?account_id=${noAdmin.id}`, {
    to: 'estratega', kind: 'plan', title: 'Plan inicial',
    payload: { objetivo: 'Captar interesados', pasos: ['Definir ángulo'] },
  });
  assert.equal(tk.statusCode, 200, tk.body);
  h.setCopilotScript(() => ({ tool_calls: [{ name: 'entregar_tarea', arguments: { resultado: { resumen: 'Plan listo sin admin local.' } } }] }));
  const out = await runAgent(deps, noAdmin.id, 'estratega', 'tarea');
  assert.equal(out.status, 'ok', JSON.stringify(out));
  const row = (await pool.query(`SELECT status FROM team_tasks WHERE id = $1`, [tk.json().task.id])).rows[0];
  assert.equal(row.status, 'done');
});

t('preparar_anuncio_whatsapp muestra vista previa legible en modo approve y se aprueba limpio', async () => {
  const assetId = await createAsset(h.accountId, productId, 'promo-wa.png');
  zer.accounts.set('z_meta_fix', { _id: 'z_meta_fix', platform: 'metaads', profileId: 'p', username: 'runner', displayName: 'Runner MX', isActive: true });
  const connId = (await pool.query(
    `INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name) VALUES ($1, 'z_meta_fix', 'meta', 'metaads', 'Runner MX') RETURNING id`,
    [h.accountId],
  )).rows[0].id as string;
  await pool.query(
    `INSERT INTO ad_accounts (connection_id, account_id, platform_id, name, currency) VALUES ($1, $2, 'act_runner', 'Runner Ads', 'MXN')`,
    [connId, h.accountId],
  );

  // El envío gratis lo dice el negocio: sin eso, el anuncio no se propone (team-handoff.test.ts).
  await pool.query(`UPDATE creative_products SET description = 'Tenis Runner con envío gratis' WHERE id = $1`, [productId]);
  assert.equal((await admin1('PUT', '/api/team/agents/campana', { enabled: true, autonomy: 'approve' })).statusCode, 200);
  const tk = await ts.sendTask({
    accountId: h.accountId, from: 'contenido', to: 'campana', kind: 'pieza_lista', title: 'Listo para armar anuncio',
    payload: { que: 'Anuncio Runner', texto: 'Escríbenos por WhatsApp y recibe envío gratis hoy.', pieza_ids: [assetId] },
  });
  assert.ok(tk.id);

  h.setCopilotScript((req: AiReq) => {
    if (stepOf(req) === 0) {
      return {
        tool_calls: [{
          name: 'preparar_anuncio_whatsapp',
          arguments: {
            conexion_id: connId, cuenta_id: 'act_runner', pieza_id: assetId, nombre: 'Lanzamiento Runner',
            titulo: 'Corre sin límites', texto: 'Escríbenos por WhatsApp y recibe envío gratis hoy.',
            presupuesto_diario: 200, paises: ['MX'], edad_min: 22, edad_max: 45,
            bienvenida: '¡Hola! ¿Qué talla buscas?', texto_escrito: 'Quiero los tenis Runner',
          },
        }],
      };
    }
    if (stepOf(req) === 1) return { tool_calls: [{ name: 'entregar_tarea', arguments: { resultado: { resumen: 'Propuse el borrador.' } } }] };
    return 'Listo.';
  });

  const out = await runAgent(deps, h.accountId, 'campana', 'tarea');
  assert.equal(out.status, 'ok', JSON.stringify(out));

  const { rows: [prop] } = await pool.query(
    `SELECT id, args_hash, preview FROM copilot_actions WHERE account_id = $1 AND tool = 'preparar_anuncio_whatsapp' ORDER BY created_at DESC LIMIT 1`,
    [h.accountId],
  );
  assert.ok(prop, 'se creó la propuesta en modo approve');
  assert.equal(prop.preview.title, 'Armar anuncio a WhatsApp «Lanzamiento Runner»');
  assert.ok((prop.preview.lines as string[]).some((l) => l.includes('Runner Ads')));
  assert.ok((prop.preview.lines as string[]).some((l) => l.includes('200 MXN/día')));
  assert.equal(prop.preview.quote, 'Escríbenos por WhatsApp y recibe envío gratis hoy.');

  // Superadmin aprueba el borrador y se crea + revisa con Meta.
  const okConfirm = await h.authed('POST', `/api/copilot/actions/${prop.id}/confirm?account_id=${h.accountId}`, { seen_hash: prop.args_hash });
  assert.equal(okConfirm.statusCode, 200, okConfirm.body);
  const { rows: drafts } = await pool.query(`SELECT name FROM ad_whatsapp_drafts WHERE account_id = $1`, [h.accountId]);
  assert.ok(drafts.some((d) => d.name === 'Lanzamiento Runner'));
});

t('teamSetup detecta WhatsApp Business oficial conectado por Zernio', async () => {
  const waAcc = await h.addAccount({ name: 'Negocio WA Oficial', admin: { email: 'waoficial@fix.mx', name: 'WA', password: 'Fx-518-Qa-719-Vx' } });
  await pool.query('UPDATE users SET email_verified_at = now()');
  await pool.query(
    `INSERT INTO channels (account_id, type, name, config, connection_state, webhook_token)
     VALUES ($1, 'zernio', 'WhatsApp Oficial', '{"platform":"whatsapp","zernio_account_id":"z_wa_1"}'::jsonb, 'open', 'tok-wa-oficial')`,
    [waAcc.id],
  );
  const waOwner = await h.loginAs('waoficial@fix.mx', 'Fx-518-Qa-719-Vx');
  const r = await waOwner('GET', '/api/team/setup');
  assert.equal(r.statusCode, 200, r.body);
  const waStep = r.json().items.find((s: any) => s.key === 'whatsapp');
  assert.equal(waStep?.done, true, 'reconoce WhatsApp oficial vía Zernio');
});

t('contracts valida pieza_ids y variantes[].pieza_id contra creative_assets de la cuenta', async () => {
  const prodB = (await pool.query(`INSERT INTO creative_products (account_id, title) VALUES ($1, 'Ajeno') RETURNING id`, [accountB])).rows[0].id as string;
  const foreignAsset = await createAsset(accountB, prodB, 'ajeno.png');
  const ownAsset = await createAsset(h.accountId, productId, 'propio.png');
  const fakeUuid = '11111111-2222-4333-8444-555555555555';

  // pieza_lista con id inexistente y con id de otro negocio -> rechazados
  await assert.rejects(
    ts.sendTask({ accountId: h.accountId, from: 'contenido', to: 'campana', kind: 'pieza_lista', title: 'Falsa', payload: { que: 'Anuncio', texto: 'Hola', pieza_ids: [fakeUuid] } }),
    /piezas no existe/,
  );
  await assert.rejects(
    ts.sendTask({ accountId: h.accountId, from: 'contenido', to: 'campana', kind: 'pieza_lista', title: 'Ajena', payload: { que: 'Anuncio', texto: 'Hola', pieza_ids: [foreignAsset] } }),
    /piezas no existe/,
  );
  // revision_marca con id ajeno -> rechazado
  await assert.rejects(
    ts.sendTask({ accountId: h.accountId, from: 'contenido', to: 'revisor_marca', kind: 'revision_marca', title: 'Rev ajena', payload: { que: 'Anuncio', texto: 'Hola', pieza_ids: [foreignAsset] } }),
    /piezas no existe/,
  );
  // variantes con pieza_id inexistente -> rechazado
  await assert.rejects(
    ts.sendTask({
      accountId: h.accountId, from: 'probador', to: 'campana', kind: 'variantes', title: 'Vars falsas',
      payload: {
        prueba: 'Probar gancho',
        variable: 'gancho',
        metrica: 'costo_por_chat',
        variantes: [
          { nombre: 'A', texto: 'X1', cambio: 'Gancho A', pieza_id: ownAsset },
          { nombre: 'B', texto: 'X2', cambio: 'Gancho B', pieza_id: fakeUuid },
        ],
      },
    }),
    /piezas no existe/,
  );
  // Con piezas propias válidas -> aceptado
  const valid = await ts.sendTask({
    accountId: h.accountId, from: 'probador', to: 'campana', kind: 'variantes', title: 'Vars válidas',
    payload: {
      prueba: 'Probar gancho',
      variable: 'gancho',
      metrica: 'costo_por_chat',
      variantes: [
        { nombre: 'A', texto: 'X1', cambio: 'Gancho A', pieza_id: ownAsset },
        { nombre: 'B', texto: 'X2', cambio: 'Gancho B', pieza_id: ownAsset },
      ],
    },
  });
  assert.ok(valid.id);
});

t('wakeParent dispara el despertar al instante cuando la subtarea reabre a su padre', async () => {
  const woke: Array<{ accountId: string; role: string }> = [];
  ts.onTaskSent((accountId, role) => woke.push({ accountId, role }));

  const parent = await ts.sendTask({
    accountId: h.accountId, from: 'owner', to: 'jefe', kind: 'objetivo', title: 'Meta con subtarea',
    payload: { objetivo: 'Probar wakeup de padre' },
  });
  const child = await ts.sendTask({
    accountId: h.accountId, from: 'jefe', to: 'estratega', kind: 'plan', title: 'Subtarea',
    payload: { objetivo: 'Submeta', pasos: ['Paso 1'] }, parentId: parent.id,
  });
  await pool.query(`UPDATE team_tasks SET status = 'waiting' WHERE id = $1`, [parent.id]);
  const claimed = await ts.claimTask(h.accountId, 'estratega', child.id);
  assert.ok(claimed);
  woke.length = 0;

  assert.equal(await ts.deliverTask(claimed, { resumen: 'Subtarea lista' }), true);
  const parentRow = (await pool.query(`SELECT status FROM team_tasks WHERE id = $1`, [parent.id])).rows[0];
  assert.equal(parentRow.status, 'open');
  assert.deepEqual(woke, [{ accountId: h.accountId, role: 'jefe' }]);
  ts.onTaskSent(null);
});

test('channels/meta extrae atribución de anuncio (referral) en mensajes y postbacks directos, nunca en ecos', () => {
  const channel = { id: 'ch1', account_id: 'acc1', type: 'messenger', name: 'FB', config: { page_id: 'page_1' } } as any;
  const parsed = messengerAdapter.parse({
    channel,
    body: {
      object: 'page',
      entry: [{
        id: 'page_1',
        messaging: [
          {
            sender: { id: 'u1' }, recipient: { id: 'page_1' }, timestamp: 1700000000000,
            message: { mid: 'm1', text: 'Info del anuncio' },
            referral: { ad_id: '2385000111', source: 'ADS', type: 'OPEN_THREAD', referer_uri: 'https://fb.me/ad1', ads_context_data: { ad_title: 'Promo directa' } },
          },
          {
            sender: { id: 'u2' }, recipient: { id: 'page_1' }, timestamp: 1700000001000,
            postback: {
              mid: 'm2', title: 'Empezar', payload: 'START',
              referral: { ad_id: '2385000222', source: 'ADS', type: 'OPEN_THREAD' },
            },
          },
          {
            sender: { id: 'page_1' }, recipient: { id: 'u1' }, timestamp: 1700000002000,
            message: { mid: 'm3', is_echo: true, text: 'Eco del bot' },
            referral: { ad_id: '2385000999', source: 'ADS' },
          },
        ],
      }],
    },
  });
  assert.equal(parsed.messages.length, 3);
  assert.deepEqual(parsed.messages[0].ad, { adId: '2385000111', sourceUrl: 'https://fb.me/ad1', headline: 'Promo directa' });
  assert.deepEqual(parsed.messages[1].ad, { adId: '2385000222' });
  assert.equal(parsed.messages[2].ad, undefined, 'un eco nunca atribuye un anuncio');

  const igChannel = { id: 'ch2', account_id: 'acc1', type: 'instagram', name: 'IG', config: { account_id: 'ig_1' } } as any;
  const igParsed = instagramAdapter.parse({
    channel: igChannel,
    body: {
      object: 'instagram',
      entry: [{
        id: 'ig_1',
        messaging: [{
          sender: { id: 'ig_u1' }, recipient: { id: 'ig_1' }, timestamp: 1700000003000,
          message: { mid: 'igm1', attachments: [{ type: 'image', payload: { url: 'https://cdn.example.com/a.jpg' } }] },
          referral: { ad_id: '2385000333', source: 'ADS' },
        }],
      }],
    },
  });
  assert.equal(igParsed.messages.length, 1);
  assert.deepEqual(igParsed.messages[0].ad, { adId: '2385000333' });
});

t('subida manual de fotos y videos en Anuncios funciona sin motor creativo y sirve para armar y revisar anuncios', async () => {
  const manualAcc = await h.addAccount({ name: 'Sin motor creativo', admin: { email: 'sinmotor@fix.mx', name: 'SinMotor', password: 'Fx-518-Qa-719-Vx' } });
  await pool.query('UPDATE users SET email_verified_at = now()');
  await pool.query(`UPDATE accounts SET creative_enabled = false WHERE id = $1`, [manualAcc.id]);
  const owner = await h.loginAs('sinmotor@fix.mx', 'Fx-518-Qa-719-Vx');

  const upload = (name: string, bytes: Buffer, mime: string) => {
    const boundary = '----RiverrunManualTest123';
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return h.app.inject({
      method: 'POST', url: '/api/ads/whatsapp/assets', payload: body,
      headers: { cookie: owner.cookie, 'content-type': `multipart/form-data; boundary=${boundary}` },
    });
  };

  // Archivo no válido (SVG/HTML) -> 400
  const bad = await upload('malo.svg', Buffer.from('<svg><script>alert(1)</script></svg>'), 'image/svg+xml');
  assert.equal(bad.statusCode, 400, bad.body);

  // Foto PNG y video MP4 válidos -> 200
  const upImg = await upload('promo-manual.png', PNG, 'image/png');
  assert.equal(upImg.statusCode, 200, upImg.body);
  const img = upImg.json();
  assert.equal(img.kind, 'image');
  assert.equal(img.manual, true);
  assert.equal(img.name, 'promo-manual.png');

  const MP4 = Buffer.concat([Buffer.from('0000001866747970', 'hex'), Buffer.from('mp42'), Buffer.alloc(16)]);
  const upVid = await upload('reel-manual.mp4', MP4, 'video/mp4');
  assert.equal(upVid.statusCode, 200, upVid.body);
  const vid = upVid.json();
  assert.equal(vid.kind, 'video');
  assert.equal(vid.manual, true);

  // Visible en Anuncios y en /api/advertising/assets (pero NO en /api/creative/assets).
  const wa = await owner('GET', '/api/ads/whatsapp');
  assert.equal(wa.statusCode, 200, wa.body);
  assert.equal(wa.json().assets.length, 2);
  assert.ok(wa.json().assets.some((a: any) => a.id === img.id && a.name === 'promo-manual.png' && a.manual === true));
  // La vista previa del panel usa la dirección que manda el servidor, que sí sirve la pieza (antes daba 404 al recargar).
  const imgUrl = wa.json().assets.find((a: any) => a.id === img.id).url;
  assert.equal(imgUrl, `/api/advertising/assets/${img.id}/file`);
  assert.equal((await owner('GET', imgUrl)).statusCode, 200);

  const pubAssets = await owner('GET', '/api/advertising/assets');
  assert.equal(pubAssets.statusCode, 200, pubAssets.body);
  assert.equal(pubAssets.json().length, 2);
  const fileRes = await owner('GET', `/api/advertising/assets/${img.id}/file`);
  assert.equal(fileRes.statusCode, 200);
  const creAssets = await owner('GET', '/api/creative/assets');
  assert.equal(creAssets.statusCode, 200);
  assert.equal(creAssets.json().length, 0, 'las piezas manuales de anuncios no contaminan Contenido');

  // Con la foto subida a mano, se arma y revisa un borrador de anuncio a WhatsApp con Meta.
  zer.accounts.set('z_meta_manual', { _id: 'z_meta_manual', platform: 'metaads', profileId: 'p', username: 'manual', displayName: 'Manual MX', isActive: true });
  const connId = (await pool.query(
    `INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name) VALUES ($1, 'z_meta_manual', 'meta', 'metaads', 'Manual MX') RETURNING id`,
    [manualAcc.id],
  )).rows[0].id as string;
  await pool.query(`INSERT INTO ad_accounts (connection_id, account_id, platform_id, name, currency) VALUES ($1, $2, 'act_manual', 'Manual Ads', 'MXN')`, [connId, manualAcc.id]);

  const draftRes = await owner('POST', '/api/ads/whatsapp', {
    connection_id: connId, ad_account_id: 'act_manual', asset_id: img.id, name: 'Anuncio foto propia',
    headline: 'Promo directa', body: 'Escríbenos por WhatsApp hoy mismo.', daily_budget: 120, countries: ['MX'], age_min: 18, age_max: 65,
  });
  assert.equal(draftRes.statusCode, 200, draftRes.body);
  const checkRes = await owner('POST', `/api/ads/whatsapp/${draftRes.json().id}/check`, {});
  assert.equal(checkRes.statusCode, 200, checkRes.body);
  assert.equal(checkRes.json().status, 'checked');

  // También pasa validación de contratos del Equipo (pieza_lista).
  const tk = await ts.sendTask({
    accountId: manualAcc.id, from: 'contenido', to: 'campana', kind: 'pieza_lista', title: 'Pieza manual aprobada',
    payload: { que: 'Foto manual', texto: 'Escríbenos por WhatsApp hoy mismo.', pieza_ids: [img.id] },
  });
  assert.ok(tk.id);

  // Si está en un anuncio publicado no se puede borrar (409); una pieza sin anuncio publicado sí se borra (200).
  await pool.query(`UPDATE ad_whatsapp_drafts SET status = 'launched' WHERE id = $1`, [draftRes.json().id]);
  assert.equal((await owner('DELETE', `/api/ads/whatsapp/assets/${img.id}`)).statusCode, 409);
  assert.equal((await owner('DELETE', `/api/ads/whatsapp/assets/${vid.id}`)).statusCode, 200);
});

t('atribución de clics repetidos (last_at): recordSales y adResults cuentan ventas de clientes que volvieron a tocar el anuncio', async () => {
  const { recordSales } = await import('../src/team/sales.js');
  const { adResults } = await import('../src/ads/judge.js');

  const acc = await h.addAccount({ name: 'Recurrente Ads' });
  const bot = (await h.authed('POST', '/api/chatbots', { account_id: acc.id, name: 'Bot Rec', active: true })).json();
  const ch = (await h.authed('POST', '/api/channels', { account_id: acc.id, type: 'whatsapp', name: 'WA Rec', chatbot_id: bot.id, config: { instance: 'wa-rec' } })).json();
  const contactId = (await pool.query(`INSERT INTO contacts (account_id, channel_id, external_id, phone, name) VALUES ($1, $2, '5215512340001@s.whatsapp.net', '5215512340001', 'Rec') RETURNING id`, [acc.id, ch.id])).rows[0].id as string;
  const convId = (await pool.query(`INSERT INTO conversations (account_id, channel_id, chatbot_id, contact_id) VALUES ($1, $2, $3, $4) RETURNING id`, [acc.id, ch.id, bot.id, contactId])).rows[0].id as string;

  const connId = (await pool.query(
    `INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name, status, synced_at)
     VALUES ($1, 'z_meta_rec', 'meta', 'metaads', 'Rec MX', 'active', now()) RETURNING id`,
    [acc.id],
  )).rows[0].id as string;
  const draftId = (await pool.query(
    `INSERT INTO ad_whatsapp_drafts (account_id, connection_id, ad_account_id, name, headline, body, daily_budget, currency, status, platform_campaign_id, platform_ad_id, launched_at)
     VALUES ($1, $2, 'act_rec', 'Anuncio Rec', 'Hola', 'Texto', 100, 'MXN', 'launched', 'camp_rec', 'ad_rec_999', now() - interval '10 days') RETURNING id`,
    [acc.id, connId],
  )).rows[0].id as string;

  // El cliente tocó el anuncio por primera vez hace 45 días (fuera de ventana de 30 días), pero lo volvió a tocar hace 1 hora.
  await pool.query(
    `INSERT INTO ad_referrals (account_id, conversation_id, contact_id, platform_ad_id, headline, first_at, last_at, hits)
     VALUES ($1, $2, $3, 'ad_rec_999', 'Anuncio Rec', now() - interval '45 days', now() - interval '1 hour', 2)`,
    [acc.id, convId, contactId],
  );

  const pipeId = (await pool.query(
    `INSERT INTO pipelines (account_id, name, currency, stages)
     VALUES ($1, 'Ventas', 'MXN', '[{"id":"new","name":"Nuevo","kind":"open"},{"id":"won","name":"Ganado","kind":"won"}]'::jsonb) RETURNING id`,
    [acc.id],
  )).rows[0].id as string;
  await pool.query(
    `INSERT INTO pipeline_cards (account_id, pipeline_id, stage_id, conversation_id, value, stage_entered_at)
     VALUES ($1, $2, 'won', $3, 2500, now())`,
    [acc.id, pipeId, convId],
  );

  const sales = await recordSales(acc.id, new Date(Date.now() - 86400_000));
  assert.equal(sales.length, 1);
  assert.equal(sales[0].platform_ad_id, 'ad_rec_999', 'recordSales atribuye por last_at');
  assert.equal(sales[0].draft_id, draftId);

  const results = await adResults(acc.id);
  assert.equal(results.length, 1);
  assert.equal(results[0].metrics.chats, 1, 'adResults cuenta el chat recurrente por last_at');
  assert.equal(results[0].metrics.sales, 1, 'adResults cuenta la venta recurrente por last_at');
});
