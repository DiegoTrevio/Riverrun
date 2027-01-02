/**
 * Publicar directo en Facebook e Instagram con la app de Meta propia, sin Zernio: conectar las páginas (un solo uso, mismo
 * navegador, sin mostrar tokens, solo superadministrador), publicar y programar, convertir fotos a JPG, separar lo que mezcla
 * redes directas y de Zernio, y no repetir nunca lo que Meta no confirmó.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createHarness, dbAvailable, ext, metaFake, pool, zer } from './harness.js';
const { config } = await import('../src/config.js');
const { reviveDirectPublications, runDirectPublication } = await import('../src/social/direct-posts.js');
const { validatePublication } = await import('../src/social/posts.js');
const { zernioFootprint } = await import('../src/channels/zernio-connect.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
type Client = Awaited<ReturnType<Awaited<ReturnType<typeof createHarness>>['loginAs']>>;
let h: Awaited<ReturnType<typeof createHarness>>;
let root: Client;
let owner: Client;
let fb = '';
let ig = '';
let linkedin = '';
let png: any;
let webp: any;

const PASS = 'Pz-139-Qx-339-Kv';
const inTwoDays = () => new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10);
const q = () => `?account_id=${h.accountId}`;
const upload = async (name: string, buffer: Buffer) => {
  const b = '----directo';
  const body = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), buffer, Buffer.from(`\r\n--${b}--\r\n`)]);
  const r = await h.app.inject({ method: 'POST', url: '/api/social-media', payload: body, headers: { cookie: owner.cookie, 'content-type': `multipart/form-data; boundary=${b}` } });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
const begin = async () => {
  const r = await root('POST', `/api/meta-publish/connect${q()}`);
  assert.equal(r.statusCode, 200, r.body);
  const cookie = r.cookies.find((c: any) => c.name === 'meta_publish_nonce') as any;
  const url = new URL(r.json().url);
  return { url, cookie, header: `meta_publish_nonce=${cookie.value}`, state: url.searchParams.get('state')! };
};
const back = async (url: string, cookie = '') => String((await h.app.inject({ method: 'GET', url, headers: cookie ? { cookie } : {} })).headers.location);
const newSession = async () => {
  const s = await begin();
  return /directo=([0-9a-f-]{36})/.exec(await back(`/meta/publish/callback?code=ok&state=${s.state}`, s.header))![1];
};
const connect = async (pages: object[]) => root('POST', `/api/meta-publish/sessions/${await newSession()}/apply${q()}`, { pages });
const publish = async (body: Record<string, unknown>) => {
  const r = await owner('POST', '/api/social-publications', { mode: 'now', text: 'Hola', ...body });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
const to = (...ids: string[]) => ids.map((id) => ({ social_account_id: id }));
const get = async (id: string) => (await pool.query(`SELECT status, error FROM social_publications WHERE id = $1`, [id])).rows[0];
const targetsOf = async (id: string) => (await pool.query(`SELECT platform, status, error, url FROM social_publication_targets WHERE publication_id = $1 ORDER BY platform`, [id])).rows;
const run = (id: string) => runDirectPublication({ publication_id: id });
const due = (id: string, ago = '1 minute') => pool.query(`UPDATE social_publications SET scheduled_for = now() - $2::interval WHERE id = $1`, [id, ago]);
const view = async (id: string) => (await owner('GET', '/api/social-publications')).json().items.find((p: any) => p.id === id);
const zernioPosts = () => ext.requests.filter((r) => r.path === '/api/v1/posts' && r.method === 'POST').length;

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@directo.mx', name: 'Dueña', password: PASS, role: 'admin' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('duena@directo.mx', PASS);
  root = h.authed as Client;
  const image = sharp({ create: { width: 40, height: 40, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } });
  png = await upload('pieza.png', await image.clone().png().toBuffer());
  webp = await upload('pieza.webp', await image.clone().webp().toBuffer());
  const r = await owner('POST', '/api/social-accounts/connect', { platform: 'linkedin' });
  assert.equal(r.statusCode, 200, r.body);
  const query = [...ext.requests].reverse().find((x) => x.path.startsWith('/api/v1/connect/'))!.query;
  zer.accounts.set('acc_dl', { _id: 'acc_dl', platform: 'linkedin', profileId: query.get('profileId')!, username: 'mi_empresa', displayName: 'Mi empresa', isActive: true });
  await h.app.inject({ method: 'GET', url: `/zernio/return/${query.get('redirect_url')!.split('/').pop()}?connected=linkedin&profileId=${query.get('profileId')}&accountId=acc_dl` });
  linkedin = (await pool.query(`SELECT id FROM social_accounts WHERE zernio_account_id = 'acc_dl'`)).rows[0].id;
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('conectar: solo el superadministrador, con una cookie propia y sin permisos de mensajes', async () => {
  assert.equal((await owner('POST', '/api/meta-publish/connect')).statusCode, 403);
  const { url, cookie } = await begin();
  assert.equal(url.searchParams.get('client_id'), 'meta-publish-pruebas');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://bot.test/meta/publish/callback');
  assert.match(url.searchParams.get('scope')!, /pages_manage_posts.*instagram_content_publish/);
  assert.doesNotMatch(url.searchParams.get('scope')!, /messag/);
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.path, '/meta/publish');
});

t('el regreso de Facebook sirve una vez y solo en el navegador que lo pidió', async () => {
  const s = await begin();
  const url = `/meta/publish/callback?code=ok&state=${s.state}`;
  assert.match(await back(url), /directo_error=navegador$/);
  assert.match(await back(url, 'meta_publish_nonce=de-otra-persona'), /directo_error=vencido$/);
  assert.match(await back('/meta/publish/callback?error=access_denied&error_description=<b>x</b>', s.header), /#\/conexiones\?directo_error=cancelado$/);
  assert.match(await back(url, s.header), /#\/conexiones\?directo=[0-9a-f-]{36}&account_id=/);
  assert.match(await back(url, s.header), /directo_error=vencido$/, 'no se puede usar dos veces');
  const bad = await begin();
  assert.match(await back(`/meta/publish/callback?code=bad&state=${bad.state}`, bad.header), /directo_error=fallo$/);
});

t('elegir páginas: sin tokens en las respuestas, guardados cifrados, y sin tocar lo de Zernio', async () => {
  const before = await zernioFootprint();
  const session = await newSession();
  const list = await root('GET', `/api/meta-publish/sessions/${session}${q()}`);
  assert.equal(list.statusCode, 200, list.body);
  assert.doesNotMatch(list.body, /page_tok/);
  assert.equal(list.json().pages[1].instagram, null);
  assert.equal((await owner('GET', `/api/meta-publish/sessions/${session}`)).statusCode, 403);
  const other = await h.addAccount({ name: 'Otro negocio' });
  assert.equal((await root('GET', `/api/meta-publish/sessions/${session}?account_id=${other.id}`)).statusCode, 404, 'es de otro negocio');
  const apply = (pages: object[]) => root('POST', `/api/meta-publish/sessions/${session}/apply${q()}`, { pages });
  assert.equal((await apply([{ page_id: 'PAGE2', instagram: true }])).statusCode, 400, 'esa página no tiene Instagram');
  const r = await apply([{ page_id: 'PAGE1', facebook: true, instagram: true }]);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().connected, 2);

  const rows = (await pool.query(`SELECT s.id, s.platform, s.channel_id, c.access_token_enc FROM social_accounts s JOIN meta_publish_connections c ON c.social_account_id = s.id`)).rows;
  assert.equal(rows.length, 2);
  fb = rows.find((x: any) => x.platform === 'facebook').id;
  ig = rows.find((x: any) => x.platform === 'instagram').id;
  assert.ok(rows.every((x: any) => /^v[12]\./.test(x.access_token_enc) && !x.channel_id));
  const seen = await owner('GET', '/api/social-accounts');
  assert.doesNotMatch(seen.body, /page_tok|access_token|meta:facebook/);
  const direct = seen.json().accounts.filter((a: any) => a.via === 'meta');
  assert.equal(direct.length, 2);
  assert.ok(direct.every((a: any) => a.dm === false), 'sus mensajes no se contestan por aquí');
  assert.deepEqual(await zernioFootprint(), before, 'no cuentan como redes de Zernio');
  // Volver a conectar renueva sin duplicar.
  assert.equal((await connect([{ page_id: 'PAGE1', facebook: true, instagram: true }])).json().connected, 2);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM social_accounts WHERE via = 'meta'`)).rows[0].n, 2);
});

t('publicar ya: salen directo, la foto PNG llega a Instagram en JPG y Zernio no se entera', async () => {
  const before = zernioPosts();
  metaFake.published.length = 0;
  const p = await publish({ text: 'Abrimos hoy', media: [png], targets: to(fb, ig) });
  assert.equal(p.status, 'publicando');
  assert.deepEqual(p.also, []);
  await run(p.id);
  assert.equal((await get(p.id)).status, 'publicada');
  assert.equal(zernioPosts(), before);
  const [a, b] = ['/PAGE1/photos', '/IG1/media_publish'].map((path) => metaFake.published.find((x) => x.path === path)!);
  assert.equal(a.params.caption, 'Abrimos hoy');
  assert.equal(a.params.access_token, 'page_tok_1');
  const container = metaFake.containers.get(b.params.creation_id)!.params;
  assert.equal(container.caption, 'Abrimos hoy');
  assert.deepEqual((await targetsOf(p.id)).map((x) => x.url), [`https://www.facebook.com/${a.id}`, `https://www.instagram.com/p/${b.id}/`]);

  const file = async (url: string) => h.app.inject({ method: 'GET', url: url.replace('https://bot.test', '') });
  const jpg = await file(container.image_url);
  assert.equal(jpg.headers['content-type'], 'image/jpeg');
  assert.ok((await sharp(jpg.rawPayload).stats()).channels[0].mean > 250, 'lo transparente queda blanco');
  assert.equal((await file(a.params.url)).headers['content-type'], 'image/png', 'Facebook sí acepta PNG');
  assert.equal((await file(container.image_url.replace('f=jpg', 'f='))).statusCode, 404, 'la firma cubre el formato');
  assert.equal((await file(container.image_url.replace(/e=\d+/, 'e=99999999999'))).statusCode, 404, 'la firma cubre el vencimiento');
  // Otra vuelta del mismo trabajo no la repite.
  const n = metaFake.published.length;
  await run(p.id);
  assert.equal(metaFake.published.length, n);
});

t('varias fotos: un carrusel en Instagram y una sola publicación en Facebook (WEBP también)', async () => {
  metaFake.published.length = 0;
  const p = await publish({ media: [png, webp], targets: to(fb, ig) });
  await run(p.id);
  assert.equal((await get(p.id)).status, 'publicada');
  const feed = metaFake.published.find((x) => x.path === '/PAGE1/feed')!;
  assert.ok(feed.params['attached_media[0]'] && feed.params['attached_media[1]']);
  const carousel = metaFake.containers.get(metaFake.published.find((x) => x.path === '/IG1/media_publish')!.params.creation_id)!.params;
  assert.equal(carousel.media_type, 'CAROUSEL');
  assert.equal(carousel.children.split(',').length, 2);
  assert.equal(metaFake.published.length, 2);
});

test('reglas de publicar directo: hasta 10 archivos y sin mezclar foto y video en Facebook', () => {
  const check = (platform: string, media: object[]) => validatePublication(
    { text: 'Hola', media: media as any, targets: [{ social_account_id: platform }] as any },
    [{ id: platform, platform, username: '', display_name: '', zernio_account_id: '', via: 'meta' }]).errors.join();
  const photo = { url: 'https://x.test/a.webp', type: 'image' };
  assert.equal(check('instagram', [photo]), '');
  assert.match(check('instagram', Array(11).fill(photo)), /hasta 10 archivos/);
  assert.match(check('facebook', [photo, { url: 'https://x.test/a.mp4', type: 'video' }]), /fotos y video/);
});

t('programar: sale a su hora con lo último que se guardó; en pausa o muy tarde no sale', async () => {
  metaFake.published.length = 0;
  const when = { mode: 'schedule', date: inTwoDays(), time: '10:30', targets: to(fb) };
  const p = await publish({ ...when, text: 'Mañana' });
  assert.equal(p.status, 'programada');
  await run(p.id);
  assert.equal(metaFake.published.length, 0, 'todavía no es su hora');
  const changed = await owner('PUT', `/api/social-publications/${p.id}`, { ...when, time: '11:30', text: 'Cambiado', version: p.version });
  assert.equal(changed.statusCode, 200, changed.body);
  assert.equal(changed.json().status, 'programada');
  await due(p.id);
  await h.fastForward();
  assert.deepEqual(metaFake.published.map((x) => x.params.message), ['Cambiado']);
  assert.equal((await get(p.id)).status, 'publicada');

  const held = await publish({ ...when, text: 'En pausa' });
  await due(held.id);
  await pool.query(`UPDATE accounts SET status = 'paused' WHERE id = $1`, [h.accountId]);
  try { await run(held.id); } finally { await pool.query(`UPDATE accounts SET status = 'active' WHERE id = $1`, [h.accountId]); }
  assert.equal((await get(held.id)).status, 'borrador');
  assert.match((await get(held.id)).error, /en pausa/);

  const late = await publish({ ...when, text: 'Muy tarde' });
  await due(late.id, '3 days');
  await run(late.id);
  assert.match((await get(late.id)).error, /servidor estuvo apagado/);

  const mode = config.outbound.mode;
  const rehearsal = await publish({ ...when, text: 'Ensayo' });
  await due(rehearsal.id);
  (config.outbound as any).mode = 'simulate';
  try { await run(rehearsal.id); } finally { (config.outbound as any).mode = mode; }
  assert.match((await get(rehearsal.id)).error, /modo de prueba/);
  assert.equal(metaFake.published.length, 1);
});

t('si alguien la está cambiando a su hora, se vuelve a ver después en lugar de perderse', async () => {
  const p = await publish({ text: 'Ocupada', targets: to(fb) });
  const pending = async () => (await pool.query(`SELECT count(*)::int AS n FROM jobs WHERE type = 'social_direct_post' AND status = 'pending' AND payload->>'publication_id' = $1`, [p.id])).rows[0].n;
  const before = await pending();
  await pool.query(`UPDATE social_publications SET busy_until = now() + interval '5 minutes' WHERE id = $1`, [p.id]);
  await run(p.id);
  assert.equal(await pending(), before + 1);
  await pool.query(`UPDATE social_publications SET busy_until = NULL WHERE id = $1`, [p.id]);
  await run(p.id);
  assert.equal((await get(p.id)).status, 'publicada');
});

t('con redes directas y de Zernio se guardan dos publicaciones, una por vía, y repetir el envío no duplica', async () => {
  const before = zernioPosts();
  metaFake.published.length = 0;
  const body = { client_ref: crypto.randomUUID(), text: 'Para todas', targets: to(linkedin, fb) };
  const p = await publish(body);
  assert.equal(p.also.length, 1);
  assert.ok(p.warnings.some((w: string) => /dos publicaciones/.test(w)));
  await run(p.also[0]);
  const again = await publish(body);
  assert.deepEqual([again.id, ...again.also], [p.id, ...p.also]);
  await run(p.also[0]);
  assert.equal(zernioPosts(), before + 1);
  assert.equal(metaFake.published.length, 1);
  // Un borrador de LinkedIn al que se le agrega Facebook también se separa.
  const draft = await publish({ mode: 'draft', text: 'Idea', targets: to(linkedin) });
  const r = await owner('PUT', `/api/social-publications/${draft.id}`, { mode: 'draft', text: 'Idea', targets: to(linkedin, fb), version: draft.version });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual((await pool.query(`SELECT via, status FROM social_publications WHERE text = 'Idea' ORDER BY via`)).rows, [{ via: 'meta', status: 'borrador' }, { via: 'zernio', status: 'borrador' }]);
});

t('una programada directa que se cambia a LinkedIn sale por Zernio', async () => {
  const before = zernioPosts();
  const when = { mode: 'schedule', date: inTwoDays(), time: '10:30', text: 'Cambia de red' };
  const p = await publish({ ...when, targets: to(fb) });
  const r = await owner('PUT', `/api/social-publications/${p.id}`, { ...when, targets: to(linkedin), version: p.version });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().status, 'programada');
  assert.equal(zernioPosts(), before + 1);
});

t('Facebook no confirmó: no se vuelve a mandar sola ni deja «Reintentar»', async () => {
  metaFake.published.length = 0;
  metaFake.next.push({ path: '/feed', drop: true });
  const p = await publish({ text: 'Dudosa', targets: to(fb) });
  await run(p.id);
  await run(p.id);
  assert.equal(metaFake.published.length, 1);
  const [x] = await targetsOf(p.id);
  assert.equal(x.status, 'fallida');
  assert.match(x.error, /no confirmó/);
  assert.equal((await view(p.id)).can.retry, false);
  assert.equal((await owner('POST', `/api/social-publications/${p.id}/retry`)).statusCode, 409);
  // El servidor se cayó justo después de pedirla: igual, en duda.
  const crashed = await publish({ text: 'Se cayó', targets: to(fb) });
  await pool.query(`UPDATE social_publication_targets SET status = 'publicando', direct_state = '{"publishing":true}' WHERE publication_id = $1`, [crashed.id]);
  await run(crashed.id);
  assert.equal(metaFake.published.length, 1);
  assert.match((await targetsOf(crashed.id))[0].error, /no confirmó/);
});

t('Instagram no confirmó: se le pregunta al contenedor y, si salió, no se repite', async () => {
  metaFake.published.length = 0;
  metaFake.next.push({ path: '/media_publish', drop: true });
  const p = await publish({ media: [png], targets: to(ig) });
  await run(p.id);
  assert.equal((await get(p.id)).status, 'publicando');
  await run(p.id);
  assert.equal((await get(p.id)).status, 'publicada');
  assert.equal(metaFake.published.length, 1);
});

t('Instagram no confirmó y tampoco se puede preguntar: sigue en duda, no se ofrece «Reintentar»', async () => {
  metaFake.published.length = 0;
  metaFake.next.push({ path: '/media_publish', drop: true });
  const p = await publish({ media: [png], targets: to(ig) });
  await run(p.id);
  const container = [...metaFake.containers.keys()].at(-1)!;
  metaFake.next.push({ path: `/${container}`, error: { message: 'Application request limit reached', code: 4 } });
  await run(p.id);
  assert.equal((await pool.query(`SELECT direct_state->>'publishing' AS v FROM social_publication_targets WHERE publication_id = $1`, [p.id])).rows[0].v, 'true');
  metaFake.next.push({ path: `/${container}`, error: { message: 'Unsupported get request', code: 100 } });
  await run(p.id);
  assert.match((await targetsOf(p.id))[0].error, /no confirmó/);
  assert.equal((await view(p.id)).can.retry, false);
  assert.equal(metaFake.published.length, 1);
});

t('si su trabajo se perdió, la publicación se retoma; una que sigue en la cola no se duplica', async () => {
  const p = await publish({ text: 'Perdida', targets: to(fb) });
  await pool.query(`UPDATE social_publications SET updated_at = now() - interval '1 hour' WHERE id = $1`, [p.id]);
  assert.equal(await reviveDirectPublications(), 0);
  await pool.query(`UPDATE jobs SET status = 'failed' WHERE payload->>'publication_id' = $1`, [p.id]);
  assert.equal(await reviveDirectPublications(), 1);
  await h.fastForward();
  assert.equal((await get(p.id)).status, 'publicada');
});

t('Instagram prepara el archivo en varias vueltas con un solo contenedor', async () => {
  const count = metaFake.containers.size;
  metaFake.containerStatus = 'IN_PROGRESS';
  const p = await publish({ media: [png], targets: to(ig) });
  await run(p.id);
  await run(p.id);
  metaFake.containerStatus = 'FINISHED';
  assert.equal(metaFake.containers.size, count + 1);
  assert.equal((await get(p.id)).status, 'publicando');
  [...metaFake.containers.values()].at(-1)!.status = 'FINISHED';
  await run(p.id);
  assert.equal((await get(p.id)).status, 'publicada');
});

t('un rechazo claro se puede reintentar; solo sale la red que falló', async () => {
  metaFake.published.length = 0;
  metaFake.next.push({ path: '/IG1/media', error: { message: 'Aspect ratio not supported', code: 36003 } });
  const p = await publish({ media: [png], targets: to(fb, ig) });
  await run(p.id);
  assert.equal((await get(p.id)).status, 'parcial');
  assert.match((await targetsOf(p.id))[1].error, /Aspect ratio/);
  assert.equal((await view(p.id)).can.retry, true);
  const r = await owner('POST', `/api/social-publications/${p.id}/retry`);
  assert.equal(r.statusCode, 200, r.body);
  await run(p.id);
  assert.equal((await get(p.id)).status, 'publicada');
  assert.equal(metaFake.published.filter((x) => x.path === '/PAGE1/photos').length, 1);
});

t('demasiadas llamadas: espera y lo intenta de nuevo', async () => {
  metaFake.published.length = 0;
  metaFake.next.push({ path: '/feed', error: { message: 'Page request limit reached', code: 32 } });
  const p = await publish({ text: 'Con límite', targets: to(fb) });
  await run(p.id);
  assert.equal((await get(p.id)).status, 'publicando');
  await run(p.id);
  assert.equal((await get(p.id)).status, 'publicada');
  assert.equal(metaFake.published.length, 1);
});

t('permiso retirado: no sale, la red pide reconectar y al reconectar vuelve a servir', async () => {
  metaFake.revoked.add('page_tok_1');
  const p = await publish({ text: 'Sin permiso', targets: to(fb) });
  await run(p.id);
  metaFake.revoked.clear();
  assert.match((await targetsOf(p.id))[0].error, /vuelve a conectarla/);
  const status = async () => (await pool.query(`SELECT status FROM social_accounts WHERE id = $1`, [fb])).rows[0].status;
  assert.equal(await status(), 'needs_reconnect');
  assert.equal((await connect([{ page_id: 'PAGE1', facebook: true }])).statusCode, 200);
  assert.equal(await status(), 'active');
});

t('dos procesos a la vez publican una sola vez', async () => {
  metaFake.published.length = 0;
  const p = await publish({ text: 'Una vez', targets: to(fb) });
  await Promise.all([run(p.id), run(p.id), run(p.id)]);
  assert.equal(metaFake.published.length, 1);
});

t('desconectar borra el token sin llamar a Zernio y lo que iba a esa red no sale', async () => {
  const p = await publish({ mode: 'schedule', date: inTwoDays(), time: '10:30', text: 'Ya no', targets: to(fb) });
  const zernioCalls = () => ext.requests.filter((r) => r.path.startsWith('/api/v1/')).length;
  const calls = zernioCalls();
  const r = await owner('POST', `/api/social-accounts/${fb}/disconnect`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(zernioCalls(), calls);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM meta_publish_connections WHERE social_account_id = $1`, [fb])).rows[0].n, 0);
  metaFake.published.length = 0;
  await due(p.id);
  await run(p.id);
  assert.equal(metaFake.published.length, 0);
  assert.match((await targetsOf(p.id))[0].error, /ya no está conectada/);
});
