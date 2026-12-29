/** Las comprobaciones fijas de los lineamientos y el encargo que llega completo al motor creativo. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
const { avoidedIn } = await import('../src/brand-words.js');
const { ruleProblems, withEmojis } = await import('../src/social/campaign-guidelines.js');
const { completeOrder } = await import('../src/team/order.js');

const guide = (o: Record<string, unknown> = {}) => ({
  formality: 'tu', tone: ['cercano'], emojis: 'normal' as const, words_use: [], words_avoid: [], topics: [], brand: '', campaign: '', spanish: true, names: [], ...o,
});
const post = (text: string) => ({ number: 1, text, short_text: '', title: '', visual: '' });

test('las palabras que el negocio no usa se encuentran en plural, en femenino y sin acento, pero no dentro de otra', () => {
  assert.deepEqual(avoidedIn('Los más BARATOS y la opción económica', ['barato', 'económico', 'oferta']), ['barato', 'económico']);
  assert.deepEqual(avoidedIn('Abaratamos el envío', ['barato']), []);
  assert.deepEqual(avoidedIn('Cuida tu cara en tu casa, a la moda', ['caro', 'caso', 'modo']), []);
  assert.deepEqual(avoidedIn('Calidad al mejor precio', ['mejor precio']), ['mejor precio']);
  assert.deepEqual(avoidedIn('Solo $900 (IVA incluido)', ['$', '(a+)+']), ['$']);
});

test('el trato contrario se marca, salvo en un nombre propio, una etiqueta, otro idioma o si la campaña pide otro', () => {
  const usted = guide({ formality: 'usted' });
  assert.equal(ruleProblems(post('Reserva tu mesa'), usted).length, 1);
  assert.equal(ruleProblems(post('Reserve su mesa'), usted).length, 0);
  assert.equal(ruleProblems(post('En Tu Casa lo esperamos #tucasa'), guide({ formality: 'usted', names: ['Tu Casa'] })).length, 0);
  assert.equal(ruleProblems(post('Le esperamos a usted'), guide()).length, 1);
  assert.equal(ruleProblems(post('Reserva tu mesa'), guide({ formality: 'usted', campaign: 'Aquí háblales de tú' })).length, 0);
  assert.equal(ruleProblems(post('Reserva tu mesa'), guide({ formality: 'usted', brand: 'Siempre muestra fotos de tu producto' })).length, 1);
  assert.equal(ruleProblems(post('Tu es belle'), guide({ formality: 'usted', spanish: false })).length, 0);
});

test('los emojis se ajustan a lo configurado sin volver a escribir, y no si los lineamientos hablan de ellos', () => {
  assert.equal(withEmojis(post('Hola 😀 mundo'), guide({ emojis: 'none' })).text.includes('😀'), false);
  assert.equal(withEmojis(post('Hola 😀 mundo'), guide({ emojis: 'none', campaign: 'Usa emojis de playa' })).text.includes('😀'), true);
});

test('lo que pidió el dueño va primero en el brief y su estilo visual se respeta', () => {
  const task = { kind: 'brief_creativo', payload: { producto_id: 'p1', pedido: 'En la playa, sin personas', estilo_visual: 'caricatura' } };
  const ask = (tipo: string, opciones: Record<string, unknown>, producto_id = 'p1') => ({ tipo, producto_id, opciones });
  assert.deepEqual(completeOrder('pedir_contenido', ask('comercial', { calidad: 'final', brief: 'Luz de tarde' }), task).opciones,
    { calidad: 'final', brief: 'En la playa, sin personas\nLuz de tarde', estilo_visual: 'caricatura' });
  // Ya venía completo: no se repite.
  assert.equal(completeOrder('pedir_contenido', ask('imagenes', { brief: 'En la PLAYA, sin personas y con sol' }), task).opciones.brief, 'En la PLAYA, sin personas y con sol');
  // Un reintento después de una falla conserva el encargo.
  assert.equal(completeOrder('pedir_contenido', ask('variaciones', {}), { kind: 'pieza_terminada', payload: { encargo: task.payload } }).opciones.brief, 'En la playa, sin personas');
  assert.equal(completeOrder('pedir_contenido', ask('variaciones', {}), { kind: 'pieza_terminada', payload: { encargo: { trabajo_id: 't', encargo: task.payload } } }).opciones.estilo_visual, 'caricatura');
  // Tipos sin esas opciones, otro producto u otra herramienta: igual que antes.
  assert.deepEqual(completeOrder('pedir_contenido', ask('fotos_estudio', {}), task).opciones, { brief: 'En la playa, sin personas' });
  assert.deepEqual(completeOrder('pedir_contenido', ask('video_anuncio', {}), task).opciones, {});
  assert.deepEqual(completeOrder('pedir_contenido', ask('imagenes', {}, 'p2'), task).opciones, {});
  assert.deepEqual(completeOrder('publicar', { opciones: {} }, task).opciones, {});
});
