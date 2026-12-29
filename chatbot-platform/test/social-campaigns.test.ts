/**
 * Campaña de redes: de un objetivo salen varias publicaciones en borrador repartidas en sus fechas; lo que la IA inventó
 * se marca y no se programa hasta que una persona lo confirma; programar manda solo lo que está listo, detener lo regresa
 * a borrador, y solo la ve el administrador de su negocio.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createHarness, dbAvailable, ext, pool, zer } from './harness.js';
const { anglesFor, fit, MAX_CAMPAIGN_POSTS } = await import('../src/social/campaign-ai.js');
const { spreadDays } = await import('../src/social/campaigns.js');
const { handlePostEvent } = await import('../src/social/posts.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let owner: Awaited<ReturnType<typeof h.loginAs>>;
let agent: Awaited<ReturnType<typeof h.loginAs>>;
let outsider: Awaited<ReturnType<typeof h.loginAs>>;
const nets: Record<string, string> = {};
let campaign: any;
let photo: any;
let broken = false;
let scripted: ((asked: number[]) => string) | null = null;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(64)]);
const day = (n: number) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);
const LONG = 'Despierta frente al mar en nuestra suite. '.repeat(9).trim();
const input = (o: Record<string, unknown> = {}) => ({
  name: 'Verano en la suite', goal: 'Que más personas reserven la suite con vista al mar', offer: '', starts_on: day(3), ends_on: day(13), time: '10:30', posts: 5,
  accounts: [nets.linkedin, nets.twitter], ...o,
});
const zernioPosts = () => ext.requests.filter((r) => r.path === '/api/v1/posts' && r.method === 'POST');
const create = async (o: Record<string, unknown> = {}) => {
  const r = await owner('POST', '/api/social-campaigns', input(o));
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};

async function connect(platform: string, zid: string) {
  const r = await owner('POST', '/api/social-accounts/connect', { platform });
  assert.equal(r.statusCode, 200, r.body);
  const q = [...ext.requests].reverse().find((x) => x.path.startsWith('/api/v1/connect/'))!.query;
  const profileId = q.get('profileId')!;
  zer.accounts.set(zid, { _id: zid, platform, profileId, username: `palmas_${platform}`, displayName: `Palmas ${platform}`, isActive: true });
  await h.app.inject({ method: 'GET', url: `/zernio/return/${q.get('redirect_url')!.split('/').pop()}?connected=${platform}&profileId=${profileId}&accountId=${zid}` });
  nets[platform] = (await pool.query(`SELECT id FROM social_accounts WHERE zernio_account_id = $1`, [zid])).rows[0].id;
}

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.authed('POST', `/api/chatbots/${h.botId}/knowledge`, { category: 'precios', title: 'Suite', content: 'Suite con vista al mar: $2,900 MXN por noche.' });
  const other = (await h.authed('POST', '/api/accounts', { name: 'Otro negocio' })).json().id;
  await h.addUser({ account_id: h.accountId, email: 'duena@campana.mx', name: 'Dueña', password: 'Pz-139-Qx-339-Kv', role: 'admin' });
  await h.addUser({ account_id: h.accountId, email: 'agente@campana.mx', name: 'Agente', password: 'Pz-139-Qx-339-Kv', role: 'agent' });
  await h.addUser({ account_id: other, email: 'otra@campana.mx', name: 'Otra', password: 'Pz-139-Qx-339-Kv', role: 'admin' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('duena@campana.mx', 'Pz-139-Qx-339-Kv');
  agent = await h.loginAs('agente@campana.mx', 'Pz-139-Qx-339-Kv');
  outsider = await h.loginAs('otra@campana.mx', 'Pz-139-Qx-339-Kv');
  await connect('linkedin', 'acc_cl');
  await connect('twitter', 'acc_cx');
  await connect('instagram', 'acc_ci');
  // La IA escribe lo que se le pide; en la segunda publicación mete un precio que el negocio no tiene.
  h.setScript((req: any) => {
    if (broken) return '{"posts": [';
    const asked = [...String(req.messages.at(-1).content).matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
    if (scripted) return scripted(asked);
    return JSON.stringify({ posts: asked.map((n) => ({
      number: n, text: n === 2 ? 'Reserva la suite hoy por $1,999 MXN.' : `Idea ${n}. ${LONG}`, short_text: n === 2 ? 'La suite te espera.' : 'Despierta frente al mar.', title: 'La suite', visual: `Foto ${n} de la suite` })) });
  });
  const b = '----campana';
  photo = (await h.app.inject({
    method: 'POST', url: '/api/social-media', headers: { cookie: owner.cookie, 'content-type': `multipart/form-data; boundary=${b}` },
    payload: Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="suite.png"\r\nContent-Type: application/octet-stream\r\n\r\n`), PNG, Buffer.from(`\r\n--${b}--\r\n`)]),
  })).json();
});
// Cada prueba empieza sin intentos gastados: juntas pasan de las 20 campañas por hora y las 60 llamadas a Zernio por minuto.
beforeEach(async () => { if (ok) await pool.query(`DELETE FROM rate_limits WHERE key LIKE 'social-campaign:%' OR key LIKE 'zernio-acct:%'`); });
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

test('las fechas se reparten del primer al último día, sin repetir, y cada publicación tiene su enfoque', () => {
  assert.deepEqual(spreadDays('2027-01-30', '2027-02-05', 3), ['2027-01-30', '2027-02-02', '2027-02-05']);
  for (let n = 2; n <= MAX_CAMPAIGN_POSTS; n++) {
    assert.equal(new Set(spreadDays('2027-03-01', `2027-03-${String(n).padStart(2, '0')}`, n)).size, n);
    assert.equal(new Set(anglesFor(n)).size, n);
  }
  assert.equal(fit('uno dos tres', 9), 'uno dos…');
  assert.equal(fit('corto', 9), 'corto');
});

t('crea los borradores con su fecha en el horario del negocio, texto corto para X y nada se manda a las redes', async () => {
  const before = zernioPosts().length;
  const ref = crypto.randomUUID();
  campaign = await create({ client_ref: ref });
  assert.equal(campaign.posts.length, 5);
  assert.deepEqual([campaign.summary.total, campaign.summary.ready, campaign.summary.incomplete], [5, 4, 1]);
  assert.ok(campaign.posts.every((p: any) => p.status === 'borrador' && p.campaign_id === campaign.id));
  const local = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: campaign.timezone, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }).format(new Date(iso)).replace(', ', ' ');
  assert.equal(local(campaign.posts[0].scheduled_for), `${day(3)} 10:30`);
  assert.equal(local(campaign.posts[4].scheduled_for), `${day(13)} 10:30`);
  const byNet = Object.fromEntries(campaign.posts[0].targets.map((x: any) => [x.platform, x.text]));
  assert.deepEqual(byNet, { linkedin: null, twitter: 'Despierta frente al mar.' });
  assert.equal(campaign.posts[0].plan.visual, 'Foto 1 de la suite');
  assert.equal(zernioPosts().length, before);
  // El mismo formulario otra vez: la misma campaña, sin gastar otra vez en IA.
  const calls = h.calls.length;
  assert.equal((await create({ client_ref: ref })).id, campaign.id);
  assert.equal(h.calls.length, calls);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ai_runs WHERE kind = 'social_campaign'`)).rows[0].n, 3, 'cinco publicaciones: dos llamadas, y otra por la que trae un precio inventado');
});

t('lo que sale mal se pide una vez más, solo eso: cortado, repetido o con espacios por llenar', async () => {
  const asked: number[][] = [];
  scripted = (nums) => {
    asked.push(nums);
    const first = asked.length <= 2;
    if (first && nums.includes(5)) return '{"posts": [';
    return JSON.stringify({ posts: nums.map((n) => ({
      number: n, text: first && n === 2 ? 'Reserva en [enlace] hoy.' : first && n === 3 ? '**Publicación 1:** Idea 1. Ven a la suite.' : `**Publicación ${n}:** Idea ${n}. Ven a la suite.`,
      short_text: `Corto ${n}`, title: 'La suite', visual: '' })) });
  };
  try {
    const c = await create();
    // Las dos primeras llamadas salen a la vez: cualquiera puede llegar antes.
    assert.deepEqual([...asked.slice(0, 2)].sort((x, y) => x[0] - y[0]), [[1, 2, 3, 4], [5]]);
    assert.deepEqual(asked.slice(2), [[2, 3, 5]]);
    // «Idea 1.» la repetía la 3; ya corregida, cada una empieza distinto y sin adornos.
    assert.deepEqual(c.posts.map((p: any) => p.text), [1, 2, 3, 4, 5].map((n) => `Idea ${n}. Ven a la suite.`));
    assert.match(String(h.calls.at(-1)!.messages.at(-1)!.content), /Ya están escritas[\s\S]*Idea 1/);
    assert.equal((await owner('DELETE', `/api/social-campaigns/${c.id}`)).statusCode, 200);
  } finally { scripted = null; }
});

t('las fechas de la campaña no quedan marcadas; otra fecha, un testimonio o una garantía inventados sí', async () => {
  const [from, to] = [day(3), day(13)];
  const say = (d: string) => new Intl.DateTimeFormat('es-MX', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${d}T12:00:00Z`));
  scripted = (nums) => JSON.stringify({ posts: nums.map((n) => ({
    number: n, title: '', visual: '', short_text: `Corto ${n}`,
    text: n === 1 ? `Del ${say(from)} al ${say(to)}, ven a la suite.` : 'Satisfacción garantizada en la suite. «Fue la mejor noche de mi vida», dice Ana.' })) });
  try {
    const c = await create({ posts: 2 });
    assert.deepEqual(c.posts[0].plan.review, []);
    assert.equal(c.posts[1].plan.review.length, 2, JSON.stringify(c.posts[1].plan.review));
    const p = c.posts[1];
    const r = await owner('PUT', `/api/social-publications/${p.id}`, { mode: 'schedule', version: p.version, text: `${p.text} Reserva.`, date: to, time: '10:30', targets: [{ social_account_id: nets.linkedin }] });
    assert.equal(r.statusCode, 400);
    assert.match(r.json().error, /garantizada/);
    assert.equal((await owner('DELETE', `/api/social-campaigns/${c.id}`)).statusCode, 200);
  } finally { scripted = null; }
});

t('una oferta inventada se escribe otra vez sin ella; si insiste, queda marcada y no se programa', async () => {
  const asked: { nums: number[]; prompt: string }[] = [];
  let stubborn = false;
  scripted = (nums) => {
    asked.push({ nums, prompt: String(h.calls.at(-1)?.messages.at(-1)?.content ?? '') });
    return JSON.stringify({ posts: nums.map((n) => ({
      number: n, title: 'La suite', short_text: `Corto ${n}`, visual: n === 1 ? 'La suite con un letrero de 50% de descuento' : 'La cama frente al mar',
      text: n === 2 && (stubborn || asked.length === 1) ? 'Paga tu suite a meses sin intereses.' : `Idea ${n}. Ven a la suite.` })) });
  };
  try {
    const c = await create({ posts: 2 });
    assert.deepEqual(asked.map((a) => a.nums), [[1, 2], [2]], 'solo se repite la que inventó');
    assert.equal(c.posts[1].text, 'Idea 2. Ven a la suite.');
    assert.deepEqual(c.posts.map((p: any) => p.plan.review), [[], []]);
    assert.deepEqual(c.posts.map((p: any) => p.plan.visual ?? ''), ['', 'La cama frente al mar'], 'la foto tampoco lleva un descuento inventado');
    assert.equal((await owner('DELETE', `/api/social-campaigns/${c.id}`)).statusCode, 200);

    stubborn = true;
    const bad = await create({ posts: 2 });
    const p = bad.posts[1];
    assert.deepEqual(p.plan.review, ['«meses sin intereses»']);
    assert.equal(p.ready, false);
    const send = (text: string) => owner('PUT', `/api/social-publications/${p.id}`, { mode: 'schedule', version: p.version, text, date: day(13), time: '10:30', targets: [{ social_account_id: nets.linkedin }] });
    const r = await send(`${p.text} Reserva.`);
    assert.equal(r.statusCode, 400);
    assert.match(r.json().error, /sin intereses/);
    assert.equal((await owner('DELETE', `/api/social-campaigns/${bad.id}`)).statusCode, 200);

    // Con la oferta escrita por el negocio, es un dato suyo.
    const own = await create({ posts: 2, offer: '6 meses sin intereses con cualquier tarjeta' });
    assert.deepEqual(own.posts[1].plan.review, []);
    assert.equal((await owner('DELETE', `/api/social-campaigns/${own.id}`)).statusCode, 200);
  } finally { scripted = null; }
});

t('fechas a más de un año se rechazan antes de gastar en la IA', async () => {
  const calls = h.calls.length;
  const far = await owner('POST', '/api/social-campaigns', input({ starts_on: day(360), ends_on: day(380) }));
  assert.equal(far.statusCode, 400);
  assert.match(far.json().error, /un año adelante/);
  assert.equal(h.calls.length, calls);
});

t('un precio que no está en la información del negocio queda marcado; el que sí está, no', async () => {
  const flagged = campaign.posts.filter((p: any) => p.plan.review.length);
  assert.equal(flagged.length, 1);
  assert.match(flagged[0].text, /1,999/);
  assert.match(flagged[0].plan.review.join(' '), /1,?999/);
  // Si el negocio lo escribió en la oferta, ya es un dato suyo.
  const own = await create({ offer: 'Suite a $1,999 MXN por noche', posts: 2 });
  assert.deepEqual(own.posts.flatMap((p: any) => p.plan.review), []);
  assert.equal((await owner('DELETE', `/api/social-campaigns/${own.id}`)).statusCode, 200);
});

t('programar manda solo lo listo; lo marcado espera a que una persona lo confirme', async () => {
  const before = zernioPosts().length;
  const r = await owner('POST', `/api/social-campaigns/${campaign.id}/schedule`);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([r.json().scheduled, r.json().incomplete, r.json().problems], [4, 1, []]);
  assert.equal(zernioPosts().length, before + 4);
  assert.ok(zernioPosts().slice(before).every((x) => !JSON.stringify(x.body).includes('1,999')));
  const again = await owner('POST', `/api/social-campaigns/${campaign.id}/schedule`);
  assert.equal(again.statusCode, 409, 'lo que queda no está listo');
  const pending = r.json().campaign.posts.find((p: any) => p.status === 'borrador');
  const confirmed = await owner('POST', `/api/social-campaigns/${campaign.id}/posts/${pending.id}/confirm`);
  assert.equal(confirmed.json().summary.ready, 1);
  assert.equal((await owner('POST', `/api/social-campaigns/${campaign.id}/schedule`)).json().scheduled, 1);
  assert.equal(zernioPosts().length, before + 5);
  const list = (await owner('GET', '/api/social-campaigns')).json();
  assert.deepEqual([list.items[0].total, list.items[0].scheduled, list.items[0].drafts], [5, 5, 0]);
  assert.ok(list.items[0].next_at);
  assert.equal(list.timezone, 'America/Mexico_City', 'la hora de la próxima publicación se muestra en la zona del negocio');
});

t('detener regresa lo programado a borrador con su fecha; no se borra mientras algo está por salir', async () => {
  assert.equal((await owner('DELETE', `/api/social-campaigns/${campaign.id}`)).statusCode, 409);
  const r = await owner('POST', `/api/social-campaigns/${campaign.id}/stop`);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([r.json().stopped, r.json().campaign.summary.scheduled, r.json().campaign.summary.ready], [5, 0, 5]);
  assert.equal(r.json().campaign.posts[0].scheduled_for, campaign.posts[0].scheduled_for);
  assert.equal((await owner('POST', `/api/social-campaigns/${campaign.id}/stop`)).statusCode, 409);
});

t('detener sirve aunque una red se haya desconectado, y avisa de lo que ya va en camino', async () => {
  assert.equal((await owner('POST', `/api/social-campaigns/${campaign.id}/schedule`)).json().scheduled, 5);
  await pool.query(`UPDATE social_accounts SET status = 'needs_reconnect' WHERE id = $1`, [nets.linkedin]);
  await pool.query(`UPDATE social_publications SET status = 'enviando' WHERE id = $1`, [campaign.posts[4].id]);
  const r = await owner('POST', `/api/social-campaigns/${campaign.id}/stop`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().stopped, 4);
  assert.deepEqual(r.json().problems.map((p: any) => p.id), [campaign.posts[4].id]);
  const puts = ext.requests.filter((x) => x.method === 'PUT' && x.path.startsWith('/api/v1/posts/')).slice(-4);
  assert.ok(puts.every((x: any) => x.body.isDraft === true), 'en Zernio quedan como borrador');
  await pool.query(`UPDATE social_publications SET status = 'borrador' WHERE id = $1`, [campaign.posts[4].id]);
  await pool.query(`UPDATE social_accounts SET status = 'active' WHERE id = $1`, [nets.linkedin]);
});

const zpostOf = (id: string) => [...zer.publications.values()].find((x) => x.metadata?.publication_id === id);
const scheduled = async (posts = 3) => {
  const c = await create({ posts, accounts: [nets.linkedin], offer: 'Suite a $1,999 MXN por noche' });
  const r = await owner('POST', `/api/social-campaigns/${c.id}/schedule`);
  assert.equal(r.json().scheduled, posts, r.body);
  return r.json().campaign;
};
const view = async (id: string) => (await owner('GET', `/api/social-campaigns/${id}`)).json();

t('un aviso atrasado de «programada» no revive una campaña detenida; si de verdad salió, sí se ve', async () => {
  const c = await scheduled(2);
  assert.equal((await owner('POST', `/api/social-campaigns/${c.id}/stop`)).json().stopped, 2);
  const [a, b] = c.posts.map((p: any) => zpostOf(p.id));
  await handlePostEvent('post.scheduled', { post: { _id: a._id, status: 'scheduled' } });
  await handlePostEvent('post.cancelled', { post: { _id: a._id, status: 'cancelled' } });
  assert.deepEqual((await view(c.id)).posts.map((p: any) => p.status), ['borrador', 'borrador']);
  await handlePostEvent('post.published', { post: { _id: b._id, status: 'published' } });
  assert.deepEqual((await view(c.id)).posts.map((p: any) => p.status), ['borrador', 'publicada']);
  assert.equal((await owner('DELETE', `/api/social-campaigns/${c.id}`)).statusCode, 200);
  await pool.query(`DELETE FROM social_publications WHERE id = $1`, [c.posts[1].id]);
});

t('si la conexión se corta al detener una, las demás sí se detienen y se dice cuál faltó', async () => {
  const c = await scheduled(3);
  zer.putLost = 1;
  const r = await owner('POST', `/api/social-campaigns/${c.id}/stop`);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([r.json().stopped, r.json().problems.length], [2, 1]);
  assert.match(r.json().problems[0].reason, /no respondió/);
  // La revisión le pregunta a Zernio y descubre que esa también quedó detenida.
  await h.fastForward();
  assert.equal((await view(c.id)).summary.scheduled, 0);
  assert.equal((await owner('DELETE', `/api/social-campaigns/${c.id}`)).statusCode, 200);
});

t('si la conexión se corta al volver a programar, no queda como borrador algo que sí va a salir', async () => {
  const c = await scheduled(2);
  await owner('POST', `/api/social-campaigns/${c.id}/stop`);
  zer.putLost = 1;
  const r = await owner('POST', `/api/social-campaigns/${c.id}/schedule`);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([r.json().scheduled, r.json().problems.length], [1, 1]);
  await h.fastForward();
  assert.deepEqual((await view(c.id)).posts.map((p: any) => p.status), ['programada', 'programada']);
  await owner('POST', `/api/social-campaigns/${c.id}/stop`);
  assert.equal((await owner('DELETE', `/api/social-campaigns/${c.id}`)).statusCode, 200);
});

t('si se corta al mover la fecha y Zernio sí la movió, el panel toma la fecha y el texto que van a salir', async () => {
  const c = await scheduled(2);
  const p = c.posts[0];
  await pool.query(`UPDATE social_publications SET status = 'borrador', scheduled_for = now() - interval '3 days' WHERE id = $1`, [p.id]);
  zer.putLost = 1;
  const r = await owner('PUT', `/api/social-publications/${p.id}`, { mode: 'schedule', text: 'Nueva fecha para la suite', date: day(20), time: '10:30', targets: [{ social_account_id: nets.linkedin }] });
  assert.ok(r.statusCode >= 500, r.body);
  await h.fastForward();
  const now = (await view(c.id)).posts.find((x: any) => x.id === p.id);
  assert.deepEqual([now.status, now.text], ['programada', 'Nueva fecha para la suite']);
  assert.ok(Date.parse(now.scheduled_for) > Date.now() + 18 * 86400_000);
  await owner('POST', `/api/social-campaigns/${c.id}/stop`);
  assert.equal((await owner('DELETE', `/api/social-campaigns/${c.id}`)).statusCode, 200);
});

t('con una red desconectada la publicación no aparece como lista: dice cuál hay que volver a conectar', async () => {
  const c = await create({ posts: 2, offer: 'Suite a $1,999 MXN por noche' });
  assert.equal(c.summary.ready, 2);
  await pool.query(`UPDATE social_accounts SET status = 'needs_reconnect' WHERE id = $1`, [nets.linkedin]);
  try {
    const now = await view(c.id);
    assert.equal(now.summary.ready, 0);
    assert.match(now.posts[0].missing[0], /Vuelve a conectar.*LinkedIn \(@palmas_linkedin\)$/);
  } finally {
    await pool.query(`UPDATE social_accounts SET status = 'active' WHERE id = $1`, [nets.linkedin]);
  }
  assert.equal((await owner('DELETE', `/api/social-campaigns/${c.id}`)).statusCode, 200);
});

t('lo programado que un día después nadie confirmó se marca como no salió y deja borrar la campaña', async () => {
  const c = await scheduled(2);
  await pool.query(`UPDATE social_publications SET scheduled_for = now() - interval '25 hours' WHERE id = $1`, [c.posts[0].id]);
  await h.fastForward();
  const now = await view(c.id);
  assert.equal(now.posts[0].status, 'fallida');
  assert.match(now.posts[0].error, /revisa en tus redes/);
  assert.equal(now.posts[1].status, 'programada');
  await owner('POST', `/api/social-campaigns/${c.id}/stop`);
  assert.equal((await owner('DELETE', `/api/social-campaigns/${c.id}`)).statusCode, 200);
  await pool.query(`DELETE FROM social_publications WHERE id = $1`, [c.posts[0].id]);
});

t('Instagram pide foto; agregarla no da por ciertos los datos marcados: hay que corregirlos o confirmarlos', async () => {
  const c = await create({ accounts: [nets.instagram], posts: 2 });
  assert.equal(c.summary.ready, 0);
  assert.match(c.posts[0].missing[0], /Instagram.*necesita una foto o un video/);
  const p = c.posts[1];
  assert.ok(p.plan.review.length);
  let version = p.version;
  const edit = async (o: Record<string, unknown>) => {
    const r = await owner('PUT', `/api/social-publications/${p.id}`, { mode: 'draft', version, text: p.text, media: [photo], date: day(13), time: '10:30', targets: [{ social_account_id: nets.instagram }], ...o });
    if (r.statusCode === 200) version = r.json().version;
    return r;
  };
  const now = async () => (await owner('GET', `/api/social-campaigns/${c.id}`)).json();
  assert.equal((await edit({})).statusCode, 200);
  assert.deepEqual((await now()).posts[1].plan.review, p.plan.review, 'solo se agregó la foto');
  assert.equal((await now()).summary.ready, 0);
  const blocked = await edit({ mode: 'now' });
  assert.equal(blocked.statusCode, 400);
  assert.match(blocked.json().error, /Corrige o confirma los datos/);
  // El dato inventado sigue en el texto de una red aunque se corrija el general.
  await edit({ text: 'La suite te espera.', targets: [{ social_account_id: nets.instagram, text: p.text }] });
  assert.ok((await now()).posts[1].plan.review.length);
  await edit({ text: 'La suite te espera.' });
  assert.equal((await now()).summary.ready, 1, 'corregida y sigue en su campaña');
  await pool.query(`UPDATE social_publications SET plan = '{"review":["1999"]}' WHERE id = $1`, [p.id]);
  await edit({ facts_confirmed: true });
  assert.equal((await now()).summary.ready, 1, 'confirmada desde el editor');
  assert.equal((await pool.query(`SELECT 1 FROM event_logs WHERE message LIKE '%se confirmó como cierto 1999' AND details->>'publication' = $1`, [p.id])).rowCount, 1, 'queda quién lo confirmó');
  assert.equal((await owner('DELETE', `/api/social-campaigns/${c.id}`)).statusCode, 200);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM social_publications WHERE id = $1`, [p.id])).rows[0].n, 0);
});

t('se aprueba solo lo que se leyó: una publicación sola, y no la que alguien cambió mientras tanto', async () => {
  const c = await create({ posts: 3 });
  const url = `/api/social-campaigns/${c.id}`;
  const seen = (p: any) => ({ id: p.id, version: p.version });
  const [first, flagged, third] = c.posts;
  // Otra persona cambia la tercera después de que la dueña abrió la campaña.
  const edited = await owner('PUT', `/api/social-publications/${third.id}`, { mode: 'draft', version: third.version, text: 'Otro texto para la suite.', date: day(13), time: '10:30', targets: [{ social_account_id: nets.linkedin }] });
  assert.equal(edited.statusCode, 200, edited.body);
  const before = zernioPosts().length;
  const stale = await owner('POST', `${url}/schedule`, { posts: [seen(third)] });
  assert.equal(stale.statusCode, 409);
  assert.match(stale.json().error, /cambió después de que la revisaste/);
  assert.equal(zernioPosts().length, before);
  // Juntas: sale la que se leyó y se avisa de la que cambió.
  const r = await owner('POST', `${url}/schedule`, { posts: [seen(first), seen(third)] });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([r.json().scheduled, r.json().problems.map((p: any) => p.id)], [1, [third.id]]);
  assert.equal(zernioPosts().length, before + 1);
  assert.equal(r.json().campaign.posts.find((p: any) => p.id === third.id).status, 'borrador');
  // Aprobar una marcada no la confirma: sigue esperando.
  assert.equal((await owner('POST', `${url}/schedule`, { posts: [seen(flagged)] })).statusCode, 409);
  // Los datos se confirman sobre el texto que se leyó, y queda registrado cuáles y quién.
  assert.equal((await owner('POST', `${url}/posts/${flagged.id}/confirm`, { version: flagged.version + 1 })).statusCode, 409);
  assert.ok((await owner('GET', url)).json().posts[1].plan.review.length);
  assert.equal((await owner('POST', `${url}/posts/${flagged.id}/confirm`, { version: flagged.version })).statusCode, 200);
  const log = (await pool.query(`SELECT message, details FROM event_logs WHERE account_id = $1 AND details->>'publication' = $2`, [h.accountId, flagged.id])).rows;
  assert.equal(log.length, 1);
  assert.match(log[0].message, /1,?999/);
  assert.ok(log[0].details.user);
  await owner('POST', `${url}/stop`);
  assert.equal((await owner('DELETE', url)).statusCode, 200);
});

t('quien revisa ve todos los datos marcados, aunque sean muchos, y los avisos de cada red', async () => {
  scripted = (nums) => JSON.stringify({ posts: nums.map((n) => ({
    number: n, title: '', visual: '', short_text: `Corto ${n}`,
    text: n === 1 ? `Paquetes: ${Array.from({ length: 12 }, (_, i) => `$${7101 + i * 111} MXN`).join(', ')}.` : 'La suite te espera.' })) });
  try {
    const c = await create({ posts: 2 });
    for (let i = 0; i < 12; i++) assert.match(c.posts[0].plan.review.join(' ').replace(/,/g, ''), new RegExp(String(7101 + i * 111)));
    const p = c.posts[1];
    assert.deepEqual(p.warnings, []);
    await owner('PUT', `/api/social-publications/${p.id}`, { mode: 'draft', version: p.version, text: LONG, date: day(13), time: '10:30', targets: [{ social_account_id: nets.twitter }] });
    const now = (await owner('GET', `/api/social-campaigns/${c.id}`)).json().posts[1];
    assert.match(now.warnings[0], /más de 280 caracteres/);
    assert.equal(now.ready, true, 'es un aviso, no un freno');
    assert.equal((await owner('DELETE', `/api/social-campaigns/${c.id}`)).statusCode, 200);
  } finally { scripted = null; }
});

t('lo publicado cuenta los comentarios de la gente y se conserva al borrar la campaña', async () => {
  const p = campaign.posts[0];
  await pool.query(`UPDATE social_publications SET status = 'publicada' WHERE id = $1`, [p.id]);
  await pool.query(`UPDATE social_publication_targets SET status = 'publicada', platform_post_id = 'li_1' WHERE publication_id = $1 AND platform = 'linkedin'`, [p.id]);
  for (const [id, own] of [['c1', false], ['c2', false], ['c3', true]] as const) {
    await pool.query(`INSERT INTO social_comments (account_id, social_account_id, platform, platform_post_id, comment_id, is_own) VALUES ($1, $2, 'linkedin', 'li_1', $3, $4)`, [h.accountId, nets.linkedin, id, own]);
  }
  const c = (await owner('GET', `/api/social-campaigns/${campaign.id}`)).json();
  assert.deepEqual([c.summary.published, c.summary.comments], [1, 2]);
  assert.equal((await owner('DELETE', `/api/social-campaigns/${campaign.id}`)).statusCode, 200);
  const left = (await pool.query(`SELECT id, campaign_id FROM social_publications WHERE account_id = $1`, [h.accountId])).rows;
  assert.deepEqual(left, [{ id: p.id, campaign_id: null }]);
});

t('fechas o redes que no sirven se rechazan antes de llamar a la IA', async () => {
  const calls = h.calls.length;
  const bad = async (o: Record<string, unknown>, re: RegExp) => {
    const r = await owner('POST', '/api/social-campaigns', input(o));
    assert.equal(r.statusCode, 400, r.body);
    assert.match(JSON.stringify(r.json()), re);
  };
  await bad({ ends_on: day(1) }, /termina antes de empezar/);
  await bad({ ends_on: day(4) }, /no caben/);
  await bad({ ends_on: day(200) }, /hasta 3 meses/);
  await bad({ starts_on: day(-3) }, /ya pasó/);
  await bad({ posts: 13 }, /hasta 12/);
  await bad({ accounts: [crypto.randomUUID()] }, /no está conectada/);
  await bad({ time: '25:00' }, /Elige la hora/);
  assert.equal(h.calls.length, calls);
});

t('si la IA no termina, no queda una campaña a medias', async () => {
  broken = true;
  const r = await owner('POST', '/api/social-campaigns', input());
  broken = false;
  assert.equal(r.statusCode, 502);
  assert.match(r.json().error, /no terminó de escribir/);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM social_campaigns`)).rows[0].n, 0);
});

t('solo el administrador del negocio: ni el agente ni otro negocio la ven o la cambian', async () => {
  const c = await create({ posts: 2 });
  for (const [m, url] of [['GET', ''], ['POST', '/schedule'], ['POST', '/stop'], ['POST', `/posts/${c.posts[0].id}/confirm`], ['DELETE', '']] as const) {
    assert.equal((await agent(m, `/api/social-campaigns/${c.id}${url}`)).statusCode, 403, `agente ${m} ${url}`);
    assert.equal((await outsider(m, `/api/social-campaigns/${c.id}${url}`)).statusCode, 404, `otro negocio ${m} ${url}`);
  }
  assert.deepEqual((await outsider('GET', '/api/social-campaigns')).json().items, []);
  // Ni usando las redes de otro negocio.
  assert.equal((await outsider('POST', '/api/social-campaigns', input())).statusCode, 400);
});

t('la campaña sigue los lineamientos: se le dicen a la IA, se revisan, se corrige una vez y lo que siga mal lo decide una persona', async () => {
  await owner('PUT', '/api/brand-identity', { profile: { voice: { formality: 'usted', words_avoid: ['barato'] }, guidelines: 'Nunca menciones a la competencia' } });
  const calls: any[] = [];
  let reviewFails = false;
  h.setScript((req: any) => {
    calls.push(req);
    const user = String(req.messages.at(-1).content);
    if (req.json_schema?.name === 'campaign_guidelines') {
      if (reviewFails) return '{"posts": [';
      return JSON.stringify({ posts: JSON.parse(user.split('Publicaciones:\n')[1]).map((p: any) => ({ number: p.number, problems: /otros hoteles/.test(p.text) ? ['Menciona a la competencia'] : [] })) });
    }
    const asked = [...user.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
    const fixing = user.includes('no cumplen lo que pidió el negocio');
    return JSON.stringify({ posts: asked.map((n) => ({
      number: n, short_text: '', title: '', visual: 'La terraza',
      // La 1 se corrige al pedírselo; la 2 insiste en compararse.
      text: n === 1 && !fixing ? 'Una noche nada barata frente al mar.' : n === 2 ? 'Mejor vista que otros hoteles.' : `Idea ${n}: le esperamos en la terraza.`,
    })) });
  });
  const c = await create({ posts: 3, guidelines: 'Habla de la terraza' });
  assert.equal(c.guidelines, 'Habla de la terraza');
  const system = calls[0].messages[0].content;
  for (const said of ['de usted', 'barato', 'Nunca menciones a la competencia', 'Habla de la terraza']) assert.ok(system.includes(said), said);
  // Escribir, revisar, corregir solo las dos que fallaron y revisarlas otra vez.
  assert.deepEqual(calls.map((x) => x.json_schema.name), ['social_campaign', 'campaign_guidelines', 'social_campaign', 'campaign_guidelines']);
  assert.deepEqual([...String(calls[2].messages.at(-1).content).matchAll(/^(\d+)\. /gm)].map((m) => m[1]), ['1', '2']);
  assert.deepEqual(c.posts.map((p: any) => p.plan.rules), [[], ['Menciona a la competencia'], []]);
  assert.match(c.posts[0].text, /terraza/);

  // No está lista ni se programa hasta que alguien decide; guardar el borrador sin cambiar el texto no quita el aviso.
  const same = await owner('PUT', `/api/social-publications/${c.posts[1].id}`, { text: c.posts[1].text, media: [], targets: [{ social_account_id: nets.linkedin }], mode: 'draft', date: day(8), time: '10:30', version: c.posts[1].version });
  assert.equal(same.statusCode, 200, same.body);
  let now = (await owner('GET', `/api/social-campaigns/${c.id}`)).json();
  const second = () => now.posts.find((p: any) => p.id === c.posts[1].id);
  assert.deepEqual(second().plan.rules, ['Menciona a la competencia']);
  assert.deepEqual(now.posts.map((p: any) => [p.id === c.posts[1].id, p.ready]).sort(), [[false, true], [false, true], [true, false]]);
  assert.equal((await owner('POST', `/api/social-campaigns/${c.id}/posts/${c.posts[1].id}/confirm`)).statusCode, 200);
  now = (await owner('GET', `/api/social-campaigns/${c.id}`)).json();
  assert.deepEqual(second().plan.rules, []);
  assert.equal(second().ready, true);

  // Si la revisión falla, no se da por buena.
  reviewFails = true;
  const blind = await create({ posts: 2, name: 'Otra', guidelines: 'Habla de la terraza' });
  assert.ok(blind.posts.every((p: any) => p.plan.rules.some((r: string) => /No pudimos comprobar/.test(r))));
});

t('una cuenta explicada con el precio del negocio no se trata como precio inventado', async () => {
  let writes = 0;
  h.setScript((req: any) => {
    if (req.json_schema?.name !== 'social_campaign') return JSON.stringify({ posts: [] });
    writes++;
    return JSON.stringify({ posts: [1, 2].map((n) => ({ number: n, short_text: '', title: '', visual: n === 1 ? 'Letrero: $1,000 más IVA (16%): $1,160' : 'Letrero: $1,999',
      text: n === 1 ? 'Suite por $1,000 más IVA (16%): $1,160.' : 'Le esperamos en la terraza.' })) });
  });
  const c = await create({ posts: 2, name: 'Suites', offer: 'Suite a $1,000 más IVA (16%)' });
  assert.equal(writes, 1, 'no se vuelve a pedir');
  assert.deepEqual(c.posts.map((p: any) => p.plan.review), [[], []]);
  assert.match(JSON.stringify(c.posts[0].plan), /1,160/, 'conserva la idea de foto');
  assert.doesNotMatch(JSON.stringify(c.posts[1].plan), /1,999/, 'lo inventado sigue sin pasar');
});

t('una publicación con un precio inventado y sin seguir un lineamiento se corrige de una sola vez; corregir un lineamiento no mete datos inventados', async () => {
  await owner('PUT', '/api/brand-identity', { profile: { voice: { formality: 'usted', words_avoid: ['barato'] }, guidelines: '' } });
  const prompts: string[] = [];
  h.setScript((req: any) => {
    const user = String(req.messages.at(-1).content);
    prompts.push(user);
    const asked = [...user.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
    const again = prompts.length > 1;
    return JSON.stringify({ posts: asked.map((n) => ({
      number: n, short_text: '', title: '', visual: '',
      text: n === 1 ? (again ? 'Una noche frente al mar.' : 'Lo más barato: páguelo a meses sin intereses.')
        : n === 2 ? (again ? 'Reserve hoy por $1,999 MXN.' : 'Una suite barata frente al mar.') : `Idea ${n}: le esperamos.`,
    })) });
  });
  const c = await create({ posts: 3 });
  assert.equal(prompts.length, 2, 'una sola corrección, con todo junto');
  assert.match(prompts[1], /Sin decir .*sin intereses/);
  assert.match(prompts[1], /Usa palabras que tu negocio no usa: barato/);
  assert.equal(c.posts[0].text, 'Una noche frente al mar.');
  assert.deepEqual([c.posts[0].plan.review, c.posts[0].plan.rules], [[], []]);
  assert.equal(c.posts[1].text, 'Una suite barata frente al mar.', 'el segundo intento traía un precio inventado: se queda el primero');
  assert.deepEqual([c.posts[1].plan.review, c.posts[1].plan.rules], [[], ['Usa palabras que tu negocio no usa: barato']]);
});
