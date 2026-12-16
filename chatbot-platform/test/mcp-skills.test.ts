/**
 * Habilidades de los bots (G4, docs/grok-bot.md): se sirven como prompts de MCP y solo nombran herramientas y áreas que
 * existen, para que un bot de Grok Bot nunca busque algo que Riverrun no tiene.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHarness, dbAvailable } from './harness.js';

const { MCP_SKILLS, skillPrompt } = await import('../src/mcp/skills.js');
const { MCP_AREAS } = await import('../src/mcp/keys.js');
const { PENDING_TOOL } = await import('../src/mcp/tools.js');
const { COPILOT_TOOLS } = await import('../src/copilot/tools/index.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
let key = '';

const rpc = (method: string, params?: Record<string, unknown>) => h.app.inject({
  method: 'POST', url: '/mcp', payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${key}` },
});

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@skills.mx', name: 'Dueña', password: 'Pz-119-Qx-319-Kv', role: 'admin' });
  const owner = await h.loginAs('duena@skills.mx', 'Pz-119-Qx-319-Kv');
  const r = await owner('POST', '/api/mcp-keys', { name: 'Inventario', areas: ['inventario'], days: 7 });
  assert.equal(r.statusCode, 200, r.body);
  key = (r.json() as { key: string }).key;
});

after(async () => {
  if (ok) await h.app.close();
});

test('cada habilidad nombra solo herramientas y áreas que existen', () => {
  const names = new Set([...COPILOT_TOOLS.map((x) => x.name), PENDING_TOOL]);
  for (const s of MCP_SKILLS) {
    for (const tool of s.tools) {
      assert.ok(names.has(tool), `${s.name}: la herramienta ${tool} no existe`);
      assert.ok(s.text.includes(tool), `${s.name}: declara ${tool} pero no la menciona`);
    }
    for (const a of s.areas) assert.ok((MCP_AREAS as readonly string[]).includes(a), `${s.name}: el área ${a} no existe`);
    // Cualquier palabra_con_guion_bajo del texto parece una herramienta: debe existir.
    for (const word of s.text.match(/\b[a-z]+_[a-z_]+\b/g) ?? []) assert.ok(names.has(word), `${s.name}: menciona ${word}, que no es una herramienta`);
    assert.match(s.text, /pendiente de aprobación/, `${s.name}: debe decir que lo delicado espera aprobación`);
  }
  assert.deepEqual(MCP_SKILLS.map((s) => s.name), ['jefe', 'inventario', 'disenador', 'marketing']);
  assert.equal(skillPrompt('no-existe'), null);
});

t('prompts/list y prompts/get por MCP', async () => {
  const init = (await rpc('initialize', { protocolVersion: '2025-06-18' })).json() as { result: { capabilities: Record<string, unknown> } };
  assert.ok(init.result.capabilities.prompts, 'anuncia que tiene prompts');
  const list = (await rpc('prompts/list')).json() as { result: { prompts: { name: string }[] } };
  assert.deepEqual(list.result.prompts.map((p) => p.name), ['jefe', 'inventario', 'disenador', 'marketing']);
  const get = (await rpc('prompts/get', { name: 'inventario' })).json() as { result: { messages: { role: string; content: { text: string } }[] } };
  assert.equal(get.result.messages[0].role, 'user');
  assert.match(get.result.messages[0].content.text, /ver_inventario/);
  const missing = (await rpc('prompts/get', { name: 'otro' })).json() as { error: { code: number } };
  assert.equal(missing.error.code, -32602);
});

test('docs/grok-bot.md trae los mismos textos que sirve el servidor', () => {
  const doc = fs.readFileSync(new URL('../docs/grok-bot.md', import.meta.url), 'utf8');
  for (const s of MCP_SKILLS) assert.ok(doc.includes(s.text), `${s.name}: el texto de la documentación no coincide; regenera docs/grok-bot.md`);
});
