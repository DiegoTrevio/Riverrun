/** Formulario de Contenido y Publicidad: lo que arma el panel es lo que el servidor acepta, y el cine existe en el motor. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CHARACTER_TYPES, CHARACTER_VOICES, CINE_CONTROLS, KINDS, LOOKS, MS_STYLES, REAL_ONLY_QUALITIES as PANEL_REAL_ONLY, PHOTO_MODEL_OPTIONS, PREVIEW_QUALITIES as PANEL_PREVIEW, QUALITIES, SCENE_MODEL_OPTIONS, VIDEO_MODEL_OPTIONS, VIDEO_STYLES, kindsOf } from '../public/js/creative-kinds.js';
import { AD_FORMATS, ANGLES, adTextBlock, adTexts } from '../public/js/creative-ads.js';
import { AD_KINDS, CHARACTER_TYPES as SERVER_TYPES, CHARACTER_VOICES as SERVER_VOICES, JobInput, PHOTO_MODELS, PREVIEW_QUALITIES, REAL_ONLY_QUALITIES, SCENE_MODELS, VIDEO_PHOTO_MODELS, VIDEO_REF_MODELS, VIDEO_STYLES as SERVER_STYLES, VISUAL_STYLES, sectionOf } from '../src/creative/jobs.js';
import { CREATIVE_KINDS } from '../src/creative/motor-client.js';

const PRODUCT = '6f1c1a52-2b7e-4a7e-9d0c-6a3f8a1b2c3d';
const GUION = { titulo: 'Tu noche', escenas: [{ visual: 'La botella en una mesa', voz: 'Tu noche empieza aquí.' }, { visual: '', voz: '' }], cierre: 'Escríbenos' };
/** Lo que la persona llenaría además de los valores por omisión del formulario. */
const FILLED: Record<string, Record<string, unknown>> = {
  clonar: { referencia: '0a1b2c3d.png' },
  editar: { pieza: 'post-feed', instruccion: 'el fondo más claro' },
  video_guion: { guion: GUION }, video_presentador: { guion: GUION }, video_clonar: { guion: GUION, referencia: '0a1b2c3d4e5f6a7b.mp4' },
  video_variaciones: { guion: GUION, video: 'v-1a2b3c4d-1' }, video_traducir: { video: 'v-1a2b3c4d-1' },
  video_corregir: { fuente: 'video', video: 'v-1a2b3c4d-1', instruccion: 'que el logo se vea derecho' },
  video_alargar: { fuente: 'comercial', comercial: 'cine' },
  video_cambiar_producto: { fuente: 'referencia', referencia: '0a1b2c3d4e5f6a7b.mp4' },
  video_mover: { fuente: 'video', video: 'v-1a2b3c4d-2' },
  video_estilo: { fuente: 'referencia', referencia: '0a1b2c3d4e5f6a7b.mp4' },
  personaje: { nombre: 'Luna', descripcion: 'Mujer amable de cabello rizado' },
};
const defaults = (kind: string) => Object.fromEntries(KINDS[kind].fields.filter((f: any) => f.default !== undefined).map((f: any) => [f.key, structuredClone(f.default)]));
const build = (kind: string, extra: Record<string, unknown> = {}) => ({ kind, product_id: PRODUCT, options: KINDS[kind].collect({ ...defaults(kind), ...FILLED[kind], ...extra }) });

test('cada tipo del formulario existe en el motor y está en su apartado', () => {
  assert.deepEqual([...kindsOf('contenido'), ...kindsOf('publicidad')].sort(), Object.keys(KINDS).sort());
  for (const kind of Object.keys(KINDS)) {
    assert.ok((CREATIVE_KINDS as readonly string[]).includes(kind), kind);
    assert.equal(sectionOf(kind) === 'advertising' ? 'publicidad' : 'contenido', KINDS[kind].section, kind);
  }
  assert.deepEqual(kindsOf('publicidad').sort(), [...AD_KINDS].sort());
});

test('con los valores por omisión y lo mínimo llenado, cada tipo pasa la validación del servidor', () => {
  for (const kind of Object.keys(KINDS)) {
    const r = JobInput.safeParse(build(kind));
    assert.ok(r.success, `${kind}: ${r.success ? '' : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
});

test('el guion pierde las escenas vacías, el cine se manda solo cuando se pide y el video fuente es uno solo', () => {
  assert.deepEqual(build('video_guion').options.guion.escenas, [GUION.escenas[0]]);
  assert.equal(build('video_guion').options.cine, undefined);
  assert.deepEqual(build('video_guion', { usar_cine: true, cine: { camara: 'drone-orbit' } }).options.cine, { camara: 'drone-orbit' });
  assert.equal(build('comercial', { calidad: 'final', cine: { luz: 'window' } }).options.cine, undefined);
  assert.deepEqual(build('comercial', { calidad: 'cine', cine: { luz: 'window' } }).options, { calidad: 'cine', cine: { luz: 'window' } });
  // Cambiar de «galería» a «el comercial» deja el video anterior guardado, pero solo se manda la fuente elegida.
  const alargar = build('video_alargar', { video: 'v-1a2b3c4d-1' }).options;
  assert.deepEqual(alargar, { comercial: 'cine', duracion: 5 });
  assert.ok(JobInput.safeParse({ kind: 'video_alargar', product_id: PRODUCT, options: alargar }).success);
  // Textos vacíos no viajan: el servidor pone sus valores por omisión.
  assert.deepEqual(build('imagenes', { brief: '   ' }).options, {});
});

test('las calidades del panel son las que acepta el servidor', () => {
  for (const [calidad] of QUALITIES) assert.ok(JobInput.safeParse({ kind: 'comercial', product_id: PRODUCT, options: { calidad } }).success, calidad);
  const motor = fs.readFileSync(new URL('../../motor-creativo/config/settings.yaml', import.meta.url), 'utf8');
  const allowed = /allowed_tiers: \[([^\]]*)\]/.exec(motor)![1].split(',').map((v) => v.trim());
  for (const [calidad] of QUALITIES) assert.ok(allowed.includes(calidad), `el motor acepta ${calidad}`);
});

test('la vista previa de cuadros solo viaja con las calidades que arrancan del producto real', () => {
  const comercial = (values: Record<string, unknown>) => build('comercial', values).options;
  assert.deepEqual(comercial({ calidad: 'realista_hd', vista_previa: true }), { calidad: 'realista_hd', vista_previa: true });
  // con otra calidad viaja igual y el servidor la rechaza con un mensaje claro (nunca se cobra el video sin avisar)
  assert.deepEqual(comercial({ calidad: 'final', vista_previa: true }), { calidad: 'final', vista_previa: true });
  assert.deepEqual([...PANEL_PREVIEW], [...PREVIEW_QUALITIES]);
  const motor = fs.readFileSync(new URL('../../motor-creativo/config/settings.yaml', import.meta.url), 'utf8');
  for (const q of PREVIEW_QUALITIES.filter((x) => x !== 'economico')) {
    assert.match(motor, new RegExp(`\\n  ${q}: \\{[^}]*anchors: true`), `${q} arranca de tu producto real en el motor`);
  }
  const ok = JobInput.safeParse({ kind: 'comercial', product_id: PRODUCT, options: { calidad: 'realista_kling', vista_previa: true } });
  assert.ok(ok.success);
  const bad = JobInput.safeParse({ kind: 'comercial', product_id: PRODUCT, options: { calidad: 'final', vista_previa: true } });
  assert.ok(!bad.success && bad.error.issues.some((i) => i.path.includes('vista_previa')));
});

test('cada valor de cine que ofrece el panel existe en motor-creativo/config/settings.yaml', () => {
  const yaml = fs.readFileSync(new URL('../../motor-creativo/config/settings.yaml', import.meta.url), 'utf8');
  const start = yaml.indexOf('    controls:');
  const block = yaml.slice(start, yaml.indexOf('# ─', start));
  const motor: Record<string, string[]> = Object.fromEntries([...block.matchAll(/(\w+): \{field: \w+, values: \[([^\]]*)\]\}/g)].map((m) => [m[1], m[2].split(',').map((v) => v.trim()).filter(Boolean)]));
  assert.deepEqual(Object.keys(CINE_CONTROLS).sort(), Object.keys(motor).sort());
  for (const [name, def] of Object.entries(CINE_CONTROLS) as [string, { values: [string, string][] }][]) {
    for (const [value] of def.values) assert.ok(motor[name].includes(value), `${name}: ${value}`);
  }
});

const SETTINGS = fs.readFileSync(new URL('../../motor-creativo/config/settings.yaml', import.meta.url), 'utf8');
/** Bloque de settings.yaml que empieza en `start` (hasta la siguiente sección `# ─`). */
const section = (start: string) => { const i = SETTINGS.indexOf(start); assert.ok(i >= 0, start); return SETTINGS.slice(i, SETTINGS.indexOf('# ─', i)); };

test('los estilos de Marketing Studio del panel existen en el motor', () => {
  const block = section('marketing_studio:');
  for (const [kind, styles] of Object.entries(MS_STYLES) as [string, [string, string][]][]) {
    const studio = block.slice(block.indexOf(`\n    ${kind}:`) + 1);
    const next = studio.search(/\n    [a-z_]+:\n/);
    const own = next > 0 ? studio.slice(0, next) : studio;
    for (const [style] of styles) assert.match(own, new RegExp(`\\n        ${style}: \\{`), `${kind}: ${style}`);
  }
  for (const kind of ['fotos_estudio', 'marketplace', 'anuncios_graficos']) assert.ok(JobInput.safeParse(build(kind, { estilo: MS_STYLES[kind][0][0] })).success, kind);
});

test('los modelos de imagen del panel son los del servidor y existen en el motor con ese uso', () => {
  const block = section('image_models:');
  const usesOf = (key: string) => { const m = block.match(new RegExp(`\\n  ${key}:\\n    uses: \\[([^\\]]*)\\]`)); assert.ok(m, key); return m[1].split(',').map((x) => x.trim()); };
  assert.deepEqual(PHOTO_MODEL_OPTIONS.map(([v]: [string]) => v).filter(Boolean).sort(), [...PHOTO_MODELS].sort());
  assert.deepEqual(SCENE_MODEL_OPTIONS.map(([v]: [string]) => v).filter(Boolean).sort(), [...SCENE_MODELS].sort());
  for (const k of PHOTO_MODELS) assert.ok(usesOf(k).includes('foto'), k);
  for (const k of SCENE_MODELS) assert.ok(usesOf(k).includes('escena'), k);
  assert.deepEqual(build('variaciones', { modelo_escena: 'ideogram-4' }).options.modelo_escena, 'ideogram-4');
  assert.equal(build('imagenes').options.modelo_foto, undefined, 'el recomendado no viaja');
});

test('tipos y voces del personaje coinciden con el servidor y el motor', () => {
  const block = section('ai_influencer:');
  assert.deepEqual(CHARACTER_TYPES.map(([v]: [string]) => v), [...SERVER_TYPES]);
  assert.deepEqual(CHARACTER_VOICES.map(([v]: [string]) => v), [...SERVER_VOICES]);
  for (const t of SERVER_TYPES) assert.match(block, new RegExp(`[{ ]${t}: `), t);
  for (const v of SERVER_VOICES) assert.match(block, new RegExp(`\\n    ${v}: "`), v);
});

test('el presentador ofrece los personajes de la marca del producto', () => {
  const field = KINDS.video_presentador.fields.find((f: any) => f.key === 'presentador');
  const opts = field.options({ characters: [['pj-1a2b3c4d', 'Luna (personaje de tu marca)']] });
  assert.ok(opts.some(([v]: [string]) => v === 'sofia') && opts.some(([v]: [string]) => v === 'pj-1a2b3c4d'));
  assert.ok(JobInput.safeParse(build('video_presentador', { presentador: 'pj-1a2b3c4d' })).success);
});

test('los modelos de video del panel y del servidor existen en el motor con su papel en el estudio', () => {
  const block = SETTINGS.slice(SETTINGS.indexOf('\nmodels:'), SETTINGS.indexOf('\nvideo_tools:'));
  const roleOf = (key: string) => block.match(new RegExp(`\\n  ${key.replace(/\./g, '\\.')}:\\n    studio_role: (\\w+)`))?.[1];
  for (const k of VIDEO_REF_MODELS) assert.equal(roleOf(k), 'referencias', k);
  for (const k of VIDEO_PHOTO_MODELS) assert.equal(roleOf(k), 'primer_cuadro', k);
  for (const [v] of VIDEO_MODEL_OPTIONS as [string][]) if (v) assert.ok((VIDEO_REF_MODELS as readonly string[]).includes(v), v);
  // el modelo viaja solo si se eligió y nunca junto con el modo cine
  assert.equal(build('video_guion').options.modelo_video, undefined);
  assert.equal(build('video_guion', { modelo_video: 'minimax-h3-ref' }).options.modelo_video, 'minimax-h3-ref');
  const cine = build('video_guion', { modelo_video: 'minimax-h3-ref', usar_cine: true, cine: {} }).options;
  assert.equal(cine.modelo_video, undefined);
  assert.ok(JobInput.safeParse(build('video_variaciones', { modelo_video: 'kling-o3-ref' })).success);
  const both = JobInput.safeParse({ kind: 'video_guion', product_id: PRODUCT, options: { guion: GUION, cine: {}, modelo_video: 'kling-o3-ref' } });
  assert.ok(!both.success && both.error.issues.some((i) => i.message.includes('modo cine')));
  assert.ok(!JobInput.safeParse({ kind: 'video_guion', product_id: PRODUCT, options: { guion: GUION, modelo_video: 'sora-9' } }).success);
});

test('cambiar estilo y mover: estilos del motor, versión económica y presentador', () => {
  const block = section('video_tools:');
  assert.deepEqual(VIDEO_STYLES.map(([v]: [string]) => v), [...SERVER_STYLES]);
  for (const style of SERVER_STYLES) assert.match(block, new RegExp(`\\n      ${style}: \\{nombre: `), style);
  assert.deepEqual(build('video_estilo').options, { referencia: '0a1b2c3d4e5f6a7b.mp4', estilo: 'anime' });
  assert.ok(!JobInput.safeParse({ kind: 'video_estilo', product_id: PRODUCT, options: { video: 'v-1a2b3c4d-1', estilo: 'Acuarela' } }).success);
  assert.deepEqual(build('video_mover').options, { video: 'v-1a2b3c4d-2' }, 'tu producto y la versión normal no viajan');
  const trend = build('video_mover', { presentador: 'valeria', economico: true }).options;
  assert.deepEqual(trend, { video: 'v-1a2b3c4d-2', presentador: 'valeria', economico: true });
  assert.ok(JobInput.safeParse({ kind: 'video_mover', product_id: PRODUCT, options: trend }).success);
  const field = KINDS.video_mover.fields.find((f: any) => f.key === 'presentador');
  assert.ok(field.options({ characters: [['pj-1a2b3c4d', 'Luna']] }).some(([v]: [string]) => v === 'pj-1a2b3c4d'));
});

test('Publicidad: promoción, textos nuevos y frase inicial viajan solo cuando se llenan', () => {
  assert.deepEqual(build('anuncios').options, { plataformas: ['meta'], objetivo: 'whatsapp', variantes: 3 });
  const ad = build('anuncios', { promocion: ' 2x1 este sábado ', textos_nuevos: true });
  assert.deepEqual(ad.options, { plataformas: ['meta'], objetivo: 'whatsapp', variantes: 3, promocion: '2x1 este sábado', textos_nuevos: true });
  assert.ok(JobInput.safeParse(ad).success);
  const video = build('video_anuncio', { gancho: 'Tu noche empieza aquí' });
  assert.deepEqual(video.options, { objetivo: 'whatsapp', gancho: 'Tu noche empieza aquí', duracion: 15 });
  assert.ok(JobInput.safeParse(video).success);
  assert.ok(!JobInput.safeParse(build('anuncios', { promocion: 'x'.repeat(61) })).success);
});

test('«Repetir con cambios»: las opciones guardadas de un trabajo de Publicidad vuelven a dar el mismo pedido', () => {
  for (const kind of kindsOf('publicidad')) {
    const saved = JobInput.parse(build(kind, { brief: 'Para el Día de las Madres' }));
    const again = JobInput.parse({ kind, product_id: PRODUCT, options: KINDS[kind].collect({ ...defaults(kind), ...structuredClone(saved.options) }) });
    assert.deepEqual(again, saved, kind);
  }
});

test('los textos del anuncio se muestran con el nombre de cada campo, y los enfoques y formatos son los del motor', () => {
  const meta = { texto_principal: 'Ámbar que se queda.', encabezado: 'Huele a ti', descripcion: 'Pide el tuyo', headline: 'Huele a ti', angulo: 'beneficio' };
  assert.deepEqual(adTexts(meta).map((x) => x.label), ['Texto principal', 'Título', 'Descripción']);
  assert.equal(adTextBlock(adTexts({ texto: 'Hola', texto_en_imagen: 'Hola' })), 'Texto del anuncio: Hola');
  assert.deepEqual(adTexts({ guion: { titulo: 'x' } }), []);
  const copy = fs.readFileSync(new URL('../../motor-creativo/vidios/ad_copy.py', import.meta.url), 'utf8');
  const block = copy.slice(copy.indexOf('\nANGLES = {'), copy.indexOf('}', copy.indexOf('\nANGLES = {')));
  assert.deepEqual([...block.matchAll(/\n    "(\w+)":/g)].map((m) => m[1]), Object.keys(ANGLES));
  const formats = [...section('  platforms:\n    meta:').matchAll(/formats: \[([^\]]*)\]/g)].flatMap((m) => m[1].split(',').map((x) => x.trim()));
  for (const f of formats) assert.ok(AD_FORMATS[f as keyof typeof AD_FORMATS], f);
});

test('estilo visual: el panel, el servidor y el motor tienen los mismos estilos y no se mezclan con las calidades realistas', () => {
  assert.deepEqual(LOOKS.map(([v]: [string]) => v), [...VISUAL_STYLES]);
  assert.deepEqual(PANEL_REAL_ONLY, [...REAL_ONLY_QUALITIES]);
  const block = section('looks:');
  for (const look of VISUAL_STYLES) assert.match(block, new RegExp(`\\n  ${look}:\\n    nombre: `), look);
  // Cada tipo que genera imágenes o video con el motor ofrece el estilo y lo manda tal cual.
  for (const kind of ['imagenes', 'disenos', 'variaciones', 'clonar', 'comercial', 'video_guion', 'video_presentador', 'video_clonar', 'video_variaciones', 'anuncios', 'conceptos']) {
    const options = build(kind, { estilo_visual: 'caricatura', calidad: 'final' }).options;
    assert.equal(options.estilo_visual, 'caricatura', kind);
    const r = JobInput.safeParse({ kind, product_id: PRODUCT, options });
    assert.ok(r.success, `${kind}: ${r.success ? '' : r.error.issues.map((i) => i.message).join('; ')}`);
  }
  assert.equal(build('comercial').options.estilo_visual, undefined, 'sin elegir no viaja: lo decide el pedido o realista');
  const mixed = JobInput.safeParse({ kind: 'comercial', product_id: PRODUCT, options: { calidad: 'realista_hd', estilo_visual: 'anime' } });
  assert.ok(!mixed.success && mixed.error.issues.some((i) => i.message.includes('estilo animado o dibujado')));
  assert.ok(JobInput.safeParse({ kind: 'comercial', product_id: PRODUCT, options: { calidad: 'realista', estilo_visual: 'realista' } }).success);
  assert.ok(!JobInput.safeParse({ kind: 'comercial', product_id: PRODUCT, options: { calidad: 'economico', vista_previa: true, estilo_visual: 'anime' } }).success);
  assert.ok(!JobInput.safeParse({ kind: 'imagenes', product_id: PRODUCT, options: { estilo_visual: 'acuarela' } }).success);
});
