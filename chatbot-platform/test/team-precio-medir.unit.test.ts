/**
 * Sin base de datos: lo que dispara el aviso de pago o precio (src/team/price-alerts.ts) y las reglas con que se miden
 * los agentes que antes solo se anotaban (src/team/measure.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paymentTrouble, priceKey } from '../src/team/price-alerts.js';
import {
  GIVE_UP_DAYS, PLAN_DAYS, PROPOSAL_DAYS, measureBrandVerdict, measureByAds, measureFinding, measureNotice, measurePlan,
  measureReviewed, measureVariants, type AdFate,
} from '../src/team/measure.js';

const rule = (m: { outcome: string; rule: string } | null) => (m ? [m.outcome, m.rule] : null);

test('pago o precio: detecta lo que escribe un cliente con problema de pago o de precio', () => {
  for (const t of [
    'Me rechazaron la tarjeta', 'la tarjeta no pasa', 'no me acepta la tarjeta', 'Fue declinado el pago',
    'hice la transferencia y no se refleja', 'el pago falló', 'falló el cobro', 'me cobraron doble', 'Tengo un cargo duplicado',
    'no reconozco el cargo', 'voy a pedir un contracargo', 'abrí una disputa con el banco',
  ]) assert.equal(paymentTrouble(t), 'pago', t);
  for (const t of ['Me dieron otro precio', 'en el anuncio decía un precio distinto']) assert.equal(paymentTrouble(t), 'precio', t);
  for (const t of [
    'Hola, ¿cuánto cuesta?', '¿aceptan tarjeta?', 'Ya pagué, gracias', 'Quiero pagar con transferencia', 'ok', '', 'precio?',
  ]) assert.equal(paymentTrouble(t), null, t);
});

test('precio: el mismo precio escrito distinto da la misma clave; sin cifras no hay clave', () => {
  assert.equal(priceKey('$1,200'), priceKey('$1,200.00'));
  assert.equal(priceKey('1200 MXN'), priceKey('$1,200.00 MXN'));
  assert.notEqual(priceKey('$1,200'), priceKey('$1,250'));
  assert.equal(priceKey('Pregunta por el precio'), '');
  assert.equal(priceKey(null), '');
});

const ad = (o: Partial<AdFate> = {}): AdFate => ({ launched: true, sales: 0, verdict: null, ...o });

test('por anuncios (Contenido, Estratega, Campaña): funcionó → acierto; pausado o deshecho → error; a los 30 días, neutral', () => {
  assert.deepEqual(rule(measureByAds({ ads: [ad({ sales: 1 })], ageDays: 3 })), ['acierto', 'anuncio_funciono']);
  assert.deepEqual(rule(measureByAds({ ads: [ad({ verdict: 'escalar' })], ageDays: 3 })), ['acierto', 'anuncio_funciono']);
  assert.deepEqual(rule(measureByAds({ ads: [ad({ verdict: 'pausar' })], ageDays: 3 })), ['error', 'anuncio_pausado']);
  assert.deepEqual(rule(measureByAds({ ads: [], ageDays: 3, discarded: 1 })), ['error', 'anuncio_pausado'], 'el dueño deshizo el borrador');
  assert.equal(measureByAds({ ads: [ad({ sales: 1 }), ad({ verdict: 'pausar' })], ageDays: 10 }), null, 'empate: se espera');
  assert.deepEqual(rule(measureByAds({ ads: [ad({ sales: 1 }), ad({ verdict: 'pausar' })], ageDays: GIVE_UP_DAYS })), ['neutral', 'anuncios_mixtos']);
  assert.deepEqual(rule(measureByAds({ ads: [ad()], ageDays: GIVE_UP_DAYS })), ['neutral', 'sin_resultado_claro']);
  assert.deepEqual(rule(measureByAds({ ads: [ad({ launched: false })], ageDays: GIVE_UP_DAYS })), ['neutral', 'no_se_publico']);
  assert.deepEqual(rule(measureByAds({ ads: [], ageDays: GIVE_UP_DAYS })), ['neutral', 'sin_anuncios']);
  const m = measureByAds({ ads: [ad({ sales: 2 }), ad({ launched: false })], ageDays: 3 })!;
  assert.deepEqual(m.evidence, { anuncios: 2, publicados: 1, funcionaron: 1, pausados: 0, ventas: 2 });
  assert.equal(m.by, 'auditor');
});

test('dictamen del Revisor de marca: lo aprobado que funciona acierta; lo detenido que sí funcionó es error', () => {
  assert.deepEqual(rule(measureBrandVerdict({ dictamen: 'aprobado', ads: [ad({ sales: 1 })], ageDays: 3 })), ['acierto', 'aprobada_funciono']);
  assert.deepEqual(rule(measureBrandVerdict({ dictamen: 'aprobado', ads: [ad({ verdict: 'pausar' })], ageDays: 3 })), ['error', 'aprobada_pausada']);
  assert.deepEqual(rule(measureBrandVerdict({ dictamen: 'cambios', ads: [ad({ sales: 1 })], ageDays: 3 })), ['error', 'detenida_funciono']);
  assert.deepEqual(rule(measureBrandVerdict({ dictamen: 'bloquear', ads: [ad({ verdict: 'pausar' })], ageDays: 3 })), ['acierto', 'detenida_fallo']);
  assert.equal(measureBrandVerdict({ dictamen: 'bloquear', ads: [], ageDays: 3 }), null);
  assert.deepEqual(rule(measureBrandVerdict({ dictamen: 'bloquear', ads: [], ageDays: GIVE_UP_DAYS })), ['neutral', 'no_se_publico']);
  assert.deepEqual(rule(measureBrandVerdict({ dictamen: null, ads: [], ageDays: 3 })), ['neutral', 'sin_dictamen']);
});

test('variantes del Probador: con ganadora acierta; a los 30 días sin ganadora y con dos publicadas es error', () => {
  assert.deepEqual(rule(measureVariants({ winner: true, launched: 0, ageDays: 1 })), ['acierto', 'dio_ganadora']);
  assert.equal(measureVariants({ winner: false, launched: 3, ageDays: 10 }), null);
  assert.deepEqual(rule(measureVariants({ winner: false, launched: 2, ageDays: GIVE_UP_DAYS })), ['error', 'sin_ganadora']);
  assert.deepEqual(rule(measureVariants({ winner: false, launched: 1, ageDays: GIVE_UP_DAYS })), ['neutral', 'no_se_probo']);
});

test('revisión de Orgánico: aprobado acierta, bloqueado es error, cambios y sin dictamen son neutrales', () => {
  assert.deepEqual(rule(measureReviewed({ status: 'done', dictamen: 'aprobado', ageDays: 1 })), ['acierto', 'revisor_aprobo']);
  assert.deepEqual(rule(measureReviewed({ status: 'done', dictamen: 'bloquear', ageDays: 1 })), ['error', 'revisor_bloqueo']);
  assert.deepEqual(rule(measureReviewed({ status: 'done', dictamen: 'cambios', ageDays: 1 })), ['neutral', 'revisor_pidio_cambios']);
  assert.deepEqual(rule(measureReviewed({ status: 'expired', dictamen: null, ageDays: 1 })), ['neutral', 'sin_dictamen']);
  assert.equal(measureReviewed({ status: 'open', dictamen: null, ageDays: 10 }), null);
  assert.deepEqual(rule(measureReviewed({ status: 'open', dictamen: null, ageDays: GIVE_UP_DAYS })), ['neutral', 'sin_dictamen']);
});

test('plan del Jefe: ventas 14 días después contra 14 días antes', () => {
  assert.equal(measurePlan({ status: 'done', before: 1, after: 5, ageDays: PLAN_DAYS - 1 }), null);
  assert.deepEqual(rule(measurePlan({ status: 'done', before: 1, after: 5, ageDays: PLAN_DAYS })), ['acierto', 'mas_ventas']);
  assert.deepEqual(rule(measurePlan({ status: 'done', before: 5, after: 1, ageDays: PLAN_DAYS })), ['error', 'menos_ventas']);
  assert.deepEqual(rule(measurePlan({ status: 'open', before: 2, after: 2, ageDays: PLAN_DAYS })), ['neutral', 'mismas_ventas']);
  assert.deepEqual(rule(measurePlan({ status: 'cancelled', before: 0, after: 9, ageDays: 1 })), ['neutral', 'no_se_hizo']);
  assert.deepEqual(measurePlan({ status: 'done', before: 1, after: 5, ageDays: PLAN_DAYS })!.evidence, { ventas_14d_antes: 1, ventas_14d_despues: 5 });
});

test('aviso al Vendedor: lo mide el dueño al aprobarlo o rechazarlo; hallazgo queda informativo', () => {
  assert.deepEqual(rule(measureNotice({ status: 'retirado', activated: true, ageDays: 1 })), ['acierto', 'aviso_aprobado']);
  assert.equal(measureNotice({ status: 'activo', activated: true, ageDays: 1 })!.by, 'dueno');
  assert.deepEqual(rule(measureNotice({ status: 'rechazado', activated: false, ageDays: 1 })), ['error', 'aviso_rechazado']);
  assert.deepEqual(rule(measureNotice({ status: 'retirado', activated: false, ageDays: 1 })), ['neutral', 'retirado_sin_aprobar']);
  assert.deepEqual(rule(measureNotice({ status: null, activated: false, ageDays: 1 })), ['neutral', 'sin_aviso']);
  assert.equal(measureNotice({ status: 'propuesto', activated: false, ageDays: 10 }), null);
  assert.deepEqual(rule(measureNotice({ status: 'propuesto', activated: false, ageDays: GIVE_UP_DAYS })), ['neutral', 'aviso_sin_decidir']);
  assert.equal(measureFinding({ ageDays: PROPOSAL_DAYS - 1 }), null);
  assert.deepEqual(rule(measureFinding({ ageDays: PROPOSAL_DAYS })), ['neutral', 'informativo']);
});
