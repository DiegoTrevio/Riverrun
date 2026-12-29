/**
 * Fotos y videos de las publicaciones: Zernio borra a los 7 días lo que se sube, así que la app guarda su copia y la
 * vuelve a subir al publicar; videos de hasta 100 MB (también MOV), qué formatos acepta Instagram, los datos por
 * confirmar que siguen en una copia y la limpieza de archivos que ya nadie usa.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, dbAvailable, ext, pool, zer } from './harness.js';
const { config } = await import('../src/config.js');
const { pruneMedia } = await import('../src/social/media.js');
const { usageOf } = await import('../src/billing/limits.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let owner: Awaited<ReturnType<typeof h.loginAs>>;
const nets: Record<string, string> = {};

const PNG = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(64)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 0, 0, 0]), Buffer.from('WEBP'), crypto.randomBytes(32)]);
const mp4 = (bytes: number, brand = 'mp42') => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from(`ftyp${brand}`), Buffer.alloc(bytes)]);
const upload = (name: string, buffer: Buffer) => {
  const b = '----archivo';
  const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), buffer, Buffer.from(`\r\n--${b}--\r\n`)]);
  return h.app.inject({ method: 'POST', url: '/api/social-media', payload, headers: { cookie: owner.cookie, 'content-type': `multipart/form-data; boundary=${b}` } });
};
const uploaded = async (name = 'foto.png', buffer = PNG()) => { const r = await upload(name, buffer); assert.equal(r.statusCode, 200, r.body); return r.json(); };
const posts = () => ext.requests.filter((r) => r.path === '/api/v1/posts' && r.method === 'POST');
const age = (url: string, days: number) => pool.query(`UPDATE social_media_files SET uploaded_at = now() - make_interval(days => $2), created_at = now() - make_interval(days => $2) WHERE url = $1`, [url, days]);
const fileOf = async (url: string) => (await pool.query(`SELECT file_path FROM social_media_files WHERE url = $1`, [url])).rows[0]?.file_path as string | undefined;
const draft = async (media: unknown[], extra: Record<string, unknown> = {}) => {
  const r = await owner('POST', '/api/social-publications', { mode: 'draft', text: `Texto ${crypto.randomUUID()}`, media, targets: [{ social_account_id: nets.linkedin }], ...extra });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
const publish = (p: any, extra: Record<string, unknown> = {}) => owner('PUT', `/api/social-publications/${p.id}`, {
  mode: 'now', text: p.text, media: p.media, version: p.version, targets: p.targets.map((x: any) => ({ social_account_id: x.social_account_id })), ...extra,
});

async function connect(platform: string, zid: string) {
  await owner('POST', '/api/social-accounts/connect', { platform });
  const q = [...ext.requests].reverse().find((x) => x.path.startsWith('/api/v1/connect/'))!.query;
  zer.accounts.set(zid, { _id: zid, platform, profileId: q.get('profileId')!, username: `media_${platform}`, displayName: platform, isActive: true });
  await h.app.inject({ method: 'GET', url: `/zernio/return/${q.get('redirect_url')!.split('/').pop()}?connected=${platform}&profileId=${q.get('profileId')}&accountId=${zid}` });
  nets[platform] = (await pool.query(`SELECT id FROM social_accounts WHERE zernio_account_id = $1`, [zid])).rows[0].id;
}

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@media.mx', name: 'Dueña', password: 'Pz-139-Qx-339-Kv', role: 'admin' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('duena@media.mx', 'Pz-139-Qx-339-Kv');
  await connect('linkedin', 'acc_ml');
  await connect('instagram', 'acc_mi');
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('un borrador de hace semanas se publica: la foto se vuelve a subir y la publicación conserva su archivo', async () => {
  const media = await uploaded();
  const p = await draft([media]);
  await age(media.url, 20);
  const r = await publish(p);
  assert.equal(r.statusCode, 200, r.body);
  const sent = posts().pop()!.body.mediaItems;
  assert.equal(sent.length, 1);
  assert.notEqual(sent[0].url, media.url, 'no manda la dirección que Zernio ya borró');
  assert.match(sent[0].url, /\.png$/);
  assert.equal(r.json().media[0].url, media.url);
});

t('una foto reciente se manda con su dirección, sin volver a subirla', async () => {
  const media = await uploaded();
  const before = ext.requests.filter((r) => r.path.endsWith('/media/presign')).length;
  const r = await publish(await draft([media]));
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(posts().pop()!.body.mediaItems[0].url, media.url);
  assert.equal(ext.requests.filter((x) => x.path.endsWith('/media/presign')).length, before);
});

t('dos publicaciones programadas con la misma foto no comparten archivo en la red: cancelar una no deja sin foto a la otra', async () => {
  const media = await uploaded();
  const day = (d: number) => new Date(Date.now() + d * 86400_000).toISOString().slice(0, 10);
  for (const days of [2, 3]) {
    const r = await owner('POST', '/api/social-publications', { mode: 'schedule', date: day(days), time: '12:00', text: `Texto ${crypto.randomUUID()}`, media: [media], targets: [{ social_account_id: nets.linkedin }] });
    assert.equal(r.statusCode, 200, r.body);
  }
  const [a, b] = posts().slice(-2).map((x) => x.body.mediaItems[0].url);
  assert.equal(a, media.url);
  assert.notEqual(b, a);
});

t('si no se pudo volver a subir la foto, se dice y queda como borrador (nunca «enviando»)', async () => {
  const media = await uploaded();
  const p = await draft([media]);
  await age(media.url, 20);
  const { ZernioClient } = await import('../src/channels/zernio.js');
  const original = ZernioClient.prototype.upload;
  ZernioClient.prototype.upload = async () => { throw new Error('No se pudo subir el archivo a Zernio (500)'); };
  const before = posts().length;
  try {
    const r = await publish(p);
    assert.equal(r.statusCode, 502, r.body);
    assert.match(r.json().error, /No se pudo volver a subir/);
  } finally {
    ZernioClient.prototype.upload = original;
  }
  assert.equal(posts().length, before);
  assert.equal((await owner('GET', `/api/social-publications/${p.id}`)).json().status, 'borrador');
});

t('los archivos grandes pasan de a pocos: uno por negocio, los demás esperan su turno y los chicos no esperan', async () => {
  const { withUploadSlot } = await import('../src/upload-slots.js');
  const big = 50 * 1024 * 1024;
  let running = 0; let most = 0;
  const work = async () => { running++; most = Math.max(most, running); await new Promise((r) => setTimeout(r, 15)); running--; };
  await Promise.all(['a', 'a', 'b', 'c', 'd', 'e'].map((id) => withUploadSlot(id, big, work)));
  assert.equal(most, 3);
  let release!: () => void;
  const held = withUploadSlot('a', big, () => new Promise<void>((r) => { release = r; }));
  await assert.rejects(withUploadSlot('a', NaN, async () => {}, 20), /otros videos/);
  assert.equal(await withUploadSlot('a', 1000, async () => 'ya'), 'ya');
  release();
  await held;
  assert.equal(await withUploadSlot('a', big, async () => 'otra vez'), 'otra vez');
});

t('si la copia ya no está, se dice qué hacer y la publicación queda como borrador', async () => {
  const media = await uploaded();
  const p = await draft([media]);
  await age(media.url, 20);
  fs.rmSync(path.join(config.uploadsDir, (await fileOf(media.url))!));
  const before = posts().length;
  const r = await publish(p);
  assert.equal(r.statusCode, 400, r.body);
  assert.match(r.json().error, /ya no está guardado: quítalo y vuelve a subirlo/);
  assert.equal(posts().length, before);
  assert.equal((await owner('GET', `/api/social-publications/${p.id}`)).json().status, 'borrador');
});

t('la vista previa sale de la copia guardada y solo para el negocio dueño', async () => {
  const bytes = PNG();
  const media = await uploaded('foto.png', bytes);
  const r = await h.app.inject({ method: 'GET', url: `/api/social-media/preview?url=${encodeURIComponent(media.url)}`, headers: { cookie: owner.cookie } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-type'], 'image/png');
  assert.deepEqual(r.rawPayload, bytes);
  // Por partes: Safari en iPhone solo reproduce así los videos que se revisan.
  const part = await h.app.inject({ method: 'GET', url: `/api/social-media/preview?url=${encodeURIComponent(media.url)}`, headers: { cookie: owner.cookie, range: 'bytes=0-3' } });
  assert.deepEqual([part.statusCode, part.rawPayload.length], [206, 4]);
  assert.equal((await owner('GET', `/api/social-media/preview?url=${encodeURIComponent('https://cdn.zernio.example/otro.png')}`)).statusCode, 404);
  const other = (await pool.query(`INSERT INTO accounts (name) VALUES ('Otro negocio') RETURNING id`)).rows[0].id;
  await h.addUser({ account_id: other, email: 'otra@media.mx', name: 'Otra', password: 'Pz-139-Qx-339-Kv', role: 'admin' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  const stranger = await h.loginAs('otra@media.mx', 'Pz-139-Qx-339-Kv');
  assert.equal((await stranger('GET', `/api/social-media/preview?url=${encodeURIComponent(media.url)}`)).statusCode, 404);
});

t('videos de más de 16 MB y MOV de teléfono sí se suben; una foto de más de 16 MB o un WEBM no', async () => {
  assert.equal((await uploaded('tour.mp4', mp4(20 * 1024 * 1024))).type, 'video');
  assert.match((await uploaded('IMG_01.MOV', mp4(64, 'qt  '))).url, /\.mov$/);
  const big = await upload('foto.png', Buffer.concat([PNG(), Buffer.alloc(17 * 1024 * 1024)]));
  assert.equal(big.statusCode, 400);
  assert.match(big.json().error, /La foto supera 16 MB/);
  const webm = await upload('clip.webm', Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), crypto.randomBytes(32)]));
  assert.equal(webm.statusCode, 400);
  assert.match(webm.json().error, /MP4 o MOV/);
});

t('Instagram no acepta WEBP: se avisa antes de mandarla', async () => {
  const media = await uploaded('foto.webp', WEBP);
  const r = await owner('POST', '/api/social-publications', { mode: 'now', text: 'Hola', media: [media], targets: [{ social_account_id: nets.instagram }] });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /Instagram.*no acepta fotos WEBP/);
});

t('una pieza de Contenido comparte su archivo y no se cuenta dos veces; lo subido a mano sí cuenta', async () => {
  const rel = path.posix.join(h.accountId, 'creativo', 'pieza.png');
  fs.mkdirSync(path.dirname(path.join(config.uploadsDir, rel)), { recursive: true });
  const bytes = PNG();
  fs.writeFileSync(path.join(config.uploadsDir, rel), bytes);
  const id = (await pool.query(
    `INSERT INTO creative_assets (account_id, kind, platform, format, motor_output_id, file_path, sha256, bytes) VALUES ($1, 'image', 'instagram', 'png', 'x1', $2, repeat('a', 64), $3) RETURNING id`,
    [h.accountId, rel, bytes.length])).rows[0].id;
  const r = await owner('POST', '/api/social-media/from-asset', { asset_id: id });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().asset_id, id);
  const row = (await pool.query(`SELECT size_bytes, file_path FROM social_media_files WHERE url = $1`, [r.json().url])).rows[0];
  const counted = async () => Number((await pool.query(`SELECT coalesce(sum(size_bytes), 0) n FROM social_media_files WHERE account_id = $1 AND asset_id IS NULL`, [h.accountId])).rows[0].n);
  const before = await counted();
  assert.equal((await owner('POST', '/api/social-media/from-asset', { asset_id: id })).json().url, r.json().url, 'usarla otra vez no guarda otra copia');
  // Borrar la pieza no deja sin foto a la publicación, y desde ahí su espacio lo cuenta la copia.
  await pool.query(`DELETE FROM creative_assets WHERE id = $1`, [id]);
  fs.rmSync(path.join(config.uploadsDir, rel));
  assert.equal(await counted(), before + bytes.length);
  assert.deepEqual(fs.readFileSync(path.join(config.uploadsDir, row.file_path)), bytes);
  assert.ok((await usageOf(h.accountId)).storage_mb >= 20, 'el video de 20 MB subido a mano cuenta');
});

t('duplicar no se salta los datos por confirmar, aunque cambie otra parte del texto', async () => {
  const p = await draft([]);
  await pool.query(`UPDATE social_publications SET text = 'Masaje a $999 este mes', plan = '{"review": ["999"]}' WHERE id = $1`, [p.id]);
  const copy = (text: string, extra = {}) => owner('POST', '/api/social-publications', { mode: 'now', text, copy_of: p.id, targets: [{ social_account_id: nets.linkedin }], ...extra });
  const r = await copy('Masaje a $999 este mes, te esperamos');
  assert.equal(r.statusCode, 400, r.body);
  assert.match(r.json().error, /999/);
  const saved = await copy('Masaje a $999 este mes, te esperamos', { mode: 'draft' });
  assert.deepEqual(saved.json().plan.review, ['999'], 'el borrador copiado lo sigue marcando');
  assert.equal((await copy('Masaje relajante, te esperamos')).statusCode, 200);
  assert.equal((await copy('Masaje a $999 este mes, reserva', { facts_confirmed: true })).statusCode, 200);
});

t('limpieza: se va lo que nadie usa y lo publicado hace meses; un borrador viejo conserva su foto', async () => {
  const [unused, kept, old] = [await uploaded(), await uploaded(), await uploaded()];
  await draft([kept]);
  const done = await draft([old]);
  for (const m of [unused, kept, old]) await age(m.url, 120);
  await pool.query(`UPDATE social_publications SET status = 'publicada', updated_at = now() - interval '100 days' WHERE id = $1`, [done.id]);
  const paths = await Promise.all([unused, kept, old].map((m) => fileOf(m.url)));
  await pruneMedia();
  assert.deepEqual(paths.map((x) => fs.existsSync(path.join(config.uploadsDir, x!))), [false, true, false]);
  assert.equal(await fileOf(unused.url), undefined);
  assert.equal(await fileOf(old.url), '');
});
