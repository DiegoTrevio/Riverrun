/**
 * Conexión MCP con OAuth 2.1 (G4, docs/mcp.md): Grok Bot se registra solo, la persona aprueba en el panel con las áreas
 * y la autonomía que elija, y el asistente cambia el código (con PKCE) por una llave de una hora que renueva. Códigos y
 * llaves de renovación sirven una sola vez; revocar la conexión en Integraciones la corta.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createHarness, dbAvailable } from './harness.js';

const { validRedirect, ACCESS_SECONDS, pruneMcpOAuth } = await import('../src/mcp/oauth.js');
const { pool } = await import('./harness.js');
const { config } = await import('../src/config.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
type Req = Awaited<ReturnType<typeof h.loginAs>>;
let owner: Req;
let agent: Req;
const REDIRECT = 'https://grok.example/callback';
const verifier = crypto.randomBytes(40).toString('base64url');
const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
const base = () => config.publicBaseUrl.replace(/\/+$/, '');

const form = (body: Record<string, string>) => h.app.inject({
  method: 'POST', url: '/oauth/token', payload: new URLSearchParams(body).toString(),
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
});

async function register(redirect = REDIRECT) {
  const r = await h.app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Grok Bot', redirect_uris: [redirect] } });
  assert.equal(r.statusCode, 201, r.body);
  return (r.json() as { client_id: string }).client_id;
}

async function authorize(clientId: string, extra: Record<string, string> = {}) {
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', resource: `${base()}/mcp`, ...extra });
  return h.app.inject({ method: 'GET', url: `/oauth/authorize?${q}` });
}

const requestId = (location: unknown) => new URLSearchParams(String(location).split('?')[1] ?? '').get('req')!;

/** Registro → autorización → aprobación en el panel; devuelve el código y el client_id. */
async function approved(body: Record<string, unknown> = { areas: ['contactos'], autonomy: 'read', days: 7 }) {
  const clientId = await register();
  const a = await authorize(clientId);
  assert.equal(a.statusCode, 302, a.body);
  assert.match(String(a.headers.location), /\/#\/autorizar-ia\?req=/);
  const ap = await owner('POST', `/api/mcp-oauth/requests/${requestId(a.headers.location)}/approve`, body);
  assert.equal(ap.statusCode, 200, ap.body);
  const back = new URL((ap.json() as { redirect: string }).redirect);
  assert.equal(back.origin + back.pathname, REDIRECT);
  assert.equal(back.searchParams.get('state'), 'xyz');
  return { clientId, code: back.searchParams.get('code')! };
}

const exchange = (clientId: string, code: string, v = verifier) =>
  form({ grant_type: 'authorization_code', client_id: clientId, code, code_verifier: v, redirect_uri: REDIRECT });

const tools = (token: string) => h.app.inject({
  method: 'POST', url: '/mcp', payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
});

before(async () => {
  if (!ok) return;
  h = await createHarness();
  await h.createBot();
  await h.addUser({ account_id: h.accountId, email: 'duena@oauth.mx', name: 'Dueña', password: 'Pz-118-Qx-318-Kv', role: 'admin' });
  await h.addUser({ account_id: h.accountId, email: 'agente@oauth.mx', name: 'Luis', password: 'Pz-103-Qx-303-Kv', role: 'agent' });
  owner = await h.loginAs('duena@oauth.mx', 'Pz-118-Qx-318-Kv');
  agent = await h.loginAs('agente@oauth.mx', 'Pz-103-Qx-303-Kv');
});

after(async () => {
  if (ok) await h.app.close();
});

test('direcciones de regreso: solo https o la propia computadora, sin fragmento', () => {
  assert.ok(validRedirect('https://grok.example/cb'));
  assert.ok(validRedirect('http://localhost:8765/cb'));
  assert.ok(validRedirect('http://127.0.0.1/cb'));
  assert.equal(validRedirect('http://grok.example/cb'), false);
  assert.equal(validRedirect('https://grok.example/cb#x'), false);
  assert.equal(validRedirect('javascript:alert(1)'), false);
  assert.equal(validRedirect('no es url'), false);
  assert.equal(validRedirect('https://user:pass@grok.example/cb'), false, 'sin usuario ni contraseña en la dirección');
});

t('metadatos: el 401 de /mcp apunta al recurso y el recurso al servidor de autorización', async () => {
  const r = await h.app.inject({ method: 'POST', url: '/mcp', payload: '{}', headers: { 'content-type': 'application/json' } });
  assert.equal(r.statusCode, 401);
  assert.match(String(r.headers['www-authenticate']), /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource"/);
  const res = (await h.app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource' })).json() as { resource: string; authorization_servers: string[] };
  assert.equal(res.resource, `${base()}/mcp`);
  const as = (await h.app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })).json() as Record<string, unknown>;
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.equal(as.registration_endpoint, `${base()}/oauth/register`);
});

t('registro: rechaza direcciones de regreso inseguras', async () => {
  const r = await h.app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'X', redirect_uris: ['http://malo.example/cb'] } });
  assert.equal(r.statusCode, 400);
  assert.equal((r.json() as { error: string }).error, 'invalid_redirect_uri');
});

t('autorización: sin PKCE o con otra dirección de regreso no avanza', async () => {
  const clientId = await register();
  const noPkce = await authorize(clientId, { code_challenge_method: 'plain' });
  assert.equal(noPkce.statusCode, 302);
  assert.match(String(noPkce.headers.location), /^https:\/\/grok\.example\/callback\?error=invalid_request/);
  const other = await authorize(clientId, { redirect_uri: 'https://otro.example/cb' });
  assert.equal(other.statusCode, 400, 'nunca redirige a una dirección que no registró');
  assert.equal(other.headers.location, undefined);
  const wrongResource = await authorize(clientId, { resource: 'https://otro.example/mcp' });
  assert.match(String(wrongResource.headers.location), /error=invalid_target/);
});

t('flujo completo: aprobar, cambiar el código con PKCE, usar /mcp; reusar el código corta la conexión', async () => {
  const { clientId, code } = await approved({ areas: ['contactos'], autonomy: 'read', days: 7 });
  const bad = await exchange(clientId, code, 'otro-verificador-que-no-coincide-con-el-reto-xxxxxxxx');
  assert.equal(bad.statusCode, 400, 'sin el verificador correcto no hay llave');
  const r = await exchange(clientId, code);
  assert.equal(r.statusCode, 200, r.body);
  const tok = r.json() as { access_token: string; refresh_token: string; expires_in: number; token_type: string };
  assert.equal(tok.token_type, 'Bearer');
  assert.ok(tok.access_token.startsWith('rrm_'));
  assert.ok(tok.expires_in <= ACCESS_SECONDS && tok.expires_in > 0);
  const list = await tools(tok.access_token);
  assert.equal(list.statusCode, 200, list.body);
  const names = (list.json() as { result: { tools: { name: string }[] } }).result.tools.map((x) => x.name);
  assert.ok(names.length > 1, names.join(','));
  assert.ok(!names.some((n) => n.includes('cobro')), 'solo las áreas aprobadas');

  const again = await exchange(clientId, code);
  assert.equal(again.statusCode, 400, 'un código sirve una sola vez');
  assert.equal((await tools(tok.access_token)).statusCode, 401, 'reusar el código revoca la conexión');
});

t('renovar: la llave de renovación cambia en cada uso y la anterior deja de servir', async () => {
  const { clientId, code } = await approved();
  const first = (await exchange(clientId, code)).json() as { access_token: string; refresh_token: string };
  const r = await form({ grant_type: 'refresh_token', client_id: clientId, refresh_token: first.refresh_token });
  assert.equal(r.statusCode, 200, r.body);
  const second = r.json() as { access_token: string; refresh_token: string };
  assert.notEqual(second.refresh_token, first.refresh_token);
  assert.equal((await tools(first.access_token)).statusCode, 401, 'la llave de acceso anterior ya no entra');
  assert.equal((await tools(second.access_token)).statusCode, 200);
  const old = await form({ grant_type: 'refresh_token', client_id: clientId, refresh_token: first.refresh_token });
  assert.equal(old.statusCode, 400);
  const otherClient = await form({ grant_type: 'refresh_token', client_id: 'rrc_otro', refresh_token: second.refresh_token });
  assert.equal(otherClient.statusCode, 400, 'la renovación es solo del asistente que la recibió');
});

t('la conexión aparece en Integraciones y al revocarla se corta', async () => {
  const { clientId, code } = await approved({ areas: ['contactos'], autonomy: 'approve', days: 30 });
  const tok = (await exchange(clientId, code)).json() as { access_token: string; refresh_token: string };
  const list = (await owner('GET', '/api/mcp-keys')).json() as { keys: { id: string; name: string; autonomy: string; active: boolean }[] };
  const k = list.keys.find((x) => x.active && x.autonomy === 'approve' && x.name === 'Grok Bot');
  assert.ok(k, 'se ve como una llave más');
  assert.equal((await owner('DELETE', `/api/mcp-keys/${k!.id}`)).statusCode, 200);
  assert.equal((await tools(tok.access_token)).statusCode, 401);
  const r = await form({ grant_type: 'refresh_token', client_id: clientId, refresh_token: tok.refresh_token });
  assert.equal(r.statusCode, 400, 'revocada no se renueva');
});

t('solo un administrador aprueba, una sola vez, y rechazar regresa access_denied', async () => {
  const clientId = await register();
  const reqId = requestId((await authorize(clientId)).headers.location);
  assert.equal((await agent('GET', `/api/mcp-oauth/requests/${reqId}`)).statusCode, 403);
  assert.equal((await agent('POST', `/api/mcp-oauth/requests/${reqId}/approve`, { areas: ['contactos'] })).statusCode, 403);
  const info = await owner('GET', `/api/mcp-oauth/requests/${reqId}`);
  assert.equal(info.statusCode, 200);
  assert.equal((info.json() as { redirect_host: string }).redirect_host, 'grok.example');
  const deny = await owner('POST', `/api/mcp-oauth/requests/${reqId}/deny`);
  assert.match((deny.json() as { redirect: string }).redirect, /error=access_denied&.*state=xyz/);
  assert.equal((await owner('POST', `/api/mcp-oauth/requests/${reqId}/approve`, { areas: ['contactos'] })).statusCode, 404, 'ya se resolvió');
  assert.equal((await owner('GET', '/api/mcp-oauth/requests/no-es-uuid')).statusCode, 404);
});

t('con la conexión MCP apagada no hay rutas de OAuth', async () => {
  const prev = config.mcp.enabled;
  (config.mcp as { enabled: boolean }).enabled = false;
  try {
    assert.equal((await h.app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })).statusCode, 404);
    assert.equal((await h.app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [REDIRECT] } })).statusCode, 404);
  } finally {
    (config.mcp as { enabled: boolean }).enabled = prev;
  }
});

t('renovación usada dos veces: corta la conexión (alguien la copió) y queda en la bitácora', async () => {
  const { clientId, code } = await approved();
  const first = (await exchange(clientId, code)).json() as { access_token: string; refresh_token: string };
  const second = (await form({ grant_type: 'refresh_token', client_id: clientId, refresh_token: first.refresh_token })).json() as { access_token: string; refresh_token: string };
  assert.equal((await tools(second.access_token)).statusCode, 200);
  assert.equal((await form({ grant_type: 'refresh_token', client_id: clientId, refresh_token: first.refresh_token })).statusCode, 400);
  assert.equal((await tools(second.access_token)).statusCode, 401, 'la conexión se revocó');
  assert.equal((await form({ grant_type: 'refresh_token', client_id: clientId, refresh_token: second.refresh_token })).statusCode, 400);
  assert.ok((await pool.query(`SELECT 1 FROM security_events WHERE kind = 'mcp.oauth_reuse'`)).rowCount);
});

t('dos renovaciones a la vez con la misma llave: solo una gana y la otra no deja llaves muertas', async () => {
  const { clientId, code } = await approved();
  const first = (await exchange(clientId, code)).json() as { refresh_token: string };
  const [a, b] = await Promise.all([1, 2].map(() => form({ grant_type: 'refresh_token', client_id: clientId, refresh_token: first.refresh_token })));
  const codes = [a.statusCode, b.statusCode].sort();
  assert.ok(codes[0] === 200, `al menos una renueva: ${codes}`);
  const winner = (a.statusCode === 200 ? a : b).json() as { access_token: string };
  if (codes[1] === 400) return; // la perdedora vio la renovación ya cambiada (y cortó: reuso)
  assert.equal((await tools(winner.access_token)).statusCode, 200);
});

t('un código ya usado con PKCE equivocado no corta la conexión de nadie', async () => {
  const { clientId, code } = await approved();
  const tok = (await exchange(clientId, code)).json() as { access_token: string };
  assert.equal((await exchange(clientId, code, 'verificador-de-un-tercero-que-no-coincide-xxxxxxxxxxxx')).statusCode, 400);
  assert.equal((await tools(tok.access_token)).statusCode, 200, 'sigue conectada');
});

t('aprobar sin canjear: la limpieza revoca la conexión para que no ocupe el cupo', async () => {
  await approved();
  const { rows: [k] } = await pool.query(`SELECT id FROM mcp_keys WHERE oauth_client_id IS NOT NULL AND refresh_hash IS NULL AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1`);
  await pool.query(`UPDATE mcp_keys SET created_at = now() - interval '2 hours' WHERE id = $1`, [k.id]);
  await pruneMcpOAuth();
  assert.ok((await pool.query(`SELECT revoked_at FROM mcp_keys WHERE id = $1`, [k.id])).rows[0].revoked_at);
});

t('la pantalla de aprobar muestra la cuenta destino; state demasiado largo se rechaza; CORS para clientes web', async () => {
  const clientId = await register();
  const info = (await owner('GET', `/api/mcp-oauth/requests/${requestId((await authorize(clientId)).headers.location)}`)).json() as { account_name: string; account_id: string };
  assert.equal(info.account_id, h.accountId);
  assert.ok(info.account_name.length > 0);
  const long = await authorize(clientId, { state: 'x'.repeat(501) });
  assert.match(String(long.headers.location), /error=invalid_request/);
  const pre = await h.app.inject({ method: 'OPTIONS', url: '/oauth/token', headers: { origin: 'https://inspector.example', 'access-control-request-method': 'POST' } });
  assert.equal(pre.statusCode, 204);
  assert.equal(pre.headers['access-control-allow-origin'], '*');
  const meta = await h.app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' });
  assert.equal(meta.headers['access-control-allow-origin'], '*');
  const named = await h.app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Grok\nBot\u0007', redirect_uris: [REDIRECT] } });
  assert.equal((named.json() as { client_name: string }).client_name, 'Grok Bot', 'sin saltos de línea ni caracteres de control');
});
