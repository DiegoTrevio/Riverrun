/**
 * Anuncio a WhatsApp (Click-to-WhatsApp de Meta por Zernio Ads): armar el borrador con una foto de Publicidad, «Revisar»
 * sin crear ni gastar, y «Lanzar» solo con todo lo que protege el dinero del negocio: lanzamiento encendido en la
 * instalación, administrador con código reciente, la versión revisada sin cambios, el presupuesto escrito de nuevo y bajo
 * el tope, y una llave de idempotencia que impide un segundo anuncio al reintentar. Pausar y reanudar la campaña.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness, dbAvailable, ext, pool, zer } from './harness.js';
const { config } = await import('../src/config.js');
const { closeEndedAds, releaseStuckLaunches, setVideoWait } = await import('../src/ads/whatsapp.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let owner: Awaited<ReturnType<typeof h.loginAs>>;
let agent: Awaited<ReturnType<typeof h.loginAs>>;
let otherAccount: string;
let connectionId: string;
let otherConnectionId: string;
let photo: string;
let video: string;

// PNG de 1×1 (la firma es lo que se revisa antes de subir).
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
// Inicio de un MP4 (caja `ftyp`): basta para que se reconozca como video.
const MP4 = Buffer.concat([Buffer.from('0000001866747970', 'hex'), Buffer.from('mp42'), Buffer.alloc(16)]);
const draftBody = (over: Record<string, unknown> = {}) => ({
  connection_id: connectionId, ad_account_id: 'act_111', asset_id: photo, name: 'Promo diciembre', headline: 'Habitación doble 20% menos',
  body: 'Escríbenos por WhatsApp y apartamos tu fecha.', daily_budget: 150, countries: ['mx'], age_min: 25, age_max: 55,
  welcome_text: '¡Hola! ¿Para qué fechas buscas?', prefill_text: 'Quiero la promo de diciembre', ...over,
});
const draftRow = async (id: string) => (await pool.query(`SELECT * FROM ad_whatsapp_drafts WHERE id = $1`, [id])).rows[0];
const presigns = () => ext.requests.filter((x) => x.path === '/api/v1/media/presign').length;
const withLaunch = async (on: boolean, fn: () => Promise<void>) => {
  const prev = config.ads.launchEnabled;
  (config.ads as { launchEnabled: boolean }).launchEnabled = on;
  try { await fn(); } finally { (config.ads as { launchEnabled: boolean }).launchEnabled = prev; }
};
const freshCode = (fresh: boolean) =>
  pool.query(`UPDATE user_sessions SET mfa_at = now() - make_interval(mins => $1) WHERE user_id = (SELECT id FROM users WHERE email = 'duena@whatsads.mx')`, [fresh ? 0 : 16]);

async function asset(accountId: string, kind: 'image' | 'video', file: string) {
  const product = (await pool.query(`INSERT INTO creative_products (account_id, title, photos) VALUES ($1, 'Habitación', '[]') RETURNING id`, [accountId])).rows[0].id;
  const job = (await pool.query(`INSERT INTO creative_jobs (account_id, product_id, kind, status, idempotency_key, settled_at) VALUES ($1, $2, 'anuncios', 'done', $3, now()) RETURNING id`,
    [accountId, product, `llave-${kind}-${file}-0001`])).rows[0].id;
  const rel = `${accountId}/creativo/${file}`;
  fs.mkdirSync(path.join(config.uploadsDir, accountId, 'creativo'), { recursive: true });
  const bytes = kind === 'video' ? MP4 : PNG;
  fs.writeFileSync(path.join(config.uploadsDir, rel), bytes);
  return (await pool.query(`INSERT INTO creative_assets (account_id, job_id, product_id, kind, motor_output_id, file_path, sha256, bytes) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [accountId, job, product, kind, `out-${file}`, rel, 'c'.repeat(64), bytes.length])).rows[0].id as string;
}

async function metaConnection(accountId: string, zid: string, adAccount: string) {
  zer.accounts.set(zid, { _id: zid, platform: 'metaads', profileId: 'p', username: 'palmas', displayName: 'Hotel Palmas', isActive: true });
  const id = (await pool.query(`INSERT INTO ad_connections (account_id, zernio_account_id, network, platform, display_name) VALUES ($1, $2, 'meta', 'metaads', 'Hotel Palmas') RETURNING id`,
    [accountId, zid])).rows[0].id as string;
  await pool.query(`INSERT INTO ad_accounts (connection_id, account_id, platform_id, name, currency) VALUES ($1, $2, $3, 'Palmas Ads', 'MXN')`, [id, accountId, adAccount]);
  return id;
}

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@whatsads.mx', name: 'Dueña', password: 'Pz-151-Qx-351-Kv', role: 'admin' });
  await h.addUser({ account_id: h.accountId, email: 'agente@whatsads.mx', name: 'Agente', password: 'Pz-151-Qx-351-Kv', role: 'agent' });
  await pool.query('UPDATE users SET email_verified_at = now()');
  owner = await h.loginAs('duena@whatsads.mx', 'Pz-151-Qx-351-Kv');
  agent = await h.loginAs('agente@whatsads.mx', 'Pz-151-Qx-351-Kv');
  otherAccount = (await h.authed('POST', '/api/accounts', { name: 'Otro negocio WhatsApp' })).json().id;
  connectionId = await metaConnection(h.accountId, 'ads_meta', 'act_111');
  otherConnectionId = await metaConnection(otherAccount, 'ads_meta_otro', 'act_999');
  photo = await asset(h.accountId, 'image', 'foto.png');
  video = await asset(h.accountId, 'video', 'video.mp4');
});
// Tantos anuncios en segundos gastan las 60 llamadas a Zernio por minuto de un negocio, que aquí no se prueban.
beforeEach(async () => { if (ok) await pool.query(`UPDATE rate_limits SET hits = 0 WHERE key LIKE 'zernio-acct:%'`); });
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('solo administradores; la pantalla trae las cuentas publicitarias de Meta y las fotos y videos del motor, con lanzar apagado', async () => {
  assert.equal((await agent('GET', '/api/ads/whatsapp')).statusCode, 403);
  const r = await owner('GET', '/api/ads/whatsapp');
  assert.equal(r.statusCode, 200, r.body);
  const o = r.json();
  assert.equal(o.launch_enabled, false);
  assert.deepEqual(o.ad_accounts.map((a: any) => [a.platform_id, a.currency]), [['act_111', 'MXN']]);
  assert.deepEqual(o.assets.map((a: any) => [a.id, a.kind]).sort(), [[photo, 'image'], [video, 'video']].sort(), 'solo piezas de este negocio');
});

t('cada pieza trae el título y el texto con que se hizo, para prellenar el anuncio, recortados a lo que acepta', async () => {
  await pool.query(`UPDATE creative_assets SET meta = jsonb_build_object('copy', jsonb_build_object('headline', repeat('T', 80), 'texto_principal', 'Reserva tu fecha')) WHERE id = $1`, [photo]);
  const byId = new Map((await owner('GET', '/api/ads/whatsapp')).json().assets.map((a: any) => [a.id, a]));
  assert.deepEqual([(byId.get(photo) as any).headline, (byId.get(photo) as any).body], ['T'.repeat(60), 'Reserva tu fecha']);
  assert.deepEqual([(byId.get(video) as any).headline, (byId.get(video) as any).body], ['', ''], 'sin texto no se inventa nada');
  await pool.query(`UPDATE creative_assets SET meta = '{}' WHERE id = $1`, [photo]);
});

t('armar: la cuenta publicitaria debe ser de su conexión de Meta, la pieza suya y la bienvenida con su texto', async () => {
  for (const [over, why] of [
    [{ ad_account_id: 'act_999' }, /cuenta publicitaria/],
    [{ connection_id: otherConnectionId, ad_account_id: 'act_999' }, /cuenta publicitaria/],
    [{ asset_id: crypto.randomUUID() }, /no existe/],
    [{ prefill_text: '' }, /texto que el cliente/],
    [{ age_min: 50, age_max: 30 }, /edad/],
    [{ countries: ['MEX'] }, /dos letras/],
    [{ daily_budget: 0 }, /mayor a cero/],
  ] as const) {
    const r = await owner('POST', '/api/ads/whatsapp', draftBody(over));
    assert.equal(r.statusCode, 400, `${JSON.stringify(over)} → ${r.body}`);
    assert.match([r.json().error, ...(r.json().issues ?? [])].join(' '), why);
  }
  assert.equal((await agent('POST', '/api/ads/whatsapp', draftBody())).statusCode, 403);
  const r = await owner('POST', '/api/ads/whatsapp', draftBody());
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([r.json().status, r.json().currency, r.json().countries, r.json().daily_budget], ['draft', 'MXN', ['MX'], 150]);
});

const lastSent = (path: string) => [...ext.requests].reverse().find((x) => x.path === `/api/v1${path}`)!;
const videoUploads = () => ext.requests.filter((x) => x.path === '/api/v1/ads/videos' && x.method === 'POST').length;

t('con un video: se sube una vez a la cuenta publicitaria, Meta lo revisa por su id y con ese mismo se publica; un PNG con nombre de video no pasa', async () => {
  const d = (await owner('POST', '/api/ads/whatsapp', draftBody({ asset_id: video, name: 'Con video' }))).json();
  const r = await owner('POST', `/api/ads/whatsapp/${d.id}/check`);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([r.json().status, r.json().problems], ['checked', []]);
  const up = lastSent('/ads/videos').body;
  assert.match(up.videoUrl, /^https:\/\/cdn\.zernio\.example\/up\//);
  assert.deepEqual([up.accountId, up.adAccountId, up.async], ['ads_meta', 'act_111', true]);
  const sent = lastSent('/ads/messaging');
  assert.match(sent.body.video.id, /^vid_/);
  assert.equal(sent.body.imageUrl, undefined, 'foto o video, nunca los dos');
  const uploads = videoUploads();
  await owner('POST', `/api/ads/whatsapp/${d.id}/check`);
  await withLaunch(true, async () => assert.equal((await owner('POST', `/api/ads/whatsapp/${d.id}/launch`, { confirm_budget: 150 })).json().status, 'launched'));
  assert.equal(videoUploads(), uploads, 'no se vuelve a subir');
  assert.deepEqual(zer.adsCreated.at(-1).video, sent.body.video);

  const fake = await asset(h.accountId, 'video', 'no-es-video.mp4');
  fs.writeFileSync(path.join(config.uploadsDir, `${h.accountId}/creativo/no-es-video.mp4`), PNG);
  const bad = (await owner('POST', '/api/ads/whatsapp', draftBody({ asset_id: fake, name: 'Video falso' }))).json();
  const n = zer.adsCreated.length;
  const c = await owner('POST', `/api/ads/whatsapp/${bad.id}/check`);
  assert.equal(c.statusCode, 400, c.body);
  assert.match(c.json().error, /MP4/);
  assert.equal(zer.adsCreated.length, n);
});

t('un video que Meta sigue procesando no se da por bueno y se retoma sin subirlo otra vez; uno que no pudo procesar se dice', async () => {
  setVideoWait({ totalMs: 30, everyMs: 10 });
  const d = (await owner('POST', '/api/ads/whatsapp', draftBody({ asset_id: video, name: 'Video lento' }))).json();
  const check = () => owner('POST', `/api/ads/whatsapp/${d.id}/check`);
  try {
    zer.adVideoStatus = 'processing';
    const slow = await check();
    assert.equal(slow.statusCode, 409, slow.body);
    assert.match(slow.json().error, /todavía está procesando/);
    const n = videoUploads();
    const id = (await draftRow(d.id)).ads_video_id;
    zer.adVideos.set(id, 'ready');
    assert.equal((await check()).json().status, 'checked');
    assert.equal(videoUploads(), n, 'sigue con el mismo');
    // Lo borraron en Meta: se dice y la siguiente revisión lo sube otra vez.
    zer.adVideos.delete(id);
    assert.match((await check()).json().error, /ya no tiene ese video/);
    zer.adVideoStatus = 'error';
    const bad = await check();
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /no pudo procesar/);
    assert.equal((await draftRow(d.id)).ads_video_id, '', 'el que falló no se reutiliza');
  } finally { zer.adVideoStatus = 'ready'; }
});

t('a una página web: pide un enlace https y un botón, va por la creación de tráfico y no lleva mensaje de bienvenida', async () => {
  for (const link_url of ['', 'http://hotel.mx', 'https://usuario:clave@hotel.mx', 'hotel.mx']) {
    const r = await owner('POST', '/api/ads/whatsapp', draftBody({ destination: 'web', link_url }));
    assert.equal(r.statusCode, 400, link_url);
    assert.match(r.json().error, /https:\/\//);
  }
  assert.equal((await owner('POST', '/api/ads/whatsapp', draftBody({ destination: 'web', link_url: 'https://hotel.mx', cta: 'WHATSAPP_MESSAGE' }))).statusCode, 400);
  const d = (await owner('POST', '/api/ads/whatsapp', draftBody({ destination: 'web', link_url: 'HTTPS://Hotel.mx/promo?x=1', cta: 'BOOK_NOW', ends_on: '2099-01-31' }))).json();
  assert.deepEqual([d.destination, d.welcome_text, d.ends_on], ['web', '', '2099-01-31']);
  const c = (await owner('POST', `/api/ads/whatsapp/${d.id}/check`)).json();
  assert.equal(c.status, 'checked', JSON.stringify(c.problems));
  assert.ok(!c.warnings.some((w: string) => /agente encendido/.test(w)), 'nadie tiene que contestar');
  const { imageUrl, ...sent } = lastSent('/ads/create').body;
  assert.match(imageUrl, /^https:/);
  assert.deepEqual(sent, { accountId: 'ads_meta', adAccountId: 'act_111', name: 'Promo diciembre', goal: 'traffic', linkUrl: 'https://hotel.mx/promo?x=1', callToAction: 'BOOK_NOW',
    budgetAmount: 150, budgetType: 'daily', currency: 'MXN', headline: 'Habitación doble 20% menos', body: 'Escríbenos por WhatsApp y apartamos tu fecha.',
    countries: ['MX'], ageMin: 25, ageMax: 55, endDate: '2099-01-31', validateOnly: true });
  await withLaunch(true, async () => {
    const r = await owner('POST', `/api/ads/whatsapp/${d.id}/launch`, { confirm_budget: 150 });
    assert.equal(r.json().status, 'launched', r.body);
  });
  assert.deepEqual([zer.adsCreated.at(-1).path, zer.adsCreated.at(-1).validateOnly], ['/ads/create', undefined]);
});

t('a Messenger o Instagram: abre ese chat y avisa si ningún agente lo contesta', async () => {
  for (const [destination, sentAs, name] of [['messenger', 'messenger', 'Messenger'], ['instagram', 'instagram_direct', 'Instagram']]) {
    const d = (await owner('POST', '/api/ads/whatsapp', draftBody({ destination, link_url: 'https://no-se-usa.mx' }))).json();
    assert.equal(d.link_url, '');
    const c = (await owner('POST', `/api/ads/whatsapp/${d.id}/check`)).json();
    assert.equal(c.status, 'checked');
    assert.ok(c.warnings.some((w: string) => w.includes(`contestando en ${name}`)), c.warnings.join(' | '));
    const sent = lastSent('/ads/messaging').body;
    assert.deepEqual([sent.destination, sent.preset], [sentAs, undefined]);
  }
});

t('empleo, vivienda y crédito: se declara a Meta con sus países y las edades quedan en 18 a 65', async () => {
  const d = (await owner('POST', '/api/ads/whatsapp', draftBody({ special_category: 'EMPLOYMENT', age_min: 25, age_max: 35 }))).json();
  assert.deepEqual([d.age_min, d.age_max], [18, 65]);
  await owner('POST', `/api/ads/whatsapp/${d.id}/check`);
  const sent = lastSent('/ads/messaging').body;
  assert.deepEqual([sent.specialAdCategories, sent.specialAdCategoryCountry, sent.ageMin, sent.ageMax], [['EMPLOYMENT'], ['MX'], 18, 65]);
  assert.equal((await owner('POST', '/api/ads/whatsapp', draftBody({ special_category: 'OTRA' }))).statusCode, 400);
});

t('fecha final: no se acepta una que ya pasó, ni al revisar, publicar o reanudar un anuncio que se quedó guardado', async () => withLaunch(true, async () => {
  assert.match((await owner('POST', '/api/ads/whatsapp', draftBody({ ends_on: '2020-01-01' }))).json().error, /ya pasó/);
  assert.equal((await owner('POST', '/api/ads/whatsapp', draftBody({ ends_on: '2099-02-31' }))).statusCode, 400);
  const id = await ready({ ends_on: '2099-01-31' });
  const before = zer.adsCreated.length;
  await pool.query(`UPDATE ad_whatsapp_drafts SET ends_on = '2020-01-01' WHERE id = $1`, [id]);
  assert.match((await launchIt(id)).json().error, /ya pasó/);
  assert.match((await owner('POST', `/api/ads/whatsapp/${id}/check`)).json().error, /ya pasó/);
  assert.equal(zer.adsCreated.length, before);
  await pool.query(`UPDATE ad_whatsapp_drafts SET status = 'paused', platform_campaign_id = 'cmp_vieja' WHERE id = $1`, [id]);
  assert.match((await owner('POST', `/api/ads/whatsapp/${id}/resume`)).json().error, /ya terminó/);
  // Uno publicado que ya terminó deja de contar como activo; uno que termina hoy, no.
  const live = await ready({ ends_on: '2099-01-31' });
  await pool.query(`UPDATE ad_whatsapp_drafts SET status = 'launched', ends_on = CASE WHEN id = $1 THEN current_date - 5 ELSE current_date END WHERE id = ANY($2::uuid[])`, [id, [id, live]]);
  await closeEndedAds();
  assert.deepEqual([(await draftRow(id)).status, (await draftRow(live)).status], ['paused', 'launched']);
}));

t('un borrador de hace más de una semana vuelve a subir su foto: Zernio ya borró la primera', async () => {
  const d = (await owner('POST', '/api/ads/whatsapp', draftBody({ name: 'De hace días' }))).json();
  const sentUrl = async () => {
    const r = await owner('POST', `/api/ads/whatsapp/${d.id}/check`);
    assert.equal(r.statusCode, 200, r.body);
    return [...ext.requests].reverse().find((x) => x.path === '/api/v1/ads/messaging')!.body.imageUrl;
  };
  const first = await sentUrl();
  assert.equal(await sentUrl(), first, 'reciente: la misma');
  await pool.query(`UPDATE ad_whatsapp_drafts SET media_uploaded_at = now() - interval '8 days' WHERE id = $1`, [d.id]);
  assert.notEqual(await sentUrl(), first);
});

t('«Revisar» manda el anuncio a Meta en modo de solo revisión: no crea nada ni gasta, y queda listo en esa versión', async () => {
  const d = (await owner('POST', '/api/ads/whatsapp', draftBody())).json();
  const before = zer.adsCreated.length;
  const r = await owner('POST', `/api/ads/whatsapp/${d.id}/check`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(zer.adsCreated.length, before, 'nada creado');
  const sent = [...ext.requests].reverse().find((x) => x.path === '/api/v1/ads/messaging')!;
  assert.equal(sent.headers['idempotency-key'], undefined);
  assert.match(sent.body.imageUrl, /^https:\/\/cdn\.zernio\.example\/up\//, 'la foto se sube a Zernio y Meta la toma de ahí');
  assert.deepEqual(
    { ...sent.body, imageUrl: 'x' },
    { accountId: 'ads_meta', adAccountId: 'act_111', name: 'Promo diciembre', preset: 'click_to_whatsapp', budgetAmount: 150, budgetType: 'daily', currency: 'MXN',
      headline: 'Habitación doble 20% menos', body: 'Escríbenos por WhatsApp y apartamos tu fecha.', imageUrl: 'x', countries: ['MX'], ageMin: 25, ageMax: 55,
      welcomeMessage: { text: '¡Hola! ¿Para qué fechas buscas?', prefillText: 'Quiero la promo de diciembre' }, validateOnly: true });
  const out = r.json();
  assert.equal(out.status, 'checked');
  assert.equal(out.ready_to_launch, true);
  assert.match(out.warnings.join(' '), /creative/, 'lo que Meta no pudo confirmar se dice');
  assert.match(out.warnings[0], /«20%».*no está en la información del negocio/, 'primero, la promoción que el negocio no tiene');
  await h.authed('POST', `/api/chatbots/${h.botId}/knowledge`, { category: 'promociones', title: 'Diciembre', content: 'Habitación doble con 20% de descuento en diciembre.' });
  const known = (await owner('POST', `/api/ads/whatsapp/${d.id}/check`)).json();
  assert.ok(!known.warnings.some((w: string) => w.includes('20%')), 'ya registrada, no se avisa');
  // La foto se sube una sola vez.
  const n = presigns();
  await owner('POST', `/api/ads/whatsapp/${d.id}/check`);
  assert.equal(presigns(), n);
});

t('lo que Meta rechaza al revisar queda en palabras del negocio y el anuncio sigue sin revisar', async () => {
  const d = (await owner('POST', '/api/ads/whatsapp', draftBody())).json();
  zer.adsMessagingFail = { status: 422, body: { error: { type: 'platform_error', code: 'whatsapp_number_not_linked', message: 'WhatsApp number is not linked to the Page', param: 'whatsappPhoneNumber' } } };
  const r = await owner('POST', `/api/ads/whatsapp/${d.id}/check`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().status, 'draft');
  assert.deepEqual(r.json().problems, ['El número de WhatsApp no está ligado a la página de Facebook. Lígalo en la configuración de la página.']);
  zer.adsMessagingFail = { status: 400, body: { error: { type: 'invalid_request_error', code: 'something_new', message: 'Headline too long', param: 'headline' } } };
  assert.match((await owner('POST', `/api/ads/whatsapp/${d.id}/check`)).json().problems[0], /Headline too long \(headline\)/);
});

t('«Lanzar» está apagado por omisión: ni revisado y con código se crea el anuncio', async () => {
  const d = (await owner('POST', '/api/ads/whatsapp', draftBody())).json();
  await owner('POST', `/api/ads/whatsapp/${d.id}/check`);
  const before = zer.adsCreated.length;
  const r = await owner('POST', `/api/ads/whatsapp/${d.id}/launch`, { confirm_budget: 150 });
  assert.equal(r.statusCode, 403);
  assert.match(r.json().error, /ADS_LAUNCH_ENABLED/);
  assert.equal(zer.adsCreated.length, before);
  assert.equal((await draftRow(d.id)).status, 'checked');
});

t('lanzar pide: administrador, código reciente, versión revisada sin cambios, el mismo presupuesto y bajo el tope', async () => withLaunch(true, async () => {
  const d = (await owner('POST', '/api/ads/whatsapp', draftBody())).json();
  const before = zer.adsCreated.length;
  // Sin revisar.
  assert.match((await owner('POST', `/api/ads/whatsapp/${d.id}/launch`, { confirm_budget: 150 })).json().error, /Primero «Revisar»/);
  await owner('POST', `/api/ads/whatsapp/${d.id}/check`);
  // Un agente no lanza.
  assert.equal((await agent('POST', `/api/ads/whatsapp/${d.id}/launch`, { confirm_budget: 150 })).statusCode, 403);
  // Otro presupuesto escrito.
  assert.match((await owner('POST', `/api/ads/whatsapp/${d.id}/launch`, { confirm_budget: 1500 })).json().error, /mismo presupuesto/);
  // Cambiar el borrador después de revisarlo obliga a revisar otra vez.
  const edited = (await owner('PUT', `/api/ads/whatsapp/${d.id}`, draftBody({ body: 'Otro texto' }))).json();
  assert.deepEqual([edited.status, edited.version, edited.ready_to_launch], ['draft', 2, false]);
  assert.match((await owner('POST', `/api/ads/whatsapp/${d.id}/launch`, { confirm_budget: 150 })).json().error, /Primero «Revisar»/);
  // Sobre el tope de la instalación.
  const big = (await owner('POST', '/api/ads/whatsapp', draftBody({ daily_budget: config.ads.maxDailyBudget + 1 }))).json();
  await owner('POST', `/api/ads/whatsapp/${big.id}/check`);
  assert.match((await owner('POST', `/api/ads/whatsapp/${big.id}/launch`, { confirm_budget: config.ads.maxDailyBudget + 1 })).json().error, /tope/);
  // Código viejo: se pide otra vez.
  await owner('POST', `/api/ads/whatsapp/${d.id}/check`);
  await freshCode(false);
  assert.equal((await owner('POST', `/api/ads/whatsapp/${d.id}/launch`, { confirm_budget: 150 })).json().code, 'step_up');
  await freshCode(true);
  assert.equal(zer.adsCreated.length, before, 'nada se creó');
}));

t('se paga solo el anuncio que se leyó: si alguien lo cambió y lo revisó otra vez, no se publica', async () => withLaunch(true, async () => {
  const d = (await owner('POST', '/api/ads/whatsapp', draftBody())).json();
  await owner('PUT', `/api/ads/whatsapp/${d.id}`, draftBody({ body: 'Otro texto' }));
  assert.equal((await owner('POST', `/api/ads/whatsapp/${d.id}/check`)).json().ready_to_launch, true);
  const before = zer.adsCreated.length;
  const old = await owner('POST', `/api/ads/whatsapp/${d.id}/launch`, { confirm_budget: 150, version: d.version });
  assert.equal(old.statusCode, 409);
  assert.match(old.json().error, /cambió después de que lo revisaste/);
  assert.equal(zer.adsCreated.length, before);
  assert.equal((await owner('POST', `/api/ads/whatsapp/${d.id}/launch`, { confirm_budget: 150, version: 2 })).statusCode, 200);
}));

t('lanzar crea el anuncio una sola vez, guarda la campaña y programa traer sus cifras', async () => withLaunch(true, async () => {
  const d = (await owner('POST', '/api/ads/whatsapp', draftBody())).json();
  await owner('POST', `/api/ads/whatsapp/${d.id}/check`);
  const before = zer.adsCreated.length;
  const r = await owner('POST', `/api/ads/whatsapp/${d.id}/launch`, { confirm_budget: '150' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(zer.adsCreated.length, before + 1);
  const created = zer.adsCreated.at(-1);
  assert.equal(created.validateOnly, undefined);
  assert.equal(created.idempotencyKey, `riverrun-ctwa-${d.id}-v1`);
  const row = await draftRow(d.id);
  assert.equal(row.status, 'launched');
  assert.match(row.platform_campaign_id, /^cmp_/);
  assert.match(row.platform_ad_id, /^pad_/);
  assert.ok(row.launched_by && row.launched_at);
  const job = (await pool.query(`SELECT 1 FROM jobs WHERE type = 'ads_sync' AND payload->>'connection_id' = $1`, [connectionId])).rowCount;
  assert.equal(job, 1);
  // Otro clic: ya no está revisado, nada nuevo.
  assert.equal((await owner('POST', `/api/ads/whatsapp/${d.id}/launch`, { confirm_budget: 150 })).statusCode, 409);
  assert.equal(zer.adsCreated.length, before + 1);
  // Lanzado: ni se edita ni se borra aquí.
  assert.equal((await owner('PUT', `/api/ads/whatsapp/${d.id}`, draftBody())).statusCode, 409);
  assert.equal((await owner('DELETE', `/api/ads/whatsapp/${d.id}`)).statusCode, 409);
}));

/** Un anuncio ya revisado y listo para lanzar. */
async function ready(over: Record<string, unknown> = {}) {
  const d = (await owner('POST', '/api/ads/whatsapp', draftBody(over))).json();
  await owner('POST', `/api/ads/whatsapp/${d.id}/check`);
  return d.id as string;
}
const launchIt = (id: string) => owner('POST', `/api/ads/whatsapp/${id}/launch`, { confirm_budget: 150 });
const createdFor = (id: string) => zer.adsCreated.filter((c) => c.idempotencyKey.includes(id)).length;

t('si se corta la conexión y el anuncio sí se creó: queda «sin confirmar», nada lo publica de nuevo y reintentar recupera el mismo', async () => withLaunch(true, async () => {
  const id = await ready();
  zer.adsMessagingDrop = true;
  const r = await launchIt(id);
  assert.equal(r.statusCode, 502, r.body);
  assert.match(r.json().error, /No sabemos si el anuncio se publicó/);
  assert.equal(createdFor(id), 1, 'Meta sí lo creó');
  assert.equal((await draftRow(id)).status, 'unconfirmed');
  // Editar (llave nueva), revisar o borrar abrirían la puerta a un segundo anuncio.
  assert.equal((await owner('PUT', `/api/ads/whatsapp/${id}`, draftBody({ body: 'Otro texto' }))).statusCode, 409);
  assert.equal((await owner('POST', `/api/ads/whatsapp/${id}/check`)).statusCode, 409);
  assert.equal((await owner('DELETE', `/api/ads/whatsapp/${id}`)).statusCode, 409);
  const shown = (await owner('GET', '/api/ads/whatsapp')).json().drafts.find((d: any) => d.id === id);
  const left = (await pool.query(`SELECT extract(epoch FROM retry_until - launch_started_at) / 60 AS min FROM ad_whatsapp_drafts WHERE id = $1`, [id])).rows[0].min;
  assert.ok(Number(left) < 15, 'pasados 15 minutos la misma llave podría crear (y cobrar) otro anuncio');
  assert.deepEqual([shown.ready_to_launch, shown.can_retry], [false, true]);
  // Un rechazo al reintentar (p. ej. la llave de Zernio) no dice nada del primer intento: sigue la duda.
  zer.adsMessagingFail = { status: 401, body: { error: 'Unauthorized' } };
  assert.equal((await launchIt(id)).statusCode, 502);
  assert.equal((await draftRow(id)).status, 'unconfirmed');
  assert.equal((await launchIt(id)).statusCode, 200);
  assert.equal(createdFor(id), 1, 'el mismo anuncio, no otro');
  const row = await draftRow(id);
  assert.equal(row.status, 'launched');
  assert.match(row.platform_campaign_id, /^cmp_/);
}));

t('pasado el plazo en que Zernio reconoce la llave ya no se reintenta: solo una persona que revisó en Meta lo libera', async () => withLaunch(true, async () => {
  const id = await ready();
  zer.adsMessagingDrop = true;
  await launchIt(id);
  await pool.query(`UPDATE ad_whatsapp_drafts SET retry_until = now() - interval '1 minute' WHERE id = $1`, [id]);
  assert.equal((await launchIt(id)).statusCode, 409);
  assert.equal(createdFor(id), 1);
  assert.equal((await agent('POST', `/api/ads/whatsapp/${id}/resolve`, { published: true })).statusCode, 403);
  const yes = await owner('POST', `/api/ads/whatsapp/${id}/resolve`, { published: true });
  assert.equal(yes.json().status, 'launched');
  assert.match(yes.json().warnings[0], /Meta/);
  assert.equal((await owner('POST', `/api/ads/whatsapp/${id}/resolve`, { published: false })).statusCode, 409, 'ya resuelto');
}));

t('una falla del servidor (5xx) deja la duda y no se reintenta con la llave; si no se publicó, se revisa y sale con llave nueva', async () => withLaunch(true, async () => {
  const id = await ready();
  zer.adsMessagingFail = { status: 502, body: { error: { type: 'platform_error', message: 'Meta timed out' } } };
  const r = await launchIt(id);
  assert.equal(r.statusCode, 502);
  assert.doesNotMatch(r.json().error, /no lo aceptaron/, 'no se cuenta como rechazo');
  assert.equal((await draftRow(id)).status, 'unconfirmed');
  assert.equal((await launchIt(id)).statusCode, 409);
  assert.equal((await owner('POST', `/api/ads/whatsapp/${id}/resolve`, { published: false })).json().status, 'failed');
  assert.equal((await launchIt(id)).statusCode, 409, 'primero se revisa otra vez');
  await owner('POST', `/api/ads/whatsapp/${id}/check`);
  assert.equal((await launchIt(id)).statusCode, 200);
  assert.deepEqual(zer.adsCreated.filter((c) => c.idempotencyKey.includes(id)).map((c) => c.idempotencyKey), [`riverrun-ctwa-${id}-v2`]);
}));

t('una respuesta que llega tarde no reabre el anuncio: una falla no pisa lo que siguió y un éxito lo deja publicado', async () => withLaunch(true, async () => {
  for (const [fail, expected] of [[{ status: 422, body: { error: { code: 'budget_too_low', message: 'x' } } }, 'unconfirmed'], [null, 'launched']] as const) {
    const id = await ready();
    zer.adsMessagingFail = fail;
    // Mientras Zernio responde, el intento se da por atorado y pasa a «sin confirmar».
    zer.adsMessagingBefore = async () => { await pool.query(`UPDATE ad_whatsapp_drafts SET status = 'unconfirmed', retry_until = now() + interval '1 hour' WHERE id = $1`, [id]); };
    await launchIt(id);
    assert.equal((await draftRow(id)).status, expected);
  }
}));

t('un rechazo claro de Meta sí queda como «no se publicó» y se puede corregir; uno que dejó algo creado, no', async () => withLaunch(true, async () => {
  const id = await ready();
  zer.adsMessagingFail = { status: 422, body: { error: { code: 'budget_too_low', message: 'Budget too low' } } };
  assert.match((await launchIt(id)).json().error, /presupuesto diario es menor/);
  assert.equal((await draftRow(id)).status, 'failed');
  assert.equal((await owner('PUT', `/api/ads/whatsapp/${id}`, draftBody())).statusCode, 200);
  const left = await ready();
  zer.adsMessagingFail = { status: 400, body: { error: { code: 'invalid_field_value', message: 'x', created: [{ type: 'campaign', id: '1', cleanup: 'left_behind' }] } } };
  await launchIt(left);
  assert.equal((await draftRow(left)).status, 'unconfirmed');
}));

t('uno que se quedó «lanzando» (el proceso se cayó) pasa a «sin confirmar» y se puede reintentar con la misma llave', async () => withLaunch(true, async () => {
  const id = await ready();
  await pool.query(`UPDATE ad_whatsapp_drafts SET status = 'launching', launch_started_at = now() - interval '10 minutes' WHERE id = $1`, [id]);
  assert.ok((await releaseStuckLaunches()) >= 1);
  assert.equal((await draftRow(id)).status, 'unconfirmed');
  assert.equal((await launchIt(id)).statusCode, 200);
  assert.equal(createdFor(id), 1);
}));

t('si Meta crea el anuncio pero no lo enciende, queda en pausa sin gastar y se dice por qué', async () => withLaunch(true, async () => {
  const d = (await owner('POST', '/api/ads/whatsapp', draftBody())).json();
  await owner('POST', `/api/ads/whatsapp/${d.id}/check`);
  zer.adsActivationFails = true;
  try {
    const r = await owner('POST', `/api/ads/whatsapp/${d.id}/launch`, { confirm_budget: 150 });
    assert.equal(r.json().status, 'paused');
    assert.match(r.json().warnings[0], /no lo encendió/);
  } finally {
    zer.adsActivationFails = false;
  }
  // Reanudar enciende también el conjunto y el anuncio: solo con la campaña se vería «Publicado» sin mostrarse.
  const row = await draftRow(d.id);
  const n = zer.adPartStatusChanges.length;
  assert.equal((await owner('POST', `/api/ads/whatsapp/${d.id}/resume`)).json().status, 'launched');
  assert.deepEqual(zer.adPartStatusChanges.slice(n), [{ part: 'ad', id: row.platform_ad_id, status: 'active' }, { part: 'adset', id: row.platform_adset_id, status: 'active' }]);
  await owner('POST', `/api/ads/whatsapp/${d.id}/pause`);
  await owner('POST', `/api/ads/whatsapp/${d.id}/resume`);
  assert.equal(zer.adPartStatusChanges.length, n + 2, 'después basta la campaña');
}));

t('pausar y reanudar la campaña en Meta; reanudar vuelve a gastar y pide el lanzamiento encendido', async () => {
  let id = '';
  await withLaunch(true, async () => {
    const d = (await owner('POST', '/api/ads/whatsapp', draftBody())).json();
    await owner('POST', `/api/ads/whatsapp/${d.id}/check`);
    await owner('POST', `/api/ads/whatsapp/${d.id}/launch`, { confirm_budget: 150 });
    id = d.id;
  });
  const campaign = (await draftRow(id)).platform_campaign_id;
  const p = await owner('POST', `/api/ads/whatsapp/${id}/pause`);
  assert.equal(p.json().status, 'paused');
  assert.deepEqual(zer.adStatusChanges.at(-1), { campaignId: campaign, status: 'paused', platform: 'facebook' });
  assert.equal((await owner('POST', `/api/ads/whatsapp/${id}/resume`)).statusCode, 403, 'apagado: no se reanuda');
  await withLaunch(true, async () => {
    await pool.query(`UPDATE ad_whatsapp_drafts SET daily_budget = 999999 WHERE id = $1`, [id]);
    const over = await owner('POST', `/api/ads/whatsapp/${id}/resume`);
    assert.equal(over.statusCode, 409, 'con un presupuesto arriba del tope no se reanuda');
    assert.match(over.json().error, /pasa del tope/);
    await pool.query(`UPDATE ad_whatsapp_drafts SET daily_budget = 150 WHERE id = $1`, [id]);
    assert.equal((await owner('POST', `/api/ads/whatsapp/${id}/resume`)).json().status, 'launched');
  });
  assert.deepEqual(zer.adStatusChanges.at(-1), { campaignId: campaign, status: 'active', platform: 'facebook' });
});

t('otro negocio no ve ni toca los anuncios de este; un borrador se borra', async () => {
  const d = (await owner('POST', '/api/ads/whatsapp', draftBody())).json();
  const asOther = (m: string, u: string, b?: any) => h.authed(m, u, { ...(b ?? {}), account_id: otherAccount });
  assert.equal((await asOther('GET', `/api/ads/whatsapp?account_id=${otherAccount}`)).json().drafts.length, 0);
  for (const [m, u] of [['PUT', `/api/ads/whatsapp/${d.id}`], ['DELETE', `/api/ads/whatsapp/${d.id}`], ['POST', `/api/ads/whatsapp/${d.id}/check`]]) {
    const r = await asOther(m, u, m === 'PUT' ? draftBody({ connection_id: otherConnectionId, ad_account_id: 'act_999', asset_id: null }) : undefined);
    assert.equal(r.statusCode, 404, `${m} ${u}: ${r.body}`);
  }
  assert.equal((await owner('DELETE', `/api/ads/whatsapp/${d.id}`)).statusCode, 200);
  assert.equal(await draftRow(d.id), undefined);
});

t('Copiloto y asistentes externos: ven y arman (revisado por Meta, con «Deshacer»), pausar se aprueba, y publicar no existe', async () => {
  const k = await owner('POST', '/api/mcp-keys', { name: 'Hermes anuncios', areas: ['contenido'], autonomy: 'reversible' });
  assert.equal(k.statusCode, 200, k.body);
  let n = 0;
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const r = await h.app.inject({ method: 'POST', url: '/mcp', payload: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${k.json().key}` } });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().result;
  };
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await rpc('tools/call', { name, arguments: args });
    let data: any = null;
    try { data = JSON.parse(res.content[0].text.split('\n\n').pop()); } catch { /* error en texto */ }
    return { ...res, data };
  };
  const names: string[] = (await rpc('tools/list')).tools.map((x: any) => x.name);
  assert.ok(names.includes('ver_anuncios_whatsapp') && names.includes('preparar_anuncio_whatsapp'), names.join(','));
  assert.ok(!names.some((x) => /anuncio/.test(x) && /lanzar|publicar|reanudar/.test(x)), 'publicar un anuncio (gasta) solo en el panel');

  const seen = await tool('ver_anuncios_whatsapp');
  assert.equal(seen.isError, false, seen.content[0].text);
  assert.deepEqual(seen.data.cuentas_publicitarias.map((a: any) => [a.conexion_id, a.cuenta_id]), [[connectionId, 'act_111']]);
  assert.equal(seen.data.publicar_encendido, false);

  const before = zer.adsCreated.length;
  const made = await tool('preparar_anuncio_whatsapp', {
    conexion_id: connectionId, cuenta_id: 'act_111', pieza_id: photo, nombre: 'Desde Hermes', titulo: 'Fin de semana', texto: 'Escríbenos por WhatsApp',
    presupuesto_diario: 120, paises: ['mx'], bienvenida: 'Hola', texto_escrito: 'Quiero informes',
  });
  assert.equal(made.isError, false, made.content[0].text);
  const row = (await pool.query(`SELECT * FROM ad_whatsapp_drafts WHERE name = 'Desde Hermes'`)).rows[0];
  assert.equal(row.status, 'checked', 'Meta lo revisó sin publicarlo');
  assert.equal(zer.adsCreated.length, before, 'no se creó ningún anuncio');

  const { rows: [action] } = await pool.query(`SELECT id FROM copilot_actions WHERE tool = 'preparar_anuncio_whatsapp' AND status = 'done' ORDER BY created_at DESC LIMIT 1`);
  assert.equal((await owner('POST', `/api/copilot/actions/${action.id}/undo`)).statusCode, 200);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ad_whatsapp_drafts WHERE id = $1`, [row.id])).rows[0].n, 0);

  const kept = (await owner('POST', '/api/ads/whatsapp', draftBody({ name: 'Para pausar' }))).json();
  const pause = await tool('pausar_anuncio_whatsapp', { anuncio_id: kept.id });
  assert.equal(pause.isError, true, 'un borrador no se pausa');
  assert.match(pause.content[0].text, /solo se pausan los publicados/);
});
