/** Qué cuenta como «el mismo texto» que aprobó el Revisor y qué textos lleva una llamada a Meta (src/team/handoff.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { metaTexts, sameText, verdictFor } = await import('../src/team/handoff.js');

const APPROVED = 'Título: Casco Pro\nTexto: Casco Pro certificado en $1,890.\nAplica solo en tienda.';

test('el texto aprobado se reconoce completo o por su cuerpo completo; mayúsculas, espacios y emojis no importan', () => {
  assert.ok(sameText('Casco Pro certificado en $1,890.', 'Casco  Pro certificado en $1,890. 🏍️'));
  assert.ok(sameText('Texto: Casco Pro certificado en $1,890.', 'Casco Pro certificado en $1,890.'));
  assert.ok(sameText('Casco Pro certificado en $1,890.\nAplica solo en tienda.', APPROVED));
});

test('otro precio, una promesa agregada o un pedazo de renglón no son el texto aprobado', () => {
  assert.ok(!sameText('Casco Pro certificado en $1,490.', APPROVED));
  assert.ok(!sameText('Casco Pro certificado en $1,890. Envío gratis.', APPROVED));
  assert.ok(!sameText('Casco Pro certificado', APPROVED));
  assert.ok(!sameText('Casco Pro certificado en $1,890.', APPROVED), 'sin su condición es otro texto');
  assert.ok(!sameText('Casco de regalo: Moto en $42,500.', 'Moto en $42,500.'), 'solo se quitan los rótulos conocidos');
  assert.ok(!sameText('  ', APPROVED));
});

test('manda el último dictamen de ese texto: uno bloqueado después de aprobado ya no sirve', () => {
  const v = (texto: string, dictamen: string) => ({ texto, dictamen, from_agent: 'contenido' });
  assert.equal(verdictFor('Hola', [v('Hola', 'bloquear'), v('Hola', 'aprobado')])?.dictamen, 'bloquear');
  assert.equal(verdictFor('Hola', [v('Hola', 'aprobado'), v('Hola', 'bloquear')])?.dictamen, 'aprobado');
  assert.equal(verdictFor('Hola', [v('Título: X\nTexto: Hola', 'bloquear'), v('Hola', 'aprobado')])?.dictamen, 'bloquear', 'también si lo bloqueó dentro de un anuncio');
  assert.equal(verdictFor('Otro', [v('Hola', 'aprobado')]), null);
});

test('Meta: encuentra el texto del anuncio aunque vaya anidado, y separa títulos y bienvenida', () => {
  const t = metaTexts({
    name: 'Interno', object_story_spec: { link_data: { message: 'Texto uno', name: 'x', description: 'Corta' } },
    asset_feed_spec: { bodies: [{ text: 'Texto dos' }], titles: [{ text: 'Título' }] }, page_welcome_message: '{"text_format":{"message":{"text":"¡Hola!"}}}',
  });
  assert.deepEqual(t.main, ['Texto uno', 'Texto dos']);
  assert.deepEqual(t.extras, ['Corta', 'Título', '¡Hola!']);
  assert.deepEqual(metaTexts({ name: 'Campaña', daily_budget: 100 }), { main: [], extras: [] });
});
