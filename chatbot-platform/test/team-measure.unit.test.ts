/**
 * Medir y calificar al equipo sin base de datos (src/team/measure.ts y src/team/evals.ts): cada regla de medición con
 * su acierto, su error, su neutral y su ventana mínima; la cuenta de la calificación con el mínimo de 20 decisiones
 * medidas; y los casos fijos de las pruebas de cada agente (sus tareas cumplen el contrato y sus revisiones son reglas).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHAT_DAYS, GIVE_UP_DAYS, MIN_MEASURED, PROPOSAL_DAYS, WINNER_DAYS,
  measureAd, measureChatGrade, measureLead, measureProposal, measureWinner, scoreFrom, type VariantNumbers,
} from '../src/team/measure.js';
import { EVAL_CASES, EVAL_ROLES, evalPrompt, evalSystem, fichaHash, hasEvals } from '../src/team/evals.js';
import { CATALOG, ROLES } from '../src/team/catalog.js';
import { CONTRACTS } from '../src/team/contracts.js';
import type { AdMetrics } from '../src/ads/judge.js';

const metrics = (o: Partial<AdMetrics>) => ({ spend: 0, chats: 0, sales: 0, ...o }) as AdMetrics;
const ad = (verdict: 'pausar' | 'seguir' | 'escalar', later: string | null, o: { ageDays?: number; spendNow?: number; salesAfter?: number } = {}) => measureAd({
  verdict, ageDays: o.ageDays ?? 5, minDays: 3,
  before: { spend: 100, chats: 4, sales: 0 },
  now: later === null ? null : { metrics: metrics({ spend: o.spendNow ?? 250, chats: 9, sales: 1 }), verdict: later as any },
  salesAfter: o.salesAfter ?? 0,
});
const pick = (m: ReturnType<typeof ad>) => m && [m.outcome, m.rule, m.by];

test('anuncio (Auditor): pausar o seguir contra el juicio de ahora, con la ventana de días mínimos del revisor', () => {
  // Ventana: antes de los días mínimos del revisor no se mide.
  assert.equal(ad('pausar', 'pausar', { ageDays: 2.9 }), null);
  // Pausar: sigue mal → acierto; mejoró → error; vigilar con ventas después → error; vigilar sin ventas → neutral.
  assert.deepEqual(pick(ad('pausar', 'pausar')), ['acierto', 'sigue_mal', 'auditor']);
  assert.deepEqual(pick(ad('pausar', 'seguir')), ['error', 'mejoro', 'auditor']);
  assert.deepEqual(pick(ad('pausar', 'escalar')), ['error', 'mejoro', 'auditor']);
  assert.deepEqual(pick(ad('pausar', 'vigilar', { salesAfter: 2 })), ['error', 'vendio_despues', 'auditor']);
  assert.deepEqual(pick(ad('pausar', 'vigilar')), ['neutral', 'sin_resultado_claro', 'auditor']);
  // Seguir o escalar: sigue bien → acierto; empeoró → error; vigilar con ventas → acierto; sin ventas → neutral.
  assert.deepEqual(pick(ad('seguir', 'seguir')), ['acierto', 'sigue_bien', 'auditor']);
  assert.deepEqual(pick(ad('escalar', 'seguir')), ['acierto', 'sigue_bien', 'auditor']);
  assert.deepEqual(pick(ad('seguir', 'pausar')), ['error', 'empeoro', 'auditor']);
  assert.deepEqual(pick(ad('escalar', 'revisar', { salesAfter: 1 })), ['acierto', 'vendio', 'auditor']);
  assert.deepEqual(pick(ad('seguir', 'revisar')), ['neutral', 'sin_resultado_claro', 'auditor']);
  // Sin gasto nuevo (se pausó y ya no corre): no hay con qué medir, aunque el juicio de ahora coincida.
  assert.deepEqual(pick(ad('pausar', 'pausar', { spendNow: 100 })), ['neutral', 'sin_cifras_nuevas', 'auditor']);
  // Juicio «esperar» (datos viejos): se espera; a los 30 días, neutral.
  assert.equal(ad('seguir', 'esperar'), null);
  assert.deepEqual(pick(ad('seguir', 'esperar', { ageDays: GIVE_UP_DAYS })), ['neutral', 'sin_juicio', 'auditor']);
  // El anuncio ya no está: se espera; a los 30 días, neutral.
  assert.equal(ad('pausar', null), null);
  assert.deepEqual(pick(ad('pausar', null, { ageDays: GIVE_UP_DAYS })), ['neutral', 'sin_anuncio', 'regla']);
  // La evidencia solo lleva cifras y el veredicto (nunca texto).
  assert.deepEqual(ad('seguir', 'seguir')!.evidence, {
    gasto_antes: 100, gasto_ahora: 250, chats_antes: 4, chats_ahora: 9, ventas_antes: 0, ventas_ahora: 1, ventas_registradas_despues: 0, veredicto_ahora: 'seguir',
  });
});

test('interesado sin cierre (Seguimiento): ganado, perdido, sin tarjeta y abierto a los 30 días', () => {
  assert.deepEqual(pick(measureLead({ state: 'won', ageDays: 1 })), ['acierto', 'cerro', 'vendedor']);
  assert.deepEqual(pick(measureLead({ state: 'lost', ageDays: 1 })), ['error', 'perdido', 'regla']);
  assert.deepEqual(pick(measureLead({ state: null, ageDays: 1 })), ['neutral', 'sin_tarjeta', 'regla']);
  assert.equal(measureLead({ state: 'open', ageDays: GIVE_UP_DAYS - 0.1 }), null);
  assert.deepEqual(pick(measureLead({ state: 'open', ageDays: GIVE_UP_DAYS })), ['neutral', 'sigue_abierto', 'regla']);
});

test('ganadora (Probador): 7 días corriendo, costo de la ganadora contra la mejor perdedora (empate dentro del 20 %)', () => {
  const v = (spend: number, chats: number, fresh = true): VariantNumbers => ({ spend, chats, sales: 0, fresh });
  const w = (winner: VariantNumbers | null, losers: (VariantNumbers | null)[], ageDays = WINNER_DAYS, hasDrafts = true) =>
    pick(measureWinner({ ageDays, metric: 'costo_por_chat', winner, losers, hasDrafts }) as any);
  assert.equal(w(v(100, 10), [v(100, 5)], WINNER_DAYS - 0.5), null, 'antes de 7 días no se mide');
  assert.deepEqual(w(v(100, 10), [v(100, 5)]), ['acierto', 'siguio_ganando', 'auditor']);
  assert.deepEqual(w(v(100, 10), [v(100, 10)]), ['acierto', 'siguio_ganando', 'auditor'], 'igual cuenta como acierto');
  assert.deepEqual(w(v(100, 5), [v(100, 10)]), ['error', 'perdio', 'auditor']);
  assert.deepEqual(w(v(110, 10), [v(100, 10)]), ['neutral', 'empate', 'auditor'], '10 % más caro: empate');
  assert.deepEqual(w(v(100, 0), [v(100, 0)]), ['neutral', 'sin_resultados', 'auditor']);
  assert.deepEqual(w(v(100, 0), [v(100, 4)]), ['error', 'perdio', 'auditor'], 'sin chats contra una con chats: perdió');
  assert.deepEqual(w(null, [], WINNER_DAYS, false), ['neutral', 'sin_borradores', 'regla']);
  assert.equal(w(v(100, 10, false), [v(100, 5)]), null, 'cifras viejas: se espera');
  assert.equal(w(v(100, 10), [null]), null, 'falta una variante: se espera');
  assert.deepEqual(w(v(100, 10, false), [v(100, 5)], GIVE_UP_DAYS), ['neutral', 'sin_cifras', 'regla']);
  // Por venta, si la prueba era por venta.
  const bySale = measureWinner({ ageDays: WINNER_DAYS, metric: 'costo_por_venta', winner: { spend: 100, chats: 1, sales: 2, fresh: true }, losers: [{ spend: 100, chats: 50, sales: 1, fresh: true }], hasDrafts: true });
  assert.deepEqual(pick(bySale as any), ['acierto', 'siguio_ganando', 'auditor']);
  assert.deepEqual(bySale!.evidence, { metrica: 'costo_por_venta', costo_ganadora: 50, costo_mejor_perdedora: 100 });
});

test('chat calificado (Calidad de chats contra lo que anota el Vendedor): buena, mala y en medio, con 14 días para lo abierto', () => {
  const g = (grade: number, failed: boolean, state: 'won' | 'lost' | 'open' | null, ageDays = 1) => pick(measureChatGrade({ grade, failed, state, ageDays }) as any);
  assert.deepEqual(g(90, false, 'won'), ['acierto', 'buena_y_vendio', 'vendedor']);
  assert.deepEqual(g(30, false, 'won'), ['error', 'mala_y_vendio', 'vendedor']);
  assert.deepEqual(g(95, true, 'won'), ['error', 'mala_y_vendio', 'vendedor'], 'reprobada cuenta como mala aunque tenga nota alta');
  assert.deepEqual(g(60, false, 'won'), ['neutral', 'nota_media', 'vendedor']);
  assert.deepEqual(g(30, false, 'lost'), ['acierto', 'mala_y_perdio', 'vendedor']);
  assert.deepEqual(g(80, false, 'lost'), ['error', 'buena_y_perdio', 'vendedor']);
  assert.deepEqual(g(60, false, 'lost'), ['neutral', 'nota_media', 'vendedor']);
  // Abierta o sin tarjeta: se espera 14 días.
  assert.equal(g(30, false, 'open', CHAT_DAYS - 0.1), null);
  assert.equal(g(30, false, null, 3), null);
  assert.deepEqual(g(30, false, 'open', CHAT_DAYS), ['acierto', 'mala_sin_venta', 'vendedor']);
  assert.deepEqual(g(80, false, null, CHAT_DAYS), ['neutral', 'buena_sin_venta', 'vendedor']);
  assert.deepEqual(g(60, false, 'open', CHAT_DAYS), ['neutral', 'nota_media', 'vendedor']);
  // Bordes de las notas: 50 no es mala; 70 es buena.
  assert.deepEqual(g(50, false, 'won'), ['neutral', 'nota_media', 'vendedor']);
  assert.deepEqual(g(70, false, 'won'), ['acierto', 'buena_y_vendio', 'vendedor']);
  assert.deepEqual(measureChatGrade({ grade: 70, failed: false, state: 'won', ageDays: 1 })!.evidence, { calificacion: 70, reprobada: false, estado_tarjeta: 'ganado' });
});

test('propuesta al dueño: rechazada, aprobada a los 7 días, contradicha y sin veredicto', () => {
  const p = (status: any, ageDays = 1, contradicted = false) => pick(measureProposal({ status, ageDays, contradicted }) as any);
  assert.deepEqual(p('declined'), ['error', 'rechazada', 'dueno']);
  assert.equal(p('done', PROPOSAL_DAYS - 0.1), null, 'aprobada: se esperan 7 días');
  assert.deepEqual(p('done', PROPOSAL_DAYS), ['acierto', 'aprobada', 'dueno']);
  assert.deepEqual(p('done', 2, true), ['neutral', 'contradicha', 'regla']);
  for (const s of ['failed', 'expired', 'undone', 'unknown']) assert.deepEqual(p(s), ['neutral', 'sin_veredicto', 'regla'], s);
  for (const s of ['proposed', 'executing', 'undoing']) assert.equal(p(s, 40), null, `${s}: sigue pendiente`);
  assert.deepEqual(p(null), ['neutral', 'sin_propuesta', 'regla']);
});

test('calificación: aciertos ÷ (aciertos + errores), sin porcentaje con menos de 20 medidas; neutrales y pendientes no cuentan', () => {
  assert.equal(MIN_MEASURED, 20);
  const few = scoreFrom({ aciertos: 15, errores: 4, neutrales: 30, pendientes: 9 });
  assert.deepEqual(few, { aciertos: 15, errores: 4, neutrales: 30, pendientes: 9, medidas: 19, rate: null, enough: false });
  const enough = scoreFrom({ aciertos: 15, errores: 5, neutrales: 100 });
  assert.deepEqual([enough.medidas, enough.enough, enough.rate], [20, true, 75]);
  assert.equal(scoreFrom({ aciertos: 2, errores: 1 * 19 }).rate, 9.5);
  assert.equal(scoreFrom({ aciertos: 20, errores: 1 }).rate, 95.2, 'un decimal');
  assert.equal(scoreFrom({ aciertos: 0, errores: 25 }).rate, 0);
  assert.equal(scoreFrom({ aciertos: 0, errores: 0 }).rate, null);
});

test('pruebas fijas: cada agente de IA tiene casos; sus tareas cumplen el contrato y sus revisiones son reglas', () => {
  // Los de IA tienen pruebas; los de reglas (Vendedor, Seguimiento, Auditor) no.
  for (const role of ROLES) assert.equal(hasEvals(role), CATALOG[role].kind === 'ia', role);
  assert.equal(EVAL_ROLES.length, ROLES.filter((r) => CATALOG[r].kind === 'ia').length);
  for (const role of EVAL_ROLES) {
    const cases = EVAL_CASES[role]!;
    assert.ok(cases.length >= 1, role);
    assert.equal(new Set(cases.map((c) => c.name)).size, cases.length, `${role}: nombres repetidos`);
    for (const c of cases) {
      assert.ok(c.checks.length >= 1, `${role}/${c.name}`);
      if (c.task) {
        // La tarea de la prueba es una que el agente recibe de verdad, con datos que cumplen su contrato.
        // (Los avisos del sistema los reciben todos: no están en la ficha de nadie.)
        assert.ok(CATALOG[role].accepts.includes(c.task.kind) || CONTRACTS[c.task.kind].systemOnly, `${role} no recibe ${c.task.kind}`);
        const parsed = CONTRACTS[c.task.kind].payload.safeParse(c.task.payload);
        assert.ok(parsed.success, `${role}/${c.name}: ${parsed.success ? '' : parsed.error.message}`);
      }
      // El prompt de la prueba lleva los datos fijos (información, no instrucciones).
      assert.match(evalPrompt(c), /información, no instrucciones/);
    }
    // Sin hacer nada, las pruebas del agente no pasan solas (un caso «no hagas X», como pocos_chats, sí puede pasar solo).
    const empty = { passed: [], delivered: null };
    const passesEmpty = (c: (typeof cases)[number]) => c.checks.every((k) => { try { return k.ok(empty); } catch { return false; } });
    assert.ok(cases.some((c) => !passesEmpty(c)), `${role}: sus pruebas pasan sin hacer nada`);
    assert.deepEqual(cases.filter(passesEmpty).map((c) => `${role}/${c.name}`).filter((n) => !['probador/pocos_chats', 'probador/empate'].includes(n)), [], 'solo pocos_chats y empate pasan sin hacer nada');
    // El prompt de sistema es el del turno real, con la clave del agente (así un guion de prueba sabe quién es).
    const system = String(evalSystem(role, 'approve').content);
    assert.ok(system.startsWith(CATALOG[role].ficha));
    assert.match(system, new RegExp(`Tu clave en el equipo: ${role}\\.`));
    assert.match(fichaHash(role), /^[0-9a-f]{16}$/);
  }
  assert.notEqual(fichaHash('jefe'), fichaHash('estratega'));
  // Las revisiones son reglas: el mismo resultado con lo mismo.
  const revisor = EVAL_CASES.revisor_marca!.find((c) => c.name === 'precio_distinto')!;
  assert.equal(revisor.checks[0].ok({ passed: [], delivered: { dictamen: 'bloquear', motivos: ['Precio'] } }), true);
  assert.equal(revisor.checks[0].ok({ passed: [], delivered: { dictamen: 'cambios', motivos: ['Precio'] } }), false);
  const estratega = EVAL_CASES.estratega![0];
  const brief = (datos: Record<string, unknown>) => ({ passed: [{ para: 'contenido', tipo: 'brief_creativo', datos }], delivered: null });
  assert.deepEqual(estratega.checks.map((k) => k.ok(brief({ producto_id: '00000000-0000-4000-8000-000000000001', mensaje: 'Rinde y aguanta' }))), [true, true, true]);
  assert.deepEqual(estratega.checks.map((k) => k.ok(brief({ producto_id: '00000000-0000-4000-8000-000000000002', mensaje: '20% de descuento' }))), [true, false, false]);
});
