/**
 * «Tus piezas» en Contenido y Publicidad: guardar fotos y videos propios sin el motor creativo, cada uno en su apartado,
 * programarlos en las redes y ver en la pieza cuándo sale. Aislamiento entre negocios, permisos y borrado.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { multipart, PNG } from './creative-fake.js';
import { LIBRARY_FILTERS, composeLink, matchesFilter, originOf, postLabel } from '../public/js/creative-schedule.js';

delete process.env.MOTOR_TOKEN; // sin motor creativo: es justo el caso que debe funcionar
const { createHarness, dbAvailable, ext, pool, zer } = await import('./harness.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<typeof h.loginAs>>;
let owner: Session, other: Session, agent: Session;
let network = '';
const MOV = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypqt  '), Buffer.alloc(32)]);

const upload = (who: Session, section: string, buffer: Buffer, name = 'foto.png') => {
  const m = multipart(buffer, name);
  return h.app.inject({ method: 'POST', url: `/api/${section}/assets`, payload: m.payload, headers: { cookie: who.cookie, 'content-type': m['content-type'] } });
};
const saved = async (section: string, name: string) => { const r = await upload(owner, section, PNG, name); assert.equal(r.statusCode, 200, r.body); return r.json(); };
const pieces = async (section: string, who = owner) => (await who('GET', `/api/${section}/assets`)).json() as any[];
const piece = async (section: string, id: string) => (await pieces(section)).find((a) => a.id === id);
const tomorrow = () => new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10);

/** Lo mismo que hace el panel al pulsar «Programar»: trae la pieza y crea la publicación con ella. */
async function schedule(assetId: string, extra: Record<string, unknown> = {}) {
  const media = await owner('POST', '/api/social-media/from-asset', { asset_id: assetId });
  assert.equal(media.statusCode, 200, media.body);
  const r = await owner('POST', '/api/social-publications', { mode: 'schedule', date: tomorrow(), time: '10:00', text: 'Llega el sábado', media: [media.json()], targets: [{ social_account_id: network }], ...extra });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
}

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@piezas.mx', name: 'Dueña', password: 'Pz-151-Qx-351-Kv', role: 'admin' });
  await h.addUser({ account_id: h.accountId, email: 'agente@piezas.mx', password: 'Pz-152-Qx-352-Kv', role: 'agent' });
  await h.addAccount({ name: 'Otro negocio', admin: { email: 'admin@otro.mx', password: 'Pz-153-Qx-353-Kv' } });
  await pool.query('UPDATE users SET email_verified_at = now()');
  await pool.query('UPDATE accounts SET creative_enabled = false');
  owner = await h.loginAs('duena@piezas.mx', 'Pz-151-Qx-351-Kv');
  agent = await h.loginAs('agente@piezas.mx', 'Pz-152-Qx-352-Kv');
  other = await h.loginAs('admin@otro.mx', 'Pz-153-Qx-353-Kv');
  await owner('POST', '/api/social-accounts/connect', { platform: 'linkedin' });
  const q = [...ext.requests].reverse().find((x) => x.path.startsWith('/api/v1/connect/'))!.query;
  zer.accounts.set('acc_pz', { _id: 'acc_pz', platform: 'linkedin', profileId: q.get('profileId')!, username: 'piezas', displayName: 'Piezas', isActive: true });
  await h.app.inject({ method: 'GET', url: `/zernio/return/${q.get('redirect_url')!.split('/').pop()}?connected=linkedin&profileId=${q.get('profileId')}&accountId=acc_pz` });
  network = (await pool.query(`SELECT id FROM social_accounts WHERE zernio_account_id = 'acc_pz'`)).rows[0].id;
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('sin motor ni complemento, una foto o un video se guarda en el apartado donde se subió', async () => {
  const photo = await saved('creative', 'mesa de playa.png');
  const video = await upload(owner, 'advertising', MOV, 'recorrido.mov');
  assert.equal(video.statusCode, 200, video.body);
  assert.deepEqual((await pieces('creative')).map((a) => [a.id, a.manual, a.meta.original_name, a.posts]), [[photo.id, true, 'mesa de playa.png', []]]);
  assert.deepEqual((await pieces('advertising')).map((a) => [a.id, a.kind, a.format]), [[video.json().id, 'video', 'mov']]);
  assert.equal((await owner('GET', photo.url)).statusCode, 200);
  assert.equal((await owner('GET', `/api/advertising/assets/${photo.id}/file`)).statusCode, 404, 'cada apartado sirve solo lo suyo');
  // Anuncios ofrece las dos, cada una con la dirección que sí la sirve.
  for (const a of (await owner('GET', '/api/ads/whatsapp')).json().assets) assert.equal((await owner('GET', a.url)).statusCode, 200, a.url);
});

t('lo que no es foto ni video no se guarda, y un agente no sube ni borra', async () => {
  const bad = await upload(owner, 'creative', Buffer.from('<html>hola</html>'), 'foto.png');
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /MP4 o MOV/);
  await pool.query(`UPDATE users SET email_verified_at = NULL WHERE email = 'duena@piezas.mx'`);
  assert.equal((await upload(owner, 'creative', PNG)).statusCode, 403, 'primero confirma su correo');
  await pool.query(`UPDATE users SET email_verified_at = now() WHERE email = 'duena@piezas.mx'`);
  assert.equal((await upload(agent, 'creative', PNG)).statusCode, 403);
  const [mine] = await pieces('creative');
  assert.equal((await agent('DELETE', `/api/creative/assets/${mine.id}`)).statusCode, 403);
  assert.equal('posts' in (await pieces('creative', agent))[0], false, 'las publicaciones son del administrador');
});

t('una pieza de cada apartado se programa y muestra cuándo sale; cancelada, vuelve a quedar sin programar', async () => {
  for (const section of ['creative', 'advertising']) {
    const a = await saved(section, `programada-${section}.png`);
    const p = await schedule(a.id);
    assert.equal(p.status, 'programada');
    const shown = await piece(section, a.id);
    assert.deepEqual(shown.posts.map((x: any) => [x.id, x.status, x.at]), [[p.id, 'programada', p.scheduled_for]]);
    assert.ok(shown.posts[0].timezone);
    assert.equal((await owner('POST', `/api/social-publications/${p.id}/cancel`)).statusCode, 200);
    assert.deepEqual((await piece(section, a.id)).posts, []);
  }
});

t('otro negocio no ve, abre, programa ni borra las piezas', async () => {
  const a = await saved('creative', 'privada.png');
  assert.deepEqual(await pieces('creative', other), []);
  assert.equal((await other('GET', a.url)).statusCode, 404);
  assert.equal((await other('POST', '/api/social-media/from-asset', { asset_id: a.id })).statusCode, 404);
  assert.equal((await other('DELETE', `/api/creative/assets/${a.id}`)).statusCode, 404);
  assert.ok(await piece('creative', a.id));
});

t('borrar una pieza ya programada no quita la foto de la publicación', async () => {
  const a = await saved('creative', 'se-borra.png');
  const p = await schedule(a.id);
  assert.equal((await owner('DELETE', `/api/advertising/assets/${a.id}`)).statusCode, 404, 'se borra desde su apartado');
  assert.equal((await owner('DELETE', `/api/creative/assets/${a.id}`)).statusCode, 200);
  assert.equal(await piece('creative', a.id), undefined);
  const still = (await owner('GET', `/api/social-publications/${p.id}`)).json();
  assert.equal(still.status, 'programada');
  assert.equal((await owner('GET', `/api/social-media/preview?url=${encodeURIComponent(still.media[0].url)}`)).statusCode, 200, 'la publicación conserva su copia');
});

test('filtros: un borrador o un envío fallido sigue sin programar; lo cancelado no llega aquí', () => {
  const keys = (statuses: string[]) => LIBRARY_FILTERS.map(([k]) => k).filter((k) => matchesFilter({ posts: statuses.map((status) => ({ status })) }, k));
  assert.deepEqual(keys([]), ['todas', 'sin']);
  assert.deepEqual(keys(['borrador']), ['todas', 'sin']);
  assert.deepEqual(keys(['fallida']), ['todas', 'sin']);
  assert.deepEqual(keys(['programada']), ['todas', 'programadas']);
  assert.deepEqual(keys(['programada', 'publicada']), ['todas', 'programadas', 'publicadas']);
  assert.deepEqual(postLabel('programada'), { color: '', label: 'Programada', editable: true });
});

test('el enlace para programar lleva la pieza y solo regresa a Contenido o Publicidad', () => {
  const id = '3f0c1b52-8a3e-4d0c-9f55-0d6d1f4b7a10';
  const q = new URLSearchParams(composeLink(id, { from: `contenido/${id}`, schedule: true }).split('?')[1]);
  assert.deepEqual([q.get('pieza'), q.get('programar')], [id, '1']);
  assert.deepEqual(originOf(q.get('desde')), { href: `#/contenido/${id}`, label: '← Contenido' });
  assert.deepEqual(originOf('publicidad'), { href: '#/publicidad', label: '← Publicidad' });
  for (const bad of ['', null, '/evil.com', 'contenido/../sistema', 'javascript:alert(1)']) assert.equal(originOf(bad), null);
});
