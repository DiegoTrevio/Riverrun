/**
 * Ofertas sin cifra que el negocio no dijo (meses sin intereses, sin enganche, a mitad de precio…) en publicaciones y
 * anuncios. Los casos son los mismos que revisa el motor creativo, para que los dos digan lo mismo.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { unbackedOffers } from '../src/social/offer-checks.js';
import { brandIssues } from '../src/team/brand-check.js';

interface Pair { negocio: string; texto: string }
const CASES = JSON.parse(fs.readFileSync(new URL('../../motor-creativo/tests/ofertas.json', import.meta.url), 'utf8')) as {
  negocio: string[]; inventado: string[]; legitimo: string[]; respaldado: Pair[]; no_respalda: Pair[];
};

test('una oferta que el negocio no dijo se marca, y lo que no es oferta pasa', () => {
  for (const t of CASES.inventado) assert.ok(unbackedOffers(t, CASES.negocio).length, `se coló: ${t}`);
  for (const t of CASES.legitimo) assert.deepEqual(unbackedOffers(t, CASES.negocio), [], t);
});

test('lo que el negocio sí ofrece se puede decir; una negación no lo respalda', () => {
  for (const c of CASES.respaldado) assert.deepEqual(unbackedOffers(c.texto, [c.negocio]), [], `${c.negocio} → ${c.texto}`);
  for (const c of CASES.no_respalda) assert.ok(unbackedOffers(c.texto, [c.negocio]).length, `${c.negocio} → ${c.texto}`);
});

test('lo marcado usa las mismas palabras con o sin información: así se sabe si sigue en el texto corregido', () => {
  for (const t of CASES.inventado) assert.deepEqual(unbackedOffers(t, CASES.negocio), unbackedOffers(t, []), t);
});

test('un texto muy largo se revisa sin trabarse', () => {
  const started = Date.now();
  unbackedOffers('mil '.repeat(16_000) + '$1'.repeat(8000) + ' a la '.repeat(8000), ['no '.repeat(20_000)]);
  assert.ok(Date.now() - started < 2000);
});

test('el Revisor de marca no aprueba ofertas que el negocio no dijo', () => {
  const rules = (t: string, sources?: string[]) => brandIssues(t, [42500], [], sources).map((i) => i.regla);
  assert.deepEqual(rules('Italika DM 250 en $42,500, sin enganche.', ['Italika DM 250']), ['oferta']);
  assert.deepEqual(rules('Italika DM 250 en $42,500, sin enganche.', ['Motos sin enganche']), []);
  // Con cifra: el porcentaje, el 2x1 y lo gratis deben ser los del negocio.
  const promo = ['20% de descuento en cascos. Envío gratis en Monterrey.'];
  for (const t of ['Cascos con 50% de descuento.', 'Cascos 2x1.', 'Mantenimiento gratis.', '30% menos en cascos']) assert.deepEqual([...new Set(rules(t, promo))], ['oferta'], t);
  for (const t of ['Cascos con 20% de descuento.', 'Envío gratis en Monterrey.', 'Pago 100% seguro y 10 % más ligera.', 'Gluten free y sugar-free. Feel free to ask.']) assert.deepEqual(rules(t, promo), [], t);
});
