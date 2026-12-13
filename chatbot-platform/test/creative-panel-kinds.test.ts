/** Formulario de Contenido y Publicidad: lo que arma el panel es lo que el servidor acepta, y el cine existe en el motor. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CINE_CONTROLS, KINDS, QUALITIES, kindsOf } from '../public/js/creative-kinds.js';
import { AD_KINDS, JobInput, sectionOf } from '../src/creative/jobs.js';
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
