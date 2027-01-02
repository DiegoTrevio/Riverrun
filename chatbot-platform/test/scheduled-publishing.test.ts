/**
 * Lo programado sale a su hora, o se dice: programar muchas a la vez para días distintos, una que se queda publicando,
 * una que la red cancela o ya no tiene, una que se quedó sin revisión, y la cola de tareas cuando el servidor se cae a
 * media revisión.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createHarness, dbAvailable, ext, pool, zer } from './harness.js';
const { checkPublication, handlePostEvent, revivePublicationChecks } = await import('../src/social/posts.js');
const astore = await import('../src/automation/store.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let owner: Awaited<ReturnType<typeof h.loginAs>>;
let linkedin = '';
const tz = 'America/Mexico_City';
const dayIn = (n: number) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + n * 86400_000));

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@hora.mx', name: 'Dueña', password: 'Pz-139-Qx-339-Kv', role: 'admin' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('duena@hora.mx', 'Pz-139-Qx-339-Kv');
  const r = await owner('POST', '/api/social-accounts/connect', { platform: 'linkedin' });
  assert.equal(r.statusCode, 200, r.body);
  const q = [...ext.requests].reverse().find((x) => x.path.startsWith('/api/v1/connect/'))!.query;
  const profileId = q.get('profileId')!;
  zer.accounts.set('acc_hl', { _id: 'acc_hl', platform: 'linkedin', profileId, username: 'palmas', displayName: 'Palmas', isActive: true });
  await h.app.inject({ method: 'GET', url: `/zernio/return/${q.get('redirect_url')!.split('/').pop()}?connected=linkedin&profileId=${profileId}&accountId=acc_hl` });
  linkedin = (await pool.query(`SELECT id FROM social_accounts WHERE zernio_account_id = 'acc_hl'`)).rows[0].id;
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

const schedule = async (text: string, extra: Record<string, unknown> = {}) => {
  const r = await owner('POST', '/api/social-publications', { mode: 'schedule', date: dayIn(1), time: '12:00', text, targets: [{ social_account_id: linkedin }], ...extra });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
const read = async (id: string) => (await owner('GET', `/api/social-publications/${id}`)).json();
const remote = (id: string) => [...zer.publications.values()].find((x) => x.metadata?.publication_id === id);
/** Avisos del panel que hablan de esa publicación, por persona del equipo. */
const alerts = async (text: string) => (await pool.query(`SELECT user_id, count(*)::int AS n FROM notifications WHERE account_id = $1 AND body LIKE '%' || $2 || '%' GROUP BY user_id`, [h.accountId, text])).rows.map((x) => x.n);
const once = async (text: string) => {
  const n = await alerts(text);
  assert.ok(n.length > 0 && n.every((x) => x === 1), `un aviso por persona: ${JSON.stringify(n)}`);
};
const jobs = async (id: string) => (await pool.query(`SELECT id, run_at FROM jobs WHERE type = 'social_post_check' AND status = 'pending' AND payload->>'publication_id' = $1`, [id])).rows;
const moveTo = (id: string, hours: number) => pool.query(`UPDATE social_publications SET scheduled_for = now() + make_interval(hours => $2), sent_at = now() - interval '5 days' WHERE id = $1`, [id, hours]);

t('programar muchas el mismo día para días distintos no topa con el límite por hora; en la misma hora solo avisa', async () => {
  await pool.query(
    `WITH p AS (INSERT INTO social_publications (account_id, status, text, scheduled_for, sent_at)
       SELECT $1, 'programada', 'Relleno', now() + make_interval(days => 20 + n), now() FROM generate_series(1, 30) n RETURNING id)
     INSERT INTO social_publication_targets (publication_id, account_id, social_account_id, zernio_account_id, platform) SELECT id, $1, $2, 'acc_hl', 'linkedin' FROM p`, [h.accountId, linkedin]);
  const free = await schedule('Una de muchas');
  assert.deepEqual([free.status, free.warnings], ['programada', []]);
  await pool.query(`UPDATE social_publications SET scheduled_for = $1 WHERE text = 'Relleno'`, [free.scheduled_for]);
  const full = await schedule('En la hora llena');
  assert.equal(full.status, 'programada');
  assert.ok(full.warnings.some((w: string) => /podría salir un poco después/.test(w)), full.warnings.join());
  await pool.query(`UPDATE social_publications SET status = 'cancelada' WHERE text = 'Relleno'`);
});

t('se quedó «publicando» más de un día: se dice, no se queda así para siempre; si la red confirma tarde, se corrige', async () => {
  const p = await schedule('Atorada en la red');
  await moveTo(p.id, -25);
  remote(p.id).status = 'publishing';
  await checkPublication({ publication_id: p.id });
  const stuck = await read(p.id);
  assert.equal(stuck.status, 'fallida');
  assert.match(stuck.error, /revisa en tus redes/);
  await once('Atorada en la red');
  await handlePostEvent('post.published', { post: { ...remote(p.id), status: 'published' }, profiles: [] });
  const out = await read(p.id);
  assert.deepEqual([out.status, out.error], ['publicada', '']);
});

t('un borrador viejo que se publica hoy no se da por perdido a los pocos minutos', async () => {
  const p = await schedule('Borrador viejo');
  const d = await owner('PUT', `/api/social-publications/${p.id}`, { mode: 'draft', text: 'Borrador viejo', targets: [{ social_account_id: linkedin }] });
  await pool.query(`UPDATE social_publications SET sent_at = now() - interval '5 days', created_at = now() - interval '5 days' WHERE id = $1`, [p.id]);
  const now = await owner('PUT', `/api/social-publications/${p.id}`, { mode: 'now', text: 'Borrador viejo', version: d.json().version, targets: [{ social_account_id: linkedin }] });
  assert.equal(now.statusCode, 200, now.body);
  remote(p.id).status = 'publishing';
  await checkPublication({ publication_id: p.id });
  assert.equal((await read(p.id)).status, 'publicando');

  // Lo mismo si la respuesta de la red se perdió.
  const q = await schedule('Borrador viejo con corte');
  const e = await owner('PUT', `/api/social-publications/${q.id}`, { mode: 'draft', text: 'Borrador viejo con corte', targets: [{ social_account_id: linkedin }] });
  await pool.query(`UPDATE social_publications SET sent_at = now() - interval '5 days', created_at = now() - interval '5 days' WHERE id = $1`, [q.id]);
  zer.putLost = 1;
  const lost = await owner('PUT', `/api/social-publications/${q.id}`, { mode: 'now', text: 'Borrador viejo con corte', version: e.json().version, targets: [{ social_account_id: linkedin }] });
  zer.putLost = 0;
  assert.ok(lost.statusCode >= 500, lost.body);
  remote(q.id).status = 'publishing';
  await checkPublication({ publication_id: q.id, confirm: true });
  assert.equal((await read(q.id)).status, 'publicando');
  assert.deepEqual(await alerts('Borrador viejo con corte'), []);
});

t('la red cancela lo programado (se desconectó la cuenta): vuelve a borrador con el motivo y se avisa una vez; lo que cancela la persona no', async () => {
  const p = await schedule('Cancelada por la red');
  const post = remote(p.id);
  const before = { status: post.status, platforms: post.platforms };
  const cancelled = { status: 'cancelled', platforms: post.platforms.map((x: any) => ({ ...x, status: 'cancelled' })) };
  const event = { post: { ...post, ...cancelled }, profiles: [] };
  // Un aviso viejo de algo que sigue programado no la baja.
  await handlePostEvent('post.cancelled', event);
  await h.fastForward();
  assert.equal((await read(p.id)).status, 'programada');
  assert.equal(post.status, before.status);
  Object.assign(post, cancelled);
  await handlePostEvent('post.cancelled', event);
  await h.fastForward();
  await handlePostEvent('post.cancelled', event);
  await h.fastForward();
  const back = await read(p.id);
  assert.equal(back.status, 'borrador');
  assert.match(back.error, /vuelve a programarla/);
  assert.equal(back.scheduled_for, p.scheduled_for, 'conserva su fecha');
  assert.equal(back.targets[0].status, 'pendiente');
  await once('Cancelada por la red');
  // Se puede programar otra vez.
  const again = await owner('PUT', `/api/social-publications/${p.id}`, { mode: 'schedule', date: dayIn(2), time: '09:00', text: 'Cancelada por la red', targets: [{ social_account_id: linkedin }] });
  assert.deepEqual([again.json().status, again.json().error], ['programada', '']);

  const mine = await schedule('Cancelada por mí');
  const own = { ...remote(mine.id), status: 'cancelled' };
  assert.equal((await owner('POST', `/api/social-publications/${mine.id}/cancel`)).statusCode, 200);
  await handlePostEvent('post.cancelled', { post: own, profiles: [] });
  assert.equal((await read(mine.id)).status, 'cancelada');
  assert.deepEqual(await alerts('Cancelada por mí'), []);
});

t('la red ya no la tiene: antes de su hora vuelve a borrador y se puede programar; pasada su hora queda en duda. Siempre se avisa', async () => {
  const early = await schedule('Borrada antes');
  zer.publications.delete(remote(early.id)._id);
  await checkPublication({ publication_id: early.id });
  assert.equal((await read(early.id)).status, 'borrador');
  await once('Borrada antes');
  const again = await owner('PUT', `/api/social-publications/${early.id}`, { mode: 'schedule', date: dayIn(2), time: '09:00', text: 'Borrada antes', targets: [{ social_account_id: linkedin }] });
  assert.equal(again.json().status, 'programada', again.body);
  assert.ok(remote(early.id), 'se creó de nuevo en la red');

  const late = await schedule('Borrada después');
  await moveTo(late.id, -1);
  zer.publications.delete(remote(late.id)._id);
  await checkPublication({ publication_id: late.id });
  const p = await read(late.id);
  assert.deepEqual([p.status, p.can.retry], ['fallida', false]);
  assert.match(p.error, /revisa en tus redes/);
  await once('Borrada después');
});

t('pasó su hora y nadie la está revisando: se vuelve a revisar sola; lo que todavía no sale no se toca', async () => {
  const lost = await schedule('Sin revisión');
  const later = await schedule('Para mañana');
  await pool.query(`UPDATE jobs SET status = 'failed' WHERE type = 'social_post_check'`);
  await pool.query(`UPDATE social_publications SET scheduled_for = now() - interval '1 hour', updated_at = now() - interval '1 hour' WHERE id = $1`, [lost.id]);
  await revivePublicationChecks();
  assert.equal((await jobs(lost.id)).length, 1);
  assert.equal((await jobs(later.id)).length, 0);
  await revivePublicationChecks();
  assert.equal((await jobs(lost.id)).length, 1, 'una sola');
  const post = remote(lost.id);
  Object.assign(post, { status: 'published', platforms: post.platforms.map((x: any) => ({ ...x, status: 'published' })) });
  await h.fastForward();
  assert.equal((await read(lost.id)).status, 'publicada');
});

t('el servidor se cae a media revisión, con la siguiente ya anotada: la cola sigue trabajando', async () => {
  const key = `social_post_check:${crypto.randomUUID()}`;
  const job = { account_id: h.accountId, type: 'social_post_check', payload: {}, run_at: new Date(Date.now() - 1000), dedupe_key: key };
  const states = async () => (await pool.query(`SELECT status FROM jobs WHERE dedupe_key = $1 ORDER BY id`, [key])).rows.map((x) => x.status);
  const first = (await astore.scheduleJob(job))!;
  await pool.query(`UPDATE jobs SET status = 'running', attempts = 1, started_at = now() - interval '10 minutes' WHERE id = $1`, [first.id]);
  await astore.scheduleJob(job);
  await astore.recoverStaleJobs();
  assert.deepEqual(await states(), ['cancelled', 'pending']);
  // Y si la tarea falla (no se cae) después de anotar la siguiente, tampoco choca.
  await pool.query(`UPDATE jobs SET status = 'running' WHERE id = $1`, [first.id]);
  await astore.retryJob(first.id, new Date(), 'x');
  assert.deepEqual(await states(), ['cancelled', 'pending']);
});
