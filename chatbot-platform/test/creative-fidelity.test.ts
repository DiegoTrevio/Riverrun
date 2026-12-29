/**
 * Que ninguna campaña salga con una imagen que no es el producto: la pieza que no pasó la revisión, o que la IA redibujó
 * sin que nadie la comparara, no se publica ni se anuncia hasta que una persona la confirma. Las casas y los terrenos
 * llegan al motor como propiedad, que solo usa fotos reales.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fake, fakeUrl, PNG } from './creative-fake.js';

process.env.MOTOR_URL = fakeUrl;
process.env.MOTOR_TOKEN = fake.token;
const { createHarness, dbAvailable, pool } = await import('./harness.js');
const { teamContentFinished } = await import('../src/team/content.js');
const { checkPayload } = await import('../src/team/contracts.js');
const { assertFaithful, fidelityHold } = await import('../src/creative/fidelity.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<typeof h.loginAs>>;
let owner: Session, agent: Session, other: Session;
let accountId = '', productId = '', connectionId = '', n = 0;

const REAL = { ok: true, problemas: [], revisada: false, producto: 'real' };
const REDRAWN = { ok: true, problemas: [], revisada: false, producto: 'redibujado' };
const FAILED = { ok: false, problemas: ['inventado: una asa que no tiene'], revisada: true, producto: 'redibujado' };

test('qué piezas esperan a una persona', () => {
  const hold = (revision: unknown, extra = {}) => fidelityHold({ copy: { revision }, ...extra })?.reason ?? null;
  assert.equal(hold(REAL), null, 'los pixeles son los de la foto');
  assert.equal(hold(REDRAWN), 'sin_revisar');
  assert.equal(hold({ ...REDRAWN, revisada: true }), null, 'redibujada, comparada y aprobada');
  assert.equal(hold(FAILED), 'reprobada');
  assert.equal(hold({ ...FAILED, producto: 'real' }), 'reprobada', 'también si el producto es la foto: algo inventado alrededor');
  assert.equal(hold({ ok: false, problemas: ['corte'], corregido: true }), 'reprobada', 'se corrigió, pero sigue mal');
  assert.equal(hold({ ok: true, problemas: [], corregido: true }), null, 'un video de antes que quedó bien al corregirse');
  assert.equal(hold({ ...REDRAWN, corregido: true }), 'sin_revisar', 'corregido, pero nadie comparó cómo quedó');
  assert.equal(hold(FAILED, { fidelidad: { confirmada_en: '2026-12-29' } }), null);
  assert.deepEqual(fidelityHold({ copy: { revision: FAILED } })?.problems, FAILED.problemas);
  for (const meta of [null, undefined, {}, { copy: null }, { original_name: 'mia.png' }, { copy: { headline: 'x' } }]) assert.equal(fidelityHold(meta), null, 'lo subido a mano o de antes');
  assert.throws(() => assertFaithful({ copy: { revision: FAILED } }), (e: any) => e.statusCode === 409 && e.data?.code === 'piece_not_confirmed');
});

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  accountId = h.accountId;
  await h.addUser({ account_id: accountId, email: 'duena@fiel.mx', password: 'Pz-161-Qx-361-Kv', role: 'admin' });
  await h.addUser({ account_id: accountId, email: 'agente@fiel.mx', password: 'Pz-162-Qx-362-Kv', role: 'agent' });
  await h.addAccount({ name: 'Otro negocio', admin: { email: 'admin@otrofiel.mx', password: 'Pz-163-Qx-363-Kv' } });
  await pool.query('UPDATE accounts SET creative_enabled = true');
  owner = await h.loginAs('duena@fiel.mx', 'Pz-161-Qx-361-Kv');
  agent = await h.loginAs('agente@fiel.mx', 'Pz-162-Qx-362-Kv');
  other = await h.loginAs('admin@otrofiel.mx', 'Pz-163-Qx-363-Kv');
  connectionId = (await pool.query(`INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name) VALUES ($1, 'zad-fiel', 'meta', 'metaads', 'Tazas') RETURNING id`, [accountId])).rows[0].id;
  await pool.query(`INSERT INTO ad_accounts (connection_id, account_id, platform_id, name, currency) VALUES ($1, $2, 'act_fiel', 'Tazas Ads', 'MXN')`, [connectionId, accountId]);
  productId = (await owner('POST', '/api/creative/products', { title: 'Taza azul' })).json().id;
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

/** Un trabajo terminado en el motor con una pieza por revisión, ya guardada en Riverrun. */
async function pieces(revisions: unknown[], kind = 'imagenes') {
  const section = kind === 'anuncios' ? 'advertising' : 'creative';
  const r = await owner('POST', `/api/${section}/jobs`, { product_id: productId, kind, options: kind === 'anuncios' ? { plataformas: ['meta'], objetivo: 'whatsapp', variantes: 1 } : {}, confirm_usd: 0.32, idempotency_key: `fiel-llave-${++n}-abcdef` });
  assert.ok(r.statusCode < 300, r.body);
  await h.fastForward();
  const sent = [...fake.jobs.values()].at(-1)!;
  fake.finish(sent.job_id, { spent: 0.05, outputs: revisions.map((revision, i) => ({ path: `output/images/${n}-${i}.png`, kind: 'image', data: PNG, platform: '', format: `foto-${n}-${i}`, copy: { revision } })) });
  await h.fastForward();
  const list = (await owner('GET', `/api/${section}/assets`)).json() as any[];
  const mine = list.filter((a) => a.format.startsWith(`foto-${n}-`)).sort((x, y) => x.format.localeCompare(y.format));
  assert.equal(mine.length, revisions.length);
  return { section, jobId: r.json().id as string, items: mine };
}
const useInPost = (id: string) => owner('POST', '/api/social-media/from-asset', { asset_id: id });

t('una pieza dudosa no entra a publicaciones ni anuncios hasta que alguien la confirma', async () => {
  const { items: [real, doubtful, failed] } = await pieces([REAL, REDRAWN, FAILED]);
  assert.deepEqual([real.hold, doubtful.hold.reason, failed.hold], [null, 'sin_revisar', { reason: 'reprobada', problems: FAILED.problemas }]);
  assert.equal((await useInPost(real.id)).statusCode, 200);
  for (const p of [doubtful, failed]) {
    const post = await useInPost(p.id);
    assert.deepEqual([post.statusCode, post.json().code], [409, 'piece_not_confirmed'], post.body);
    const draft = await owner('POST', '/api/ads/whatsapp', { connection_id: connectionId, ad_account_id: 'act_fiel', asset_id: p.id, name: 'Taza', headline: 'Taza azul', body: 'Para tu café.', daily_budget: 100 });
    assert.deepEqual([draft.statusCode, draft.json().code], [409, 'piece_not_confirmed'], draft.body);
  }
  const offered = (await owner('GET', '/api/ads/whatsapp')).json().assets.map((x: any) => x.id);
  assert.deepEqual([offered.includes(real.id), offered.includes(doubtful.id), offered.includes(failed.id)], [true, false, false]);

  // Confirmar: solo un administrador de la cuenta, y desde el apartado de la pieza.
  const confirm = (who: Session, id: string, section = 'creative') => who('POST', `/api/${section}/assets/${id}/confirm`);
  assert.equal((await confirm(agent, failed.id)).statusCode, 403);
  assert.equal((await confirm(other, failed.id)).statusCode, 404);
  assert.equal((await confirm(owner, failed.id, 'advertising')).statusCode, 404);
  assert.equal((await useInPost(failed.id)).statusCode, 409, 'nada de lo anterior la confirmó');
  assert.equal((await confirm(owner, failed.id)).statusCode, 200);
  assert.equal((await useInPost(failed.id)).statusCode, 200);
  assert.equal((await useInPost(doubtful.id)).statusCode, 409, 'confirmar una no confirma las demás');
  const { rows: [row] } = await pool.query(`SELECT meta FROM creative_assets WHERE id = $1`, [failed.id]);
  assert.ok(row.meta.fidelidad.confirmada_en && row.meta.fidelidad.usuario_id);
  assert.deepEqual(row.meta.copy.revision.problemas, FAILED.problemas, 'lo que se encontró no se borra');
});

t('el Equipo no puede pasar una pieza sin confirmar, y se le avisa cuando el dueño la confirma', async () => {
  const { items, jobId } = await pieces([REAL, REDRAWN, REDRAWN]);
  const userId = (await pool.query(`SELECT id FROM users WHERE email = 'duena@fiel.mx'`)).rows[0].id;
  const thread = (await pool.query(`INSERT INTO copilot_threads (account_id, user_id, title) VALUES ($1, $2, 'Equipo') RETURNING id`, [accountId, userId])).rows[0].id;
  const turn = (await pool.query(`INSERT INTO copilot_turns (thread_id, account_id, user_id, status) VALUES ($1, $2, $3, 'done') RETURNING id`, [thread, accountId, userId])).rows[0].id;
  await pool.query(`INSERT INTO copilot_actions (thread_id, turn_id, account_id, user_id, tool, args, risk, status, title, preview, result) VALUES ($1, $2, $3, $4, 'pedir_contenido', '{}', 'confirm', 'done', 'Pedir fotos', $5, $6)`,
    [thread, turn, accountId, userId, JSON.stringify({ title: 'Pedir fotos', lines: [], meta: { team_role: 'contenido' } }), JSON.stringify({ trabajo_id: jobId })]);
  await teamContentFinished({ id: jobId, account_id: accountId, kind: 'imagenes', product_id: productId } as any, 'done', null);
  const tasks = async () => (await pool.query(`SELECT payload FROM team_tasks WHERE account_id = $1 AND kind = 'pieza_terminada' AND payload->>'trabajo_id' = $2 ORDER BY created_at`, [accountId, jobId])).rows.map((r) => r.payload);
  const waiting = (p: any) => p.piezas.filter((x: any) => x.por_confirmar).map((x: any) => x.id);
  assert.deepEqual((await tasks()).map((p) => waiting(p).sort()), [[items[1].id, items[2].id].sort()]);

  const pass = (ids: string[]) => checkPayload(accountId, 'pieza_lista', { que: 'Foto de la taza', texto: 'Taza azul', producto_id: productId, pieza_ids: ids } as any);
  assert.match(String(await pass([items[1].id])), /confirme/);
  assert.equal(await pass([items[0].id]), null);
  // Las dos que faltan, confirmadas al mismo tiempo: un solo aviso nuevo.
  const both = await Promise.all([1, 2].map((i) => owner('POST', `/api/creative/assets/${items[i].id}/confirm`)));
  assert.deepEqual(both.map((r) => r.statusCode), [200, 200]);
  assert.equal(await pass([items[1].id]), null);
  assert.deepEqual((await tasks()).map((p) => waiting(p).length), [2, 0]);
  await owner('POST', `/api/creative/assets/${items[1].id}/confirm`);
  assert.equal((await tasks()).length, 2, 'confirmar otra vez no avisa otra vez');
});

t('en una inmobiliaria, un producto sin tipo llega al motor como propiedad; el que ya dice qué es, se respeta', async () => {
  const sentType = () => (fake.requests.filter((r) => r.method === 'PUT' && r.path.includes('/productos/')).at(-1)!.body as any).subject_type;
  await owner('POST', '/api/creative/products', { title: 'Taza verde' });
  assert.equal(sentType(), '');
  await pool.query(`UPDATE accounts SET business_type = 'inmobiliaria' WHERE id = $1`, [accountId]);
  const house = (await owner('POST', '/api/creative/products', { title: 'Casa en Cumbres' })).json();
  assert.deepEqual([house.subject_type, sentType()], ['inmueble', 'inmueble']);
  const mug = (await owner('POST', '/api/creative/products', { title: 'Taza de regalo', subject_type: 'producto' })).json();
  assert.deepEqual([mug.subject_type, sentType()], ['producto', 'producto']);
  // Uno que ya estaba guardado sin tipo se corrige al volver a copiarse, antes de su siguiente trabajo.
  await owner('PUT', `/api/creative/products/${productId}`, { title: 'Departamento centro' });
  assert.equal(sentType(), 'inmueble');
});
