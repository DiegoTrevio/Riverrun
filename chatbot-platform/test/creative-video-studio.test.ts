/** Estudio de video de Contenido: guiones, video desde guion o foto, presentador, clonar, variaciones y traducción. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { fake, fakeUrl, multipart, PNG } from './creative-fake.js';

process.env.MOTOR_URL = fakeUrl;
process.env.MOTOR_TOKEN = fake.token;
const { createHarness, dbAvailable, pool } = await import('./harness.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
type Session = Awaited<ReturnType<typeof h.loginAs>>;
let account: { id: string };
let admin: Session, agent: Session;
let productId = '';

const GUION = {
  titulo: 'Tu noche', angulo: 'Ritual de noche',
  escenas: [{ visual: 'Close-up of the bottle on a marble table', voz: 'Tu noche empieza aquí.' }, { visual: 'A hand sprays the perfume', voz: 'Ámbar y vainilla.' }],
  cierre: 'Escríbenos',
};
/** Un MP4 mínimo: lo que Riverrun revisa es su firma (caja ftyp); la duración la revisa el motor. */
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(32)]);
const upload = (who: Session, url: string, buffer: Buffer, name: string) => {
  const m = multipart(buffer, name);
  return h.app.inject({ method: 'POST', url, payload: m.payload, headers: { cookie: who.cookie, 'content-type': m['content-type'] } });
};
const sentOptions = () => (fake.requests.filter((x) => x.path === '/estimar').at(-1)?.body as any)?.options;

before(async () => {
  if (!ok) return;
  h = await createHarness();
  account = await h.addAccount({ name: 'Perfumes Puebla', admin: { email: 'admin@perfumes.test', password: 'Pz-206-Qx-406-Kv' } });
  await h.addUser({ account_id: account.id, email: 'agente@perfumes.test', password: 'Pz-208-Qx-408-Kv', role: 'agent' });
  admin = await h.loginAs('admin@perfumes.test', 'Pz-206-Qx-406-Kv');
  agent = await h.loginAs('agente@perfumes.test', 'Pz-208-Qx-408-Kv');
  await pool.query(`UPDATE accounts SET creative_enabled = true WHERE id = $1`, [account.id]);
  fake.reset();
  const p = await admin('POST', '/api/creative/products', { title: 'Perfume Noir', price: '$899 MXN', currency: 'MXN' });
  assert.equal(p.statusCode, 200, p.body);
  productId = p.json().id;
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('video desde guion: Riverrun completa los valores por omisión y el motor recibe el guion tal cual', async () => {
  fake.reset();
  const r = await admin('POST', '/api/creative/estimate', { kind: 'video_guion', product_id: productId, options: { guion: GUION } });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(sentOptions(), { guion: GUION, formato: 'vertical', duracion: 15, cantidad: 1, idioma: 'es', voz: 'narrador' });
  for (const [kind, options] of [
    ['video_presentador', { guion: GUION, presentador: 'sofia', cantidad: 2 }],
    ['video_clonar', { guion: GUION, referencia: '0a1b2c3d4e5f6a7b.mp4' }],
    ['video_variaciones', { video: 'v-1a2b3c4d-1', guion: GUION, formato: 'cuadrado' }],
    ['video_traducir', { video: 'v-1a2b3c4d-1', idioma: 'en' }],
    ['video_ideas', { cantidad: 4, brief: 'para Día de las Madres' }],
  ] as const) {
    const e = await admin('POST', '/api/creative/estimate', { kind, product_id: productId, options });
    assert.equal(e.statusCode, 200, `${kind}: ${e.body}`);
  }
});

t('video: lo que el motor rechazaría se detiene en Riverrun sin llegar al motor', async () => {
  fake.reset();
  const bad = [
    { kind: 'video_guion', options: { guion: { ...GUION, escenas: Array(7).fill(GUION.escenas[0]) } } },
    { kind: 'video_guion', options: { guion: { ...GUION, escenas: [] } } },
    { kind: 'video_guion', options: { guion: { ...GUION, escenas: [{}, { visual: '', voz: '' }] } } },
    { kind: 'video_guion', options: { guion: GUION, duracion: 45 } },
    { kind: 'video_guion', options: { guion: GUION, cantidad: 9 } },
    { kind: 'video_guion', options: { guion: GUION, voz: 'presentador' } },
    { kind: 'video_guion', options: { guion: { ...GUION, extra: 1 } } },
    { kind: 'video_guion', options: { guion: GUION, foto: '../fuera.png' } },
    { kind: 'video_presentador', options: { guion: GUION } },
    { kind: 'video_clonar', options: { guion: GUION, referencia: '../../x.mp4' } },
    { kind: 'video_variaciones', options: { video: 'otro', guion: GUION } },
    { kind: 'video_traducir', options: { video: 'v-1a2b3c4d-1', idioma: 'de' } },
  ];
  for (const b of bad) {
    const r = await admin('POST', '/api/creative/estimate', { ...b, product_id: productId });
    assert.equal(r.statusCode, 400, `${JSON.stringify(b)}: ${r.body}`);
  }
  assert.equal(fake.requests.filter((x) => x.path === '/estimar').length, 0);
  const ad = await admin('POST', '/api/advertising/estimate', { kind: 'video_guion', product_id: productId, options: { guion: GUION } });
  assert.equal(ad.json().code, 'use_creative', 'el estudio de video está en Contenido, no en Publicidad');
});

t('Higgsfield completo: corregir, alargar, cambiar producto, mover, estilo, modelo de video, cine y conceptos llegan al motor con sus valores', async () => {
  fake.reset();
  const cases = [
    ['video_corregir', { video: 'v-1a2b3c4d-1', instruccion: 'que la etiqueta no se deforme' }, { video: 'v-1a2b3c4d-1', instruccion: 'que la etiqueta no se deforme' }],
    ['video_alargar', { video: 'v-1a2b3c4d-1' }, { video: 'v-1a2b3c4d-1', instruccion: '', duracion: 5 }],
    ['video_cambiar_producto', { referencia: '0a1b2c3d4e5f6a7b.mp4', resolucion: '1080p' }, { referencia: '0a1b2c3d4e5f6a7b.mp4', resolucion: '1080p', instruccion: '' }],
    ['video_mover', { comercial: 'realista' }, { comercial: 'realista', instruccion: '', economico: false }],
    ['video_mover', { referencia: '0a1b2c3d4e5f6a7b.mp4', economico: true, presentador: 'pj-1a2b3c4d' }, { referencia: '0a1b2c3d4e5f6a7b.mp4', instruccion: '', economico: true, presentador: 'pj-1a2b3c4d' }],
    ['video_estilo', { video: 'v-1a2b3c4d-1', estilo: 'juguete', resolucion: '480p' }, { video: 'v-1a2b3c4d-1', estilo: 'juguete', resolucion: '480p', instruccion: '' }],
    ['video_guion', { guion: GUION, modelo_video: 'minimax-h3-ref', voz: 'sin_voz', duracion: 10 }, { guion: GUION, modelo_video: 'minimax-h3-ref', formato: 'vertical', duracion: 10, cantidad: 1, idioma: 'es', voz: 'sin_voz' }],
    ['video_guion', { guion: GUION, cine: { camara: 'drone-orbit', paleta: 'neon-rain-at-midnight' } }, { guion: GUION, cine: { camara: 'drone-orbit', paleta: 'neon-rain-at-midnight' }, formato: 'vertical', duracion: 15, cantidad: 1, idioma: 'es', voz: 'narrador' }],
    ['comercial', { calidad: 'cine', cine: { lente: 'anamorphic' } }, { calidad: 'cine', cine: { lente: 'anamorphic' } }],
  ] as const;
  for (const [kind, options, sent] of cases) {
    const r = await admin('POST', '/api/creative/estimate', { kind, product_id: productId, options });
    assert.equal(r.statusCode, 200, `${kind}: ${r.body}`);
    assert.deepEqual(sentOptions(), sent, kind);
  }
  const ads = await admin('POST', '/api/advertising/estimate', { kind: 'conceptos', product_id: productId, options: { cantidad: 3, formato: '4:5' } });
  assert.equal(ads.statusCode, 200, ads.body);
  assert.deepEqual(sentOptions(), { cantidad: 3, formato: '4:5', con_texto: false, idioma: 'es' });
  const inCreative = await admin('POST', '/api/creative/estimate', { kind: 'conceptos', product_id: productId, options: {} });
  assert.equal(inCreative.json().code, 'use_advertising', 'los conceptos de anuncio están en Publicidad');
});

t('Higgsfield completo: lo que el motor rechazaría se detiene en Riverrun', async () => {
  fake.reset();
  const bad = [
    { kind: 'video_corregir', options: { video: 'v-1a2b3c4d-1' } },
    { kind: 'video_corregir', options: { video: 'v-1a2b3c4d-1', referencia: '0a1b2c3d4e5f6a7b.mp4', instruccion: 'más luz' } },
    { kind: 'video_corregir', options: { instruccion: 'más luz' } },
    { kind: 'video_alargar', options: { video: 'v-1a2b3c4d-1', duracion: 40 } },
    { kind: 'video_cambiar_producto', options: { referencia: '../x.mp4' } },
    { kind: 'video_mover', options: { comercial: 'premium' } },
    { kind: 'video_mover', options: { comercial: 'final', presentador: '../x' } },
    { kind: 'video_estilo', options: { comercial: 'final' } },
    { kind: 'video_estilo', options: { comercial: 'final', estilo: 'acuarela' } },
    { kind: 'video_guion', options: { guion: GUION, modelo_video: 'veo-9' } },
    { kind: 'video_guion', options: { guion: GUION, modelo_video: 'kling-o3-ref', cine: {} } },
    { kind: 'video_guion', options: { guion: GUION, cine: { camara: 'Vuelo Loco' } } },
    { kind: 'video_guion', options: { guion: GUION, cine: { zoom: 'x' } } },
    { kind: 'comercial', options: { calidad: 'final', cine: { camara: 'dolly-in' } } },
  ];
  for (const b of bad) {
    const r = await admin('POST', '/api/creative/estimate', { ...b, product_id: productId });
    assert.equal(r.statusCode, 400, `${JSON.stringify(b)}: ${r.body}`);
  }
  const conceptos = await admin('POST', '/api/advertising/estimate', { kind: 'conceptos', product_id: productId, options: { cantidad: 9 } });
  assert.equal(conceptos.statusCode, 400);
  assert.equal(fake.requests.filter((x) => x.path === '/estimar').length, 0);
});

t('estudios de imagen de Higgsfield: fotos de estudio, fichas, anuncios gráficos, personaje y modelos llegan al motor', async () => {
  fake.reset();
  const creative = [
    ['fotos_estudio', { estilo: 'lifestyle', formato: '3:4' }, { estilo: 'lifestyle', formato: '3:4', cantidad: 2 }],
    ['marketplace', {}, { cantidad: 2, formato: '1:1' }],
    ['personaje', { nombre: 'Luna', descripcion: 'Mujer amable', tipo: 'gato' }, { nombre: 'Luna', descripcion: 'Mujer amable', tipo: 'gato', voz: 'femenina', con_producto: false }],
    ['imagenes', { modelo_foto: 'grok-image-2', modelo_escena: 'ideogram-4' }, { modelo_foto: 'grok-image-2', modelo_escena: 'ideogram-4' }],
    ['variaciones', { modelo_escena: 'soul-standard' }, { cantidad: 4, formato: '4:5', nuevas: false, modelo_escena: 'soul-standard' }],
  ] as const;
  for (const [kind, options, sent] of creative) {
    const r = await admin('POST', '/api/creative/estimate', { kind, product_id: productId, options });
    assert.equal(r.statusCode, 200, `${kind}: ${r.body}`);
    assert.deepEqual(sentOptions(), sent, kind);
  }
  const ads = await admin('POST', '/api/advertising/estimate', { kind: 'anuncios_graficos', product_id: productId, options: { resolucion: '4k' } });
  assert.equal(ads.statusCode, 200, ads.body);
  assert.deepEqual(sentOptions(), { cantidad: 2, formato: '1:1', con_texto: true, resolucion: '4k' });
  assert.equal((await admin('POST', '/api/creative/estimate', { kind: 'anuncios_graficos', product_id: productId, options: {} })).json().code, 'use_advertising');
  assert.equal((await admin('POST', '/api/advertising/estimate', { kind: 'fotos_estudio', product_id: productId, options: {} })).json().code, 'use_creative');
  const before = fake.requests.filter((x) => x.path === '/estimar').length;
  const bad = [
    { kind: 'fotos_estudio', options: { formato: '4:5' } },
    { kind: 'fotos_estudio', options: { cantidad: 5 } },
    { kind: 'marketplace', options: { estilo: 'Fondo Blanco' } },
    { kind: 'personaje', options: { nombre: 'Luna' } },
    { kind: 'personaje', options: { nombre: 'Luna', descripcion: 'Amable', tipo: 'dragon' } },
    { kind: 'imagenes', options: { modelo_foto: 'ideogram-4' } },
    { kind: 'variaciones', options: { modelo_foto: 'grok-image-2' } },
  ];
  for (const b of bad) {
    const r = await admin('POST', '/api/creative/estimate', { ...b, product_id: productId });
    assert.equal(r.statusCode, 400, `${JSON.stringify(b)}: ${r.body}`);
  }
  assert.equal(fake.requests.filter((x) => x.path === '/estimar').length, before, 'lo inválido no llega al motor');
});

t('video de referencia: solo MP4/MOV/WebM, solo quien administra, y llega al motor', async () => {
  fake.reset();
  const url = `/api/creative/products/${productId}/reference-videos`;
  const png = await upload(admin, url, PNG, 'foto.png');
  assert.equal(png.statusCode, 400);
  assert.match(png.json().error, /MP4, MOV o WebM/);
  const m4a = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A '), Buffer.alloc(32)]);
  assert.equal((await upload(admin, url, m4a, 'audio.m4a')).statusCode, 400, 'un MP4 de solo audio no es video');
  assert.equal((await upload(agent, url, MP4, 'video.mp4')).statusCode, 403);
  assert.equal(fake.requests.filter((x) => x.path.endsWith('/videos-referencia')).length, 0);
  const r = await upload(admin, url, MP4, 'video.mp4');
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { name: '0a1b2c3d4e5f6a7b.mp4', seconds: 12.5 });
  const sent = fake.requests.find((x) => x.path === `/cuentas/${account.id}/productos/${productId}/videos-referencia`)!;
  assert.equal(sent.auth, `Bearer ${fake.token}`);
  assert.ok(sent.raw.includes(MP4.subarray(4, 12)), 'el video viaja completo al motor');
});

t('ideas de guion: el trabajo gratis guarda los guiones como pieza con su texto', async () => {
  fake.reset();
  fake.estimate = { ...fake.estimate, usd: 0, worst_usd: 0, free: true };
  const job = await admin('POST', '/api/creative/jobs', { kind: 'video_ideas', product_id: productId, options: { cantidad: 1 }, confirm_usd: 0, idempotency_key: 'ideas-video-0001' });
  assert.equal(job.statusCode, 202, job.body);
  const guiones = [GUION];
  fake.finish([...fake.jobs.keys()][0], { spent: 0, outputs: [{ path: 'output/estudio-video/guiones/v-1a2b3c4d.json', kind: 'json', data: Buffer.from(JSON.stringify({ guiones })), platform: '', format: 'guiones', copy: { guiones } }] });
  await h.fastForward();
  const assets = (await admin('GET', `/api/creative/assets?job_id=${job.json().id}`)).json();
  assert.equal(assets.length, 1);
  assert.equal(assets[0].format, 'guiones');
  assert.deepEqual(assets[0].meta.copy.guiones, guiones);
});
