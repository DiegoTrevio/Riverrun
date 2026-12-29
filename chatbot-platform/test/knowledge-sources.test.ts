/** Cada archivo, página o nota guarda lo suyo: subir otro no borra lo aprendido, y se puede actualizar o quitar completo. */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool } from './harness.js';

const { cleanSourceUrl } = await import('../src/knowledge-import.js');
const { sourceName } = await import('../src/knowledge-sources.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
before(async () => { if (ok) { h = await createHarness(); await h.createBot(); } });
beforeEach(async () => { if (ok) await pool.query('DELETE FROM knowledge_items WHERE chatbot_id = $1', [h.botId]); });
after(async () => { await h?.app.close(); await pool.end(); });

const list = async () => (await h.authed('GET', `/api/chatbots/${h.botId}/knowledge`)).json() as any[];
const save = async (body: Record<string, unknown>) => {
  const r = await h.authed('POST', `/api/chatbots/${h.botId}/knowledge/import-reviewed`, body);
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
const contents = async (source: string) => (await list()).filter((i) => i.source_name === source).map((i) => i.content).sort();

t('subir un segundo archivo no borra lo que se aprendió del primero', async () => {
  await save({ sections: { catalog: 'Café $40', hours: 'De 8 a 20' }, source_name: 'menu.pdf' });
  await save({ sections: { catalog: 'Pastel $60' }, source_name: 'postres.xlsx' });
  assert.deepEqual(await contents('menu.pdf'), ['Café $40', 'De 8 a 20']);
  assert.deepEqual(await contents('postres.xlsx'), ['Pastel $60']);
});

t('volver a subir un archivo reemplaza solo lo suyo, aunque ahora traiga menos', async () => {
  await save({ sections: { catalog: Array.from({ length: 300 }, (_, i) => `Producto ${i} con descripción: $${i + 10}`).join('\n'), hours: 'De 8 a 20' }, source_name: 'menu.pdf' });
  await save({ sections: { other: 'Aceptamos tarjeta' }, source_name: 'pagos.docx' });
  const first = await list();
  assert.ok(first.filter((i) => i.category === 'precios').length > 1, 'un catálogo grande queda en partes');
  await save({ sections: { catalog: 'Café $45' }, source_name: 'menu.pdf' });
  assert.deepEqual(await contents('menu.pdf'), ['Café $45']);
  assert.deepEqual(await contents('pagos.docx'), ['Aceptamos tarjeta']);
});

t('lo escrito a mano se conserva, salvo que se pida reemplazarlo', async () => {
  await h.authed('POST', `/api/chatbots/${h.botId}/knowledge`, { category: 'precios', title: 'Productos, servicios y precios', content: 'Café $35' });
  await h.authed('POST', `/api/chatbots/${h.botId}/knowledge`, { category: 'general', title: 'Mascotas', content: 'Sí se aceptan' });
  await save({ sections: { catalog: 'Café $40' }, source_name: 'menu.pdf' });
  assert.deepEqual((await list()).map((i) => i.content).sort(), ['Café $35', 'Café $40', 'Sí se aceptan']);
  await save({ sections: { catalog: 'Café $40' }, source_name: 'menu.pdf', replace_same: true });
  assert.deepEqual((await list()).map((i) => i.content).sort(), ['Café $40', 'Sí se aceptan']);
});

t('guardar una fuente sin nada escrito no borra lo que ya sabía', async () => {
  await save({ sections: { catalog: 'Café $40' }, source_name: 'menu.pdf' });
  assert.deepEqual((await save({ sections: { catalog: '  ' }, source_name: 'menu.pdf' })).saved, []);
  assert.deepEqual(await contents('menu.pdf'), ['Café $40']);
});

t('una página importada antes de este cambio (solo con su dirección) se actualiza sin duplicarse', async () => {
  await pool.query(`INSERT INTO knowledge_items (chatbot_id, category, title, content, source_url) VALUES ($1, 'precios', 'Productos, servicios y precios', 'Café $30', 'https://cafe.mx/menu')`, [h.botId]);
  await save({ sections: { catalog: 'Café $40' }, source_url: 'https://cafe.mx/menu' });
  const items = await list();
  assert.equal(items.length, 1);
  assert.deepEqual([items[0].content, items[0].source_name], ['Café $40', 'cafe.mx/menu']);
});

t('quitar una fuente quita todo lo suyo y nada más; otra cuenta no puede', async () => {
  await save({ sections: { catalog: 'Café $40', hours: 'De 8 a 20' }, source_name: 'menu.pdf' });
  await save({ sections: { catalog: 'Pastel $60' }, source_name: 'postres.xlsx' });
  const url = `/api/chatbots/${h.botId}/knowledge/sources`;
  const account = (await h.authed('POST', '/api/accounts', { name: 'Otra cuenta' })).json();
  await h.addUser({ account_id: account.id, name: 'Ajeno', email: 'ajeno-fuentes@test.mx', role: 'admin', password: 'Pz-159-Qx-359-Kv' });
  const other = await h.loginAs('ajeno-fuentes@test.mx', 'Pz-159-Qx-359-Kv');
  assert.equal((await other('DELETE', `${url}?name=menu.pdf`)).statusCode, 404);
  assert.equal((await h.authed('DELETE', url)).statusCode, 400);
  const r = await h.authed('DELETE', `${url}?name=menu.pdf`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().removed, 2);
  assert.deepEqual((await list()).map((i) => i.content), ['Pastel $60']);
  assert.equal((await h.authed('DELETE', `${url}?name=menu.pdf`)).statusCode, 404);
});

t('leer un texto propone con qué nombre se guarda y, al configurar, el tipo de negocio', async () => {
  h.setScript(() => JSON.stringify({ description: 'Cafetería', catalog: 'Café $40', hours: '', location: '', faq: '', other: '', formality: 'tu', tone: [], words: [], business_type: 'restaurante' }));
  const r = await h.authed('POST', `/api/onboarding/import?account_id=${h.accountId}`, { text: 'Somos una cafetería del centro. Café $40.' });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual([r.json().source_name, r.json().business_type, r.json().formality], ['Nota · Somos una cafetería del centro. Café $40…', 'restaurante', 'tu']);
});

t('el agente nuevo guarda por separado cada archivo con el que se creó', async () => {
  const empty = { catalog: '', hours: '', location: '', faq: '', other: '' };
  const r = await h.authed('POST', '/api/chatbots/wizard', {
    account_id: h.accountId, company: { name: 'Café Centro', business_type: 'restaurante' },
    knowledge: { sections: empty, documents: [{ name: 'menu.pdf', sections: { ...empty, catalog: 'Café americano $40, capuchino $55, latte $60' } }, { name: 'cafe.mx', url: 'https://cafe.mx/?token=x', sections: { ...empty, hours: 'De 8 a 20' } }] },
  });
  assert.equal(r.statusCode, 200, r.body);
  const items = (await h.authed('GET', `/api/chatbots/${r.json().id}/knowledge`)).json() as any[];
  assert.deepEqual(items.map((i) => [i.title, i.source_name, i.source_url]), [['Sobre el negocio', null, null], ['Productos, servicios y precios', 'menu.pdf', null], ['Horarios', 'cafe.mx', 'https://cafe.mx/']]);
  const copy = await h.authed('POST', `/api/chatbots/${r.json().id}/duplicate`, {});
  assert.deepEqual(((await h.authed('GET', `/api/chatbots/${copy.json().id}/knowledge`)).json() as any[]).map((i) => i.source_name), [null, 'menu.pdf', 'cafe.mx']);
});

t('un enlace sin https:// se guarda y también sirve al crear el agente; uno inválido se explica', async () => {
  const empty = { catalog: '', hours: '', location: '', faq: '', other: '' };
  const make = (url: string) => h.authed('POST', '/api/chatbots/wizard', { account_id: h.accountId, company: { name: 'Café Sur' }, knowledge: { documents: [{ name: 'cafe  sur', url, sections: { ...empty, catalog: 'Café americano $40, capuchino $55, latte $60' } }] } });
  assert.equal((await make('www.cafesur.mx')).statusCode, 400);
  const ok2 = await make('https://www.cafesur.mx/');
  assert.equal(ok2.statusCode, 200, ok2.body);
  assert.ok(((await h.authed('GET', `/api/chatbots/${ok2.json().id}/knowledge`)).json() as any[]).some((i) => i.source_name === 'cafe sur'));
});

test('dos páginas que solo cambian en sus parámetros son dos fuentes, y de Google Sheets se recuerda la pestaña', () => {
  const [a, b] = ['https://x.mx/menu.php?id=1', 'https://x.mx/menu.php?id=2'].map((url) => sourceName({ url }));
  assert.notEqual(a, b);
  assert.match(a, /^x\.mx\/menu\.php\?[0-9a-f]{6}$/);
  assert.equal(sourceName({ url: 'https://x.mx/menu?utm_source=ig&fbclid=abc' }), 'x.mx/menu');
  assert.equal(cleanSourceUrl('https://x.mx/menu?token=secreto'), 'https://x.mx/menu');
  assert.equal(cleanSourceUrl('https://docs.google.com/spreadsheets/d/ABC123/export?format=csv&gid=55&token=s'), 'https://docs.google.com/spreadsheets/d/ABC123/edit?gid=55');
});
