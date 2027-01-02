/** Campañas: qué falta y cuál es el siguiente paso, y los atajos con que empiezan una campaña de redes y un anuncio. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adButton, adDefaults, adSteps, countryChoice, daysUntil, defaultNetworks, destinationOf, lengthOf, lengthPlan, LENGTHS, monthlySpend, postSteps, progress, webLink } from '../public/js/campaign-steps.js';

const setup = (o: Record<string, unknown> = {}) => ({
  zernio: true, agent: { id: 'b1', active: true, knowledge: 3 }, networks: { ready: 2, broken: 0 }, meta_ads: { ready: 1, connected: 1, broken: 0 },
  whatsapp_answers: true, launch: { enabled: true, max_daily_budget: 1000 }, ...o,
});
const ME = { superadmin: false };

test('con todo listo no hay pasos pendientes en ningún camino', () => {
  for (const steps of [postSteps(setup(), ME), adSteps(setup(), ME)]) assert.deepEqual(progress(steps), { ready: true, next: null, pending: [] });
});

test('una cuenta nueva: primero lo que impide empezar, y cada paso dice a dónde ir', () => {
  const empty = setup({ agent: { id: null, active: false, knowledge: 0 }, networks: { ready: 0, broken: 0 }, meta_ads: { ready: 0, connected: 0, broken: 0 }, whatsapp_answers: false, launch: { enabled: false, max_daily_budget: 1000 } });
  const posts = progress(postSteps(empty, ME));
  assert.equal(posts.ready, false);
  assert.equal(posts.next!.key, 'networks');
  assert.equal(posts.next!.href, '#/conexiones');
  const ads = progress(adSteps(empty, ME));
  assert.equal(ads.ready, false);
  assert.equal(ads.next!.key, 'meta');
  assert.equal(ads.next!.connect, true, 'Meta se conecta desde ahí mismo');
});

test('lo recomendado no impide empezar: sin información, sin quién conteste o con publicar apagado se puede armar', () => {
  assert.equal(progress(postSteps(setup({ agent: { id: 'b1', active: true, knowledge: 0 } }), ME)).ready, true);
  const ads = progress(adSteps(setup({ whatsapp_answers: false, launch: { enabled: false, max_daily_budget: 1000 } }), ME));
  assert.equal(ads.ready, true);
  assert.deepEqual(ads.pending.map((x: any) => x.key), ['whatsapp', 'launch']);
});

test('un agente en pausa sí impide la campaña de redes (la IA no escribe) y lleva a encenderlo', () => {
  const p = progress(postSteps(setup({ agent: { id: 'b1', active: false, knowledge: 3 } }), ME));
  assert.equal(p.ready, false);
  assert.equal(p.next!.href, '#/bot/b1/instrucciones');
});

test('Meta recién conectado sin cuentas todavía: se espera, no se pide conectarlo otra vez', () => {
  const next = progress(adSteps(setup({ meta_ads: { ready: 0, connected: 1, broken: 0 } }), ME)).next!;
  assert.equal(next.key, 'meta');
  assert.equal(next.connect, false);
  assert.match(next.hint, /ya está conectado/);
});

test('lo que solo resuelve la plataforma: la cuenta maestra tiene el botón; los demás saben a quién pedirlo', () => {
  const off = setup({ zernio: false, launch: { enabled: false, max_daily_budget: 1000 } });
  const step = (steps: any[], key: string) => steps.find((x) => x.key === key);
  assert.equal(step(postSteps(off, { superadmin: true }), 'zernio').href, '#/conexiones');
  assert.equal(step(postSteps(off, ME), 'zernio').action, '');
  assert.match(step(postSteps(off, ME), 'zernio').hint, /administrador/);
  assert.equal(step(adSteps(off, ME), 'launch').action, '');
});

test('la duración pone fechas y cantidad que caben (una por día), y se reconoce hasta que se cambia a mano', () => {
  for (const l of LENGTHS) {
    const c = lengthPlan(l.key, '2027-01-30');
    assert.ok(c.posts >= 2 && c.posts <= Math.min(12, l.days));
    assert.equal(lengthOf(c), l.key);
  }
  assert.deepEqual(lengthPlan('semana', '2027-01-30'), { starts_on: '2027-01-30', ends_on: '2027-02-05', posts: 3 });
  assert.equal(lengthOf({ ...lengthPlan('semana', '2027-01-30'), posts: 4 }), '');
  assert.equal(lengthOf({ ...lengthPlan('semana', '2027-01-30'), starts_on: '' }), '', 'una fecha a medio escribir no falla');
});

test('las redes vienen elegidas, menos las que solo aceptan video; con una sola, esa', () => {
  const rules = { youtube: { mediaRequired: 'video' }, instagram: { mediaRequired: 'any' } };
  assert.deepEqual(defaultNetworks([{ id: 'i', platform: 'instagram' }, { id: 'y', platform: 'youtube' }], rules), ['i']);
  assert.deepEqual(defaultNetworks([{ id: 'y', platform: 'youtube' }], rules), ['y']);
  // La misma página por Zernio y directo no se elige dos veces.
  assert.deepEqual(defaultNetworks([{ id: 'z', platform: 'facebook', via: 'zernio' }, { id: 'd', platform: 'facebook', via: 'meta' }, { id: 'l', platform: 'linkedin', via: 'zernio' }], rules), ['d', 'l']);
});

test('un anuncio empieza con un presupuesto chico en su moneda, bajo el tope, y el país de esa moneda', () => {
  assert.deepEqual(adDefaults('MXN', 1000), { countries: 'MX', daily_budget: 100 });
  assert.deepEqual(adDefaults('USD', 1000), { countries: 'US', daily_budget: 5 });
  assert.deepEqual(adDefaults('COP', 1000), { countries: 'CO', daily_budget: 0 }, 'en otra moneda no se adivina el presupuesto');
  assert.equal(adDefaults('EUR', 1000).countries, '', 'el euro no dice el país: se elige');
  assert.equal(adDefaults('MXN', 60).daily_budget, 60);
  assert.equal(monthlySpend(100), 3000);
  assert.deepEqual(['MX', 'us, mx', 'CO', ''].map(countryChoice), ['MX', 'MX,US', 'otros', 'otros']);
});

test('anuncio a una página web: el enlace se completa con https y se rechaza lo que Meta no acepta', () => {
  assert.equal(webLink('tunegocio.com/promo'), 'https://tunegocio.com/promo');
  assert.equal(webLink(' https://tunegocio.com '), 'https://tunegocio.com/');
  for (const bad of ['', 'http://tunegocio.com', 'javascript:alert(1)', 'https://yo:clave@tunegocio.com', 'hola']) assert.equal(webLink(bad), '', bad);
});

test('botón, destino y días de un anuncio', () => {
  assert.equal(adButton({ destination: 'web', cta: 'BOOK_NOW' }), 'Reservar');
  assert.equal(adButton({ destination: 'messenger' }), 'Enviar mensaje');
  assert.equal(destinationOf({}).short, 'WhatsApp');
  assert.deepEqual([daysUntil('2027-01-10', '2027-01-04'), daysUntil('2027-01-04', '2027-01-04'), daysUntil('2027-01-01', '2027-01-04'), daysUntil('', '2027-01-04')], [7, 1, 0, 0]);
});
