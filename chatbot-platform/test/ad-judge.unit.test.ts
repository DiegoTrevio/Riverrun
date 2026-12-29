/**
 * Revisor de campañas (reglas puras): cada regla en su orden, con las cifras en la explicación, y los bordes entre una
 * regla y la siguiente. T = meta de costo por chat (100), S = meta de costo por venta (500).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, judge, type AdMetrics, type JudgeSettings } from '../src/ads/judge.js';

const S0: JudgeSettings = { ...DEFAULT_SETTINGS, target_cost_per_chat: 100, target_cost_per_sale: null, min_days: 3, min_impressions: 1000 };
const M0: AdMetrics = {
  connection_active: true, sync_age_hours: 0.5, has_campaign: true, rejected: false, spend: 500, impressions: 20000, clicks: 300,
  currency: 'MXN', days: 7, chats: 5, sales: 0, daily_budget: 150,
};
const j = (m: Partial<AdMetrics> = {}, s: Partial<JudgeSettings> = {}) => judge({ ...M0, ...m }, { ...S0, ...s });
const is = (r: ReturnType<typeof judge>, verdict: string, rule: string) => assert.deepEqual([r.verdict, r.rule], [verdict, rule], r.reason);

test('valores por omisión: encendido, sin pausa automática y sin metas (solo espera)', () => {
  assert.deepEqual(DEFAULT_SETTINGS, { enabled: true, auto_pause: false, target_cost_per_chat: null, target_cost_per_sale: null, min_days: 3, min_impressions: 1000 });
  is(judge(M0, DEFAULT_SETTINGS), 'esperar', 'sin_meta');
});

test('1 datos_viejos: conexión con problema, cifras de más de 3 horas, nunca traídas o campaña que aún no aparece', () => {
  is(j({ connection_active: false }), 'esperar', 'datos_viejos');
  is(j({ sync_age_hours: 3.2 }), 'esperar', 'datos_viejos');
  assert.match(j({ sync_age_hours: 5 }).reason, /hace 5 horas/);
  is(j({ sync_age_hours: null }), 'esperar', 'datos_viejos');
  is(j({ has_campaign: false }), 'esperar', 'datos_viejos');
  is(j({ sync_age_hours: 3 }), 'seguir', 'seguir'); // justo 3 horas todavía sirve
});

test('1 va antes que todo: datos viejos con 0 chats y mucho gasto no pausan', () => {
  is(j({ sync_age_hours: 10, chats: 0, spend: 5000 }), 'esperar', 'datos_viejos');
  is(j({ connection_active: false, rejected: true }), 'esperar', 'datos_viejos');
});

test('2 sin_meta: sin costo por chat no decide, aunque tenga meta por venta; dice lo que lleva', () => {
  const r = j({ chats: 0, spend: 5000 }, { target_cost_per_chat: null, target_cost_per_sale: 500 });
  is(r, 'esperar', 'sin_meta');
  assert.match(r.reason, /\$5,000 MXN/);
});

test('3 rechazado: Meta la rechazó → revisar (antes de pausar por gasto)', () => {
  is(j({ rejected: true, chats: 0, spend: 5000 }), 'revisar', 'rechazado');
});

test('4 sin_chats: 0 chats y gasto ≥ 3T pausa, aun en los días de aprendizaje', () => {
  const r = j({ chats: 0, spend: 300, days: 1 });
  is(r, 'pausar', 'sin_chats');
  assert.match(r.reason, /\$300 MXN gastados y ningún chat/);
  assert.match(r.reason, /\$100 MXN por chat/);
  is(j({ chats: 0, spend: 299.99, days: 1 }), 'esperar', 'aprendizaje');
});

test('5 aprendizaje: menos de min_days y gasto < 3T espera; con gasto ≥ 3T ya se juzga', () => {
  const r = j({ days: 2.5, spend: 250, chats: 1 });
  is(r, 'esperar', 'aprendizaje');
  assert.match(r.reason, /2 días publicada/);
  assert.match(r.reason, /se esperan 3 días/);
  // Con 3T gastados y chats caros durante el aprendizaje: decide chat_caro.
  is(j({ days: 1, spend: 300, chats: 1 }), 'pausar', 'chat_caro');
  // min_days configurable.
  is(j({ days: 4, spend: 250, chats: 1 }, { min_days: 5 }), 'esperar', 'aprendizaje');
});

test('6 pocos_datos: gasto < 2T o impresiones bajo el mínimo', () => {
  const low = j({ spend: 199, chats: 1 });
  is(low, 'esperar', 'pocos_datos');
  assert.match(low.reason, /\$199 MXN gastados/);
  assert.match(low.reason, /al menos \$200 MXN/);
  const imp = j({ impressions: 999, spend: 500, chats: 1 });
  is(imp, 'esperar', 'pocos_datos');
  assert.match(imp.reason, /999 impresiones/);
  is(j({ impressions: 0, spend: 500, chats: 1 }, { min_impressions: 0 }), 'pausar', 'chat_caro');
});

test('7 chat_caro: costo por chat > 1.5T pausa; justo 1.5T no', () => {
  const r = j({ spend: 500, chats: 3 }); // 166.67
  is(r, 'pausar', 'chat_caro');
  assert.match(r.reason, /\$166\.67 MXN/);
  assert.match(r.reason, /hasta \$150 MXN/);
  is(j({ spend: 450, chats: 3 }), 'vigilar', 'vigilar'); // 150 exacto: se vigila
});

test('con 0 chats entre 2T y 3T no se pausa por chat_caro: se vigila hasta llegar a 3T', () => {
  const r = j({ spend: 250, chats: 0 });
  is(r, 'vigilar', 'vigilar');
  assert.match(r.reason, /ningún chat/);
  assert.match(r.reason, /\$300 MXN sin chats, se pausa/);
});

test('8 sin_ventas y venta_cara: solo con meta por venta', () => {
  const sale = { target_cost_per_sale: 500 };
  const none = j({ spend: 1500, chats: 20, sales: 0 }, sale);
  is(none, 'pausar', 'sin_ventas');
  assert.match(none.reason, /ninguna venta/);
  is(j({ spend: 1499, chats: 20, sales: 0 }, sale), 'seguir', 'seguir');
  const dear = j({ spend: 1600, chats: 20, sales: 2 }, sale); // 800 por venta > 750
  is(dear, 'pausar', 'venta_cara');
  assert.match(dear.reason, /\$800 MXN/);
  // Sin meta por venta, las ventas no pausan.
  is(j({ spend: 1500, chats: 20, sales: 0 }), 'seguir', 'seguir');
});

test('chat_caro va antes que las ventas', () => {
  is(j({ spend: 2000, chats: 5, sales: 0 }, { target_cost_per_sale: 500 }), 'pausar', 'chat_caro');
});

test('9 vigilar: costo por chat sobre la meta pero dentro de la tolerancia; o venta sobre su meta', () => {
  const r = j({ spend: 600, chats: 5 }); // 120
  is(r, 'vigilar', 'vigilar');
  assert.match(r.reason, /\$120 MXN por chat/);
  const sale = j({ spend: 600, chats: 10, sales: 1 }, { target_cost_per_sale: 500 }); // 60 por chat, 600 por venta
  is(sale, 'vigilar', 'vigilar');
  assert.match(sale.reason, /\$600 MXN/);
});

test('10 escalar: ≤ 0.7T con al menos 10 chats sugiere +20 % (nunca lo aplica)', () => {
  const r = j({ spend: 700, chats: 10, daily_budget: 150 }); // 70 por chat
  is(r, 'escalar', 'escalar');
  assert.equal(r.suggested_budget, 180);
  assert.match(r.reason, /de \$150 MXN a \$180 MXN/);
  assert.match(r.reason, /nunca sube el presupuesto solo/);
  is(j({ spend: 630, chats: 9 }), 'seguir', 'seguir'); // 9 chats: todavía no
  is(j({ spend: 710, chats: 10 }), 'seguir', 'seguir'); // 71 por chat
  // Con meta por venta, solo escala si las ventas también están en meta.
  is(j({ spend: 700, chats: 10, sales: 0 }, { target_cost_per_sale: 500 }), 'seguir', 'seguir');
  is(j({ spend: 700, chats: 10, sales: 2 }, { target_cost_per_sale: 500 }), 'escalar', 'escalar');
});

test('10 escalar sin conocer el presupuesto diario: sugiere subirlo, sin inventar de cuánto a cuánto', () => {
  const r = j({ spend: 700, chats: 10, daily_budget: null });
  is(r, 'escalar', 'escalar');
  assert.equal(r.suggested_budget, undefined);
  assert.match(r.reason, /Sugerencia: subir el presupuesto 20 %\./);
  assert.doesNotMatch(r.reason, /\(de \$/);
});

test('11 seguir: dentro de la meta, con las cifras', () => {
  const r = j({ spend: 450, chats: 5 }); // 90
  is(r, 'seguir', 'seguir');
  assert.match(r.reason, /\$90 MXN por chat/);
  assert.match(r.reason, /meta es \$100 MXN/);
  is(j({ spend: 500, chats: 5 }), 'seguir', 'seguir'); // justo la meta
});

test('las explicaciones no pasan de 600 caracteres y nunca hay un veredicto fuera de la lista', () => {
  for (const chats of [0, 1, 3, 10, 50]) for (const spend of [0, 150, 299, 300, 600, 5000]) for (const sales of [0, 1, 5]) {
    const r = j({ chats, spend, sales }, { target_cost_per_sale: 400 });
    assert.ok(r.reason.length <= 600 && r.reason.length > 20, r.reason);
    assert.ok(['esperar', 'seguir', 'vigilar', 'pausar', 'escalar', 'revisar'].includes(r.verdict));
  }
});
