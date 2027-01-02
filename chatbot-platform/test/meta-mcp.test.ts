/**
 * Pruebas integrales y E2E de Meta Ads MCP oficial (PostgreSQL + servidor Streamable HTTP simulado + Meta Graph API):
 *  1. Conexión por Access Token (descubrimiento paginado de herramientas, cuentas publicitarias, cifrado en DB sin fuga).
 *  2. Recuperación automática de sesión `Mcp-Session-Id` vencida y respuestas SSE (`text/event-stream`).
 *  3. Flujo OAuth 2.0 (`/api/ads/meta-mcp/oauth/start` → `/meta/ads-mcp/callback` con cookie nonce).
 *  4. Compuertas de seguridad: solo lectura, `allow_writes`, `allow_activate`, creación forzada en `PAUSED` y aislamiento multi-cuenta.
 *  5. Subida directa de piezas de Riverrun (`creative_assets`) a Meta (`adimages`) vía `meta_mcp_subir_pieza`.
 *  6. Servidor externo `/mcp` (llave de solo consulta lee con `meta_mcp_catalogo`/`meta_mcp_consultar`; llave con autonomía propone cambios).
 *  7. Equipo de agentes E2E: `campana` completa en un turno todo el árbol en Meta Ads MCP (catalogo → páginas → subir pieza →
 *     campaña PAUSED → conjunto PAUSED → creativo → anuncio PAUSED → propuesta de activación `ads_activate_entity` → `campana_lista` → entrega),
 *     y el dueño aprueba la tarjeta en el Copiloto para ejecutar la activación real en Meta MCP.
 *  8. `teamSetup`: detecta Meta Ads MCP activo como cuenta de anuncios lista incluso sin Zernio.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { createHarness, dbAvailable, pool } from './harness.js';

const { COPILOT_TOOLS } = await import('../src/copilot/tools/index.js');
const { queueDueAdSyncs, syncAdConnection } = await import('../src/ads/ads.js');
const { syncMetaMcpSnapshot, uploadAssetToMetaMcp } = await import('../src/ads/meta-mcp.js');
const { config } = await import('../src/config.js');
const { runAgent } = await import('../src/team/runner.js');
const { teamSetup } = await import('../src/team/setup.js');
const ts = await import('../src/team/store.js');

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);

/** PNG 1×1 válido para pruebas de subida de piezas a Meta. */
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

const MOCK_TOOLS_PAGE_1 = [
  {
    name: 'ads_get_ad_accounts',
    description: 'List Meta ad accounts accessible to the token.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'ads_get_ad_account_pages',
    description: 'List Facebook Pages linked to an ad account.',
    inputSchema: { type: 'object', properties: { ad_account_id: { type: 'string' } }, required: ['ad_account_id'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'ads_get_ad_entities',
    description: 'List campaigns, ad sets or ads with insights.',
    inputSchema: {
      type: 'object',
      properties: {
        ad_account_id: { type: 'string' },
        level: { type: 'string', enum: ['CAMPAIGN', 'ADSET', 'AD'] },
        time_range: { type: 'object' },
        limit: { type: 'number' },
      },
      required: ['ad_account_id', 'level'],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'ads_get_errors',
    description: 'List delivery or billing errors on an ad account.',
    inputSchema: { type: 'object', properties: { ad_account_id: { type: 'string' } }, required: ['ad_account_id'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'ads_insights_performance_trend',
    description: 'Get CPC, CPM, ROAS, CTR trends.',
    inputSchema: { type: 'object', properties: { ad_account_id: { type: 'string' }, time_range: { type: 'object' } }, required: ['ad_account_id'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'ads_library_search',
    description: 'Search public Meta Ad Library.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    annotations: { readOnlyHint: true },
  },
];

const MOCK_TOOLS_PAGE_2 = [
  {
    name: 'ads_create_campaign',
    description: 'Create a Meta campaign (paused by default).',
    inputSchema: { type: 'object', properties: { ad_account_id: { type: 'string' }, name: { type: 'string' }, objective: { type: 'string' }, status: { type: 'string' } }, required: ['ad_account_id', 'name', 'objective'] },
  },
  {
    name: 'ads_create_ad_set',
    description: 'Create an ad set (paused by default).',
    inputSchema: { type: 'object', properties: { ad_account_id: { type: 'string' }, campaign_id: { type: 'string' }, name: { type: 'string' }, daily_budget: { type: 'number' }, status: { type: 'string' } }, required: ['ad_account_id', 'campaign_id', 'name'] },
  },
  {
    name: 'ads_create_creative',
    description: 'Create an ad creative using an uploaded image_hash or video_id.',
    inputSchema: { type: 'object', properties: { ad_account_id: { type: 'string' }, page_id: { type: 'string' }, image_hash: { type: 'string' }, message: { type: 'string' } }, required: ['ad_account_id', 'page_id'] },
  },
  {
    name: 'ads_create_ad',
    description: 'Create an ad inside an ad set (paused by default).',
    inputSchema: { type: 'object', properties: { ad_account_id: { type: 'string' }, adset_id: { type: 'string' }, creative_id: { type: 'string' }, name: { type: 'string' }, status: { type: 'string' } }, required: ['ad_account_id', 'adset_id', 'creative_id', 'name'] },
  },
  {
    name: 'ads_update_entity',
    description: 'Update budget, targeting or status of an entity.',
    inputSchema: { type: 'object', properties: { entity_id: { type: 'string' }, status: { type: 'string' }, daily_budget: { type: 'number' } }, required: ['entity_id'] },
  },
  {
    name: 'ads_activate_entity',
    description: 'Activate a paused campaign, ad set, or ad (starts spending).',
    inputSchema: { type: 'object', properties: { entity_id: { type: 'string' } }, required: ['entity_id'] },
  },
  {
    name: 'ads_delete_custom_audience',
    description: 'Permanently delete a custom audience.',
    inputSchema: { type: 'object', properties: { audience_id: { type: 'string' } }, required: ['audience_id'] },
    annotations: { destructiveHint: true },
  },
];

let h: Awaited<ReturnType<typeof createHarness>>;
let mockServer: http.Server;
let mockUrl = '';
let ownerA: Awaited<ReturnType<typeof h.loginAs>>;
let ownerB: Awaited<ReturnType<typeof h.loginAs>>;
let accountBId = '';

let currentSessionId = 'meta-sess-1';
let forceNextSessionExpire = false;
/** Campañas que Meta manda en lugar de las de siempre (null: las de siempre). */
let campaignsOverride: Record<string, unknown>[] | null = null;
let useSseForNextCall = false;
const recordedCalls: { tool: string; args: Record<string, unknown>; token: string }[] = [];
const uploadedImages: { actId: string; token: string }[] = [];

const origMcpUrl = config.metaAdsMcp.defaultUrl;
const origGraphUrl = config.metaGraphUrl;
const origMetaAppId = config.meta.appId;
const origMetaAppSecret = config.meta.appSecret;
const origPublicBaseUrl = config.publicBaseUrl;

before(async () => {
  if (!ok) return;
  mockServer = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyBuf = Buffer.concat(chunks);

    // 1. Mock Meta Graph API OAuth exchange
    if (u.pathname.endsWith('/oauth/access_token')) {
      const grant = u.searchParams.get('grant_type');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        access_token: grant === 'fb_exchange_token' ? 'EAALONG_TOKEN_FROM_OAUTH_1234567890' : 'EAASHORT_TOKEN_1234567890',
        expires_in: 5184000,
      }));
      return;
    }

    // 2. Mock Meta Graph API image upload (/v27.0/act_123456/adimages)
    const imgMatch = /\/(act_\d+)\/adimages$/.exec(u.pathname);
    if (imgMatch && req.method === 'POST') {
      const raw = bodyBuf.toString('latin1');
      const tokMatch = /name="access_token"\r\n\r\n([^\r\n]+)/.exec(raw);
      uploadedImages.push({ actId: imgMatch[1], token: tokMatch?.[1] || '' });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        images: { 'promo.png': { hash: 'hash_img_demo_999', url: 'https://scontent.example/promo.png' } },
      }));
      return;
    }

    // 3. Mock Official Meta Ads MCP Streamable HTTP endpoint (/ads)
    if (u.pathname === '/ads' && req.method === 'POST') {
      const auth = String(req.headers.authorization || '');
      if (!auth.startsWith('Bearer EAA')) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid OAuth access token' } }));
        return;
      }
      const rpc = JSON.parse(bodyBuf.toString('utf8'));
      const sid = String(req.headers['mcp-session-id'] || '');

      if (rpc.method === 'initialize') {
        currentSessionId = `meta-sess-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': currentSessionId });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'meta-ads-mcp-mock', version: '1.0' } },
        }));
        return;
      }
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202, { 'mcp-session-id': sid || currentSessionId });
        res.end();
        return;
      }
      if (forceNextSessionExpire) {
        forceNextSessionExpire = false;
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'The Mcp-Session-Id is unknown or has expired.' } }));
        return;
      }
      if (req.headers['mcp-protocol-version'] !== '2025-06-18') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Unexpected Mcp-Protocol-Version: ${req.headers['mcp-protocol-version']}` } }));
        return;
      }
      if (rpc.method === 'tools/list') {
        const cursor = rpc.params?.cursor;
        const result = !cursor
          ? { tools: MOCK_TOOLS_PAGE_1, nextCursor: 'page2' }
          : { tools: MOCK_TOOLS_PAGE_2 };
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': sid || currentSessionId });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
        return;
      }
      if (rpc.method === 'tools/call') {
        const tool = String(rpc.params?.name || '');
        const args = (rpc.params?.arguments || {}) as Record<string, unknown>;
        recordedCalls.push({ tool, args, token: auth.slice(7) });
        const schemaDef = [...MOCK_TOOLS_PAGE_1, ...MOCK_TOOLS_PAGE_2].find((t) => t.name === tool);
        const allowedKeys = Object.keys((schemaDef?.inputSchema as any)?.properties ?? {});
        const unknown = Object.keys(args).filter((k) => !allowedKeys.includes(k));
        if (unknown.length) {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': sid || currentSessionId });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { isError: true, content: [{ type: 'text', text: `Unknown argument(s): ${unknown.join(', ')}` }] },
          }));
          return;
        }
        let payload: unknown = { ok: true, tool, args };
        if (tool === 'ads_get_ad_accounts') {
          payload = { data: [{ ad_account_id: '123456', account_name: 'Cuenta Demo MX', currency: 'MXN', account_status: 1, is_ads_mcp_enabled: true, is_queryable: true }] };
        } else if (tool === 'ads_get_ad_account_pages') {
          payload = { data: [{ id: 'page_555', name: 'Tienda Demo' }] };
        } else if (tool === 'ads_get_ad_entities' && String(args.level).toUpperCase() === 'AD') {
          payload = { data: [{ id: 'ad_901', campaign_id: 'cmp_901', name: 'Anuncio WhatsApp Caro' }, { id: 'ad_903', campaign_id: 'cmp_901', name: 'Otra versión' }] };
        } else if (tool === 'ads_get_ad_entities' && campaignsOverride) {
          payload = { data: campaignsOverride };
        } else if (tool === 'ads_get_ad_entities') {
          const fiveDaysAgo = new Date(Date.now() - 5 * 86400_000).toISOString();
          payload = {
            data: [
              {
                id: 'cmp_901',
                name: 'Campaña WhatsApp Demo',
                status: 'ACTIVE',
                effective_status: 'ACTIVE',
                objective: 'OUTCOME_ENGAGEMENT',
                daily_budget: '30000',
                currency: 'MXN',
                created_time: fiveDaysAgo,
                insights: { data: [{ spend: '900', impressions: '5000', clicks: '120', conversions: '2' }] },
              },
              {
                id: 'cmp_902',
                name: 'Campaña Rechazada Demo',
                status: 'PAUSED',
                effective_status: 'DISAPPROVED',
                objective: 'OUTCOME_SALES',
                daily_budget: '15000',
                currency: 'MXN',
                insights: { data: [{ spend: '0', impressions: '0', clicks: '0' }] },
              },
            ],
          };
        } else if (tool === 'ads_get_errors') {
          payload = {
            data: [{ id: 'err_bill_1', kind: 'payment', entity_name: 'Cuenta Demo MX', message: 'Método de pago por vencer' }],
          };
        } else if (tool === 'ads_insights_performance_trend') {
          const today = new Date().toISOString().slice(0, 10);
          payload = {
            ad_account_id: args.ad_account_id,
            ctr: 2.8,
            cpc: 4.5,
            roas: 4.2,
            rows: [{ date_start: today, spend: 900, impressions: 5000, clicks: 120, conversions: 2, currency: 'MXN' }],
          };
        } else if (tool === 'ads_create_campaign') {
          payload = { id: 'cmp_701', status: args.status || 'PAUSED', name: args.name };
        } else if (tool === 'ads_create_ad_set') {
          payload = { id: 'adset_702', status: args.status || 'PAUSED', name: args.name };
        } else if (tool === 'ads_create_creative') {
          payload = { id: 'crt_703', image_hash: args.image_hash };
        } else if (tool === 'ads_create_ad') {
          payload = { id: 'ad_704', status: args.status || 'PAUSED', name: args.name };
        } else if (tool === 'ads_update_entity') {
          payload = { id: args.entity_id, status: args.status || 'PAUSED' };
        } else if (tool === 'ads_activate_entity') {
          payload = { id: args.entity_id, status: 'ACTIVE' };
        }
        const envelope = { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } };
        if (useSseForNextCall) {
          useSseForNextCall = false;
          res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': sid || currentSessionId });
          res.end(`event: message\ndata: ${JSON.stringify(envelope)}\n\n`);
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': sid || currentSessionId });
        res.end(JSON.stringify(envelope));
        return;
      }
    }

    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = mockServer.address() as { port: number };
  mockUrl = `http://127.0.0.1:${addr.port}`;
  config.metaAdsMcp.defaultUrl = `${mockUrl}/ads`;
  config.metaGraphUrl = mockUrl;

  h = await createHarness();
  const accA = await h.addAccount({ name: 'Cuenta A', admin: { name: 'Admin A', email: 'admin@a.mx', password: 'Pz-111-Qx-311-Kv' } });
  h.accountId = accA.id;
  ownerA = await h.loginAs('admin@a.mx', 'Pz-111-Qx-311-Kv');
  const accB = await h.addAccount({ name: 'Cuenta B', admin: { name: 'Admin B', email: 'admin@b.mx', password: 'Pz-222-Qx-322-Kv' } });
  accountBId = accB.id;
  ownerB = await h.loginAs('admin@b.mx', 'Pz-222-Qx-322-Kv');
});

after(async () => {
  config.metaAdsMcp.defaultUrl = origMcpUrl;
  config.metaGraphUrl = origGraphUrl;
  config.meta.appId = origMetaAppId;
  config.meta.appSecret = origMetaAppSecret;
  config.publicBaseUrl = origPublicBaseUrl;
  if (ok) await h.app.close();
  if (mockServer) await new Promise<void>((resolve) => mockServer.close(() => resolve()));
});

t('conecta Meta Ads MCP por token, descubre herramientas paginadas, cifra el secreto y lo aísla entre cuentas', async () => {
  const token = 'EAA_SECRET_META_TOKEN_000111222333';
  const connect = await ownerA('POST', '/api/ads/meta-mcp/token', { access_token: token, allow_writes: false });
  assert.equal(connect.statusCode, 200, connect.body);
  const body = connect.json();
  assert.equal(body.connected, true);
  assert.equal(body.connection.tools_count, MOCK_TOOLS_PAGE_1.length + MOCK_TOOLS_PAGE_2.length);
  assert.equal(body.connection.default_ad_account_id, 'act_123456');
  assert.equal(body.connection.ad_accounts[0].name, 'Cuenta Demo MX');
  assert.ok(!connect.body.includes(token), 'el token jamás se devuelve al cliente');

  // En base de datos queda cifrado (v1/v2), nunca en texto plano.
  const dbRow = (await pool.query(`SELECT access_token_enc FROM meta_mcp_connections WHERE account_id = $1`, [h.accountId])).rows[0];
  assert.ok(/^v[12]\./.test(dbRow.access_token_enc));
  assert.ok(!dbRow.access_token_enc.includes(token));

  // Aislamiento: la cuenta B no ve la conexión de la cuenta A.
  const ovB = (await ownerB('GET', '/api/ads/meta-mcp')).json();
  assert.equal(ovB.connected, false);
  const readB = await ownerB('GET', '/api/ads/meta-mcp/read?tool=ads_get_ad_accounts');
  assert.equal(readB.statusCode, 400);

  // teamSetup marca «Conecta tu cuenta de anuncios» como listo aun sin Zernio.
  const setup = await teamSetup(h.accountId);
  assert.equal(setup.items.find((i) => i.key === 'ads')?.done, true);
});

t('soporta respuestas SSE, recupera sesiones Mcp-Session-Id vencidas y aplica compuertas de escritura/activación', async () => {
  // Lectura sobre SSE + recuperación transparente de sesión vencida
  forceNextSessionExpire = true;
  useSseForNextCall = true;
  const r = await ownerA('GET', `/api/ads/meta-mcp/read?tool=ads_insights_performance_trend&args=${encodeURIComponent(JSON.stringify({ ad_account_id: 'act_123456' }))}`);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().data.roas, 4.2);

  // Ruta GET de solo lectura rechaza herramientas de escritura/activación
  const badRead = await ownerA('GET', '/api/ads/meta-mcp/read?tool=ads_create_campaign');
  assert.equal(badRead.statusCode, 403);

  // Con allow_writes = false, bloquear cualquier escritura
  const blockedWrite = await ownerA('POST', '/api/ads/meta-mcp/call', {
    tool: 'ads_create_campaign',
    args: { ad_account_id: 'act_123456', name: 'No debe pasar', objective: 'OUTCOME_ENGAGEMENT' },
  });
  assert.equal(blockedWrite.statusCode, 403);

  // Encender allow_writes (sin allow_activate): permite crear campaña (y fuerza PAUSED), pero bloquea ads_activate_entity
  const upd = await ownerA('PUT', '/api/ads/meta-mcp/settings', { allow_writes: true, allow_activate: false });
  assert.equal(upd.statusCode, 200, upd.body);

  const created = await ownerA('POST', '/api/ads/meta-mcp/call', {
    tool: 'ads_create_campaign',
    args: { ad_account_id: 'act_123456', name: 'Campaña Demo', objective: 'OUTCOME_ENGAGEMENT' },
  });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal(created.json().data.status, 'PAUSED');

  const blockedActivate = await ownerA('POST', '/api/ads/meta-mcp/call', {
    tool: 'ads_activate_entity',
    args: { entity_id: 'cmp_701' },
  });
  assert.equal(blockedActivate.statusCode, 403);
});

t('flujo OAuth 2.0 de Meta Ads MCP valida cookie nonce e intercambia código por token de larga duración', async () => {
  config.meta.appId = 'meta-app-123';
  config.meta.appSecret = 'meta-secret-456';
  config.publicBaseUrl = 'https://demo.riverrun.test';

  const start = await ownerB('POST', '/api/ads/meta-mcp/oauth/start', { read_only: false });
  assert.equal(start.statusCode, 200, start.body);
  const authUrl = new URL(start.json().url);
  assert.match(authUrl.searchParams.get('scope') || '', /ads_mcp_management/);
  const state = authUrl.searchParams.get('state')!;
  const setCookie = String(start.headers['set-cookie'] || '');
  const nonceCookie = setCookie.split(';')[0];
  assert.match(nonceCookie, /^meta_mcp_nonce=/);

  // Sin cookie nonce falla con meta_mcp=navegador
  const noCookie = await h.app.inject({ method: 'GET', url: `/meta/ads-mcp/callback?state=${state}&code=CODE1` });
  assert.equal(noCookie.statusCode, 302);
  assert.match(String(noCookie.headers.location), /meta_mcp=navegador/);

  // Con cookie nonce válida completa OAuth y guarda la conexión en la cuenta B
  const okCb = await h.app.inject({
    method: 'GET',
    url: `/meta/ads-mcp/callback?state=${state}&code=CODE1`,
    headers: { cookie: nonceCookie },
  });
  assert.equal(okCb.statusCode, 302);
  assert.match(String(okCb.headers.location), /meta_mcp=ok/);
  const ovB = (await ownerB('GET', '/api/ads/meta-mcp')).json();
  assert.equal(ovB.connected, true);
  assert.equal(ovB.connection.auth_mode, 'oauth');
  assert.equal(ovB.connection.tools_count, MOCK_TOOLS_PAGE_1.length + MOCK_TOOLS_PAGE_2.length);
  await ownerB('POST', '/api/ads/meta-mcp/disconnect');
});

t('servidor /mcp expone meta_mcp_catalogo y meta_mcp_consultar en solo lectura', async () => {
  const mk = await ownerA('POST', '/api/mcp-keys', { name: 'Bot Meta', areas: ['contenido'], days: 7, autonomy: 'read' });
  assert.equal(mk.statusCode, 200, mk.body);
  const mcpKey = mk.json().key;
  const rpc = (method: string, params?: Record<string, unknown>) => h.app.inject({
    method: 'POST',
    url: '/mcp',
    payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${mcpKey}` },
  });
  const list = (await rpc('tools/list')).json().result.tools.map((x: any) => x.name);
  assert.ok(list.includes('meta_mcp_catalogo'));
  assert.ok(list.includes('meta_mcp_consultar'));
  assert.ok(!list.includes('meta_mcp_ejecutar'), 'llave de solo consulta no ve herramientas de escritura');

  const call = (await rpc('tools/call', { name: 'meta_mcp_consultar', arguments: { herramienta: 'ads_get_ad_accounts' } })).json().result;
  assert.equal(call.isError, false);
  assert.match(call.content[0].text, /123456/);
});

t('E2E Equipo de agentes: Campaña sube pieza, arma campaña/conjunto/creativo/anuncio PAUSED y propone activar gasto para aprobación del dueño', async () => {
  // Permitir proponer activación en Meta Ads MCP (y poner a Campaña en autonomía reversible)
  await ownerA('PUT', '/api/ads/meta-mcp/settings', { allow_writes: true, allow_activate: true });
  await ts.updateAgent(h.accountId, 'campana', { enabled: true, autonomy: 'reversible' }, null);

  // Subir una pieza manual en Riverrun (sin motor creativo)
  const boundary = '----MetaMcpTestBoundary';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="moto-demo.png"\r\nContent-Type: image/png\r\n\r\n`),
    PNG_1X1,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const uploadRes = await h.app.inject({
    method: 'POST',
    url: '/api/ads/whatsapp/assets',
    payload: body,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, cookie: ownerA.cookie },
  });
  assert.equal(uploadRes.statusCode, 200, uploadRes.body);
  const assetId = uploadRes.json().id;

  // Crear tarea pieza_lista para Campaña
  const task = await ts.sendTask({
    accountId: h.accountId,
    from: 'contenido',
    to: 'campana',
    kind: 'pieza_lista',
    title: 'Anuncio completo Italika DM 250',
    payload: { que: 'Anuncio Meta DM 250', texto: 'Llévate la Italika DM 250 hoy mismo.', pieza_ids: [assetId] },
  });

  // Simular IA del agente Campaña ejecutando el flujo completo de 9 pasos en un solo turno!
  const callsBefore = recordedCalls.length;
  let step = 0;
  h.setCopilotScript(() => {
    step++;
    const seq: Record<number, any> = {
      1: { tool_calls: [{ name: 'meta_mcp_catalogo', arguments: { categoria: 'campanas' } }] },
      2: { tool_calls: [{ name: 'meta_mcp_consultar', arguments: { herramienta: 'ads_get_ad_account_pages', argumentos: { ad_account_id: 'act_123456' } } }] },
      3: { tool_calls: [{ name: 'meta_mcp_subir_pieza', arguments: { pieza_id: assetId, cuenta_id: 'act_123456' } }] },
      4: { tool_calls: [{ name: 'meta_mcp_ejecutar', arguments: { herramienta: 'ads_create_campaign', argumentos: { ad_account_id: 'act_123456', name: 'DM 250 Ventas', objective: 'OUTCOME_ENGAGEMENT' } } }] },
      5: { tool_calls: [{ name: 'meta_mcp_ejecutar', arguments: { herramienta: 'ads_create_ad_set', argumentos: { ad_account_id: 'act_123456', campaign_id: 'cmp_701', name: 'MX Amplio', daily_budget: 15000 } } }] },
      6: { tool_calls: [{ name: 'meta_mcp_ejecutar', arguments: { herramienta: 'ads_create_creative', argumentos: { ad_account_id: 'act_123456', page_id: 'page_555', image_hash: 'hash_img_demo_999', message: 'Llévate la Italika DM 250 hoy mismo.' } } }] },
      7: { tool_calls: [{ name: 'meta_mcp_ejecutar', arguments: { herramienta: 'ads_create_ad', argumentos: { ad_account_id: 'act_123456', adset_id: 'adset_702', creative_id: 'crt_703', name: 'Anuncio DM 250' } } }] },
      8: { tool_calls: [{ name: 'meta_mcp_ejecutar', arguments: { herramienta: 'ads_activate_entity', argumentos: { entity_id: 'cmp_701' }, resumen: 'Activar la campaña DM 250 Ventas (150 MXN/día)' } }] },
      9: {
        tool_calls: [
          { name: 'pasar_tarea', arguments: { para: 'dueno', tipo: 'campana_lista', titulo: 'Campaña DM 250 lista en Meta', datos: { resumen: 'Creé campaña cmp_701, conjunto adset_702, creativo crt_703 y anuncio ad_704 en pausa.', presupuesto_diario: 150, pendiente_de_aprobar: ['Activar campaña cmp_701'] } } },
          { name: 'entregar_tarea', arguments: { resultado: { resumen: 'Campaña completa armada en pausa y propuesta de activación enviada al dueño.' } } },
        ],
      },
    };
    return seq[step] ?? 'Listo.';
  });

  const deps = {
    ai: h.ai as any,
    tools: COPILOT_TOOLS,
    inject: (o: any) => h.app.inject(o).then((r: any) => ({ statusCode: r.statusCode, body: r.body })),
  };
  const outcome = await runAgent(deps, h.accountId, 'campana', 'tarea', { taskId: task.id });
  assert.equal(outcome.status, 'ok', outcome.reason);

  // La misma pieza, si no pasó la revisión contra la foto del producto, ya no sube a Meta hasta que alguien la confirme.
  await pool.query(`UPDATE creative_assets SET meta = meta || $2 WHERE id = $1`, [assetId, JSON.stringify({ copy: { revision: { ok: false, problemas: ['otro logotipo'], revisada: true, producto: 'redibujado' } } })]);
  await assert.rejects(uploadAssetToMetaMcp(h.accountId, null, { asset_id: assetId, ad_account_id: 'act_123456' }), /no pasó la revisión/);

  // Verificar que la tarea terminó `done` y que se ejecutó TODO en pausa sin activar aún
  const finishedTask = (await pool.query(`SELECT status FROM team_tasks WHERE id = $1`, [task.id])).rows[0];
  assert.equal(finishedTask.status, 'done');
  assert.equal(uploadedImages.length, 1);
  assert.equal(uploadedImages[0].actId, 'act_123456');

  const newCalls = recordedCalls.slice(callsBefore).map((c) => c.tool);
  assert.deepEqual(newCalls, [
    'ads_get_ad_account_pages',
    'ads_create_campaign',
    'ads_create_ad_set',
    'ads_create_creative',
    'ads_create_ad',
  ], 'creó todo el árbol en PAUSED y NO activó gasto sin aprobación');

  // La propuesta de activación quedó pendiente en el hilo de Campaña con riesgo `code`
  const pending = (await pool.query(
    `SELECT id, args_hash, status, risk, title FROM copilot_actions WHERE account_id = $1 AND tool = 'meta_mcp_ejecutar' AND status = 'proposed' ORDER BY created_at DESC LIMIT 1`,
    [h.accountId],
  )).rows[0];
  assert.ok(pending, 'debe existir la propuesta pendiente de ads_activate_entity');
  assert.equal(pending.risk, 'code');
  assert.match(pending.title, /Activar gasto en Meta · ads_activate_entity/);

  // Sin código 2FA se rechaza (400 code_required)
  const noCode = await ownerA('POST', `/api/copilot/actions/${pending.id}/confirm`, { seen_hash: pending.args_hash });
  assert.equal(noCode.statusCode, 400);
  assert.equal(noCode.json().code, 'code_required');

  // Con «Publicar anuncios» apagado en la instalación, Meta Ads MCP tampoco activa gasto (mismo freno que WhatsApp).
  const { callMetaMcpTool } = await import('../src/ads/meta-mcp.js');
  await assert.rejects(
    callMetaMcpTool(h.accountId, null, { tool: 'ads_activate_entity', args: { entity_id: 'cmp_701' } }),
    /Publicar anuncios está apagado/,
  );

  // Con código 2FA válido (y publicar encendido) se aprueba y ejecuta ads_activate_entity en Meta Ads MCP
  const prevLaunch = config.ads.launchEnabled;
  config.ads.launchEnabled = true;
  let confirm;
  try {
    confirm = await ownerA('POST', `/api/copilot/actions/${pending.id}/confirm`, {
      seen_hash: pending.args_hash,
      code: await h.codeFor('admin@a.mx'),
    });
  } finally {
    config.ads.launchEnabled = prevLaunch;
  }
  assert.equal(confirm.statusCode, 200, confirm.body);
  assert.equal(confirm.json().status, 'done', confirm.body);
  assert.equal(recordedCalls.at(-1)?.tool, 'ads_activate_entity');
  assert.equal(recordedCalls.at(-1)?.args.entity_id, 'cmp_701');
});

t('sin presupuesto diario en Meta no se inventa uno: ni en la lista ni en el revisor', async () => {
  const camp = (budget: Record<string, unknown>) => ({
    id: 'cmp_sin', name: 'Presupuesto en el conjunto', status: 'ACTIVE', effective_status: 'ACTIVE', objective: 'OUTCOME_ENGAGEMENT', currency: 'MXN',
    created_time: new Date(Date.now() - 5 * 86400_000).toISOString(), insights: { data: [{ spend: '700', impressions: '5000', clicks: '90' }] }, ...budget,
  });
  const shown = async () => {
    assert.equal(await syncMetaMcpSnapshot(h.accountId), true);
    const draft = (await ownerA('GET', '/api/ads/whatsapp')).json().drafts.find((d: any) => d.platform_campaign_id === 'cmp_sin');
    const judged = (await ownerA('GET', '/api/ads/judge')).json().results.find((r: any) => r.draft_id === draft.id);
    return [draft.daily_budget, judged.daily_budget];
  };
  try {
    campaignsOverride = [camp({})]; // el presupuesto está en el conjunto de anuncios
    assert.deepEqual(await shown(), [null, null]);
    campaignsOverride = [camp({ daily_budget: '30000' })];
    assert.deepEqual(await shown(), [300, 300]);
    campaignsOverride = [camp({ lifetime_budget: '500000' })]; // total de la campaña: no es lo que gasta al día
    assert.deepEqual(await shown(), [null, null]);
    // Reanudarla sigue bajo el tope diario: cuenta el total que Meta sí dio (5,000 contra 1,000).
    const { setDraftRunning } = await import('../src/ads/whatsapp.js');
    const prevAds = { launchEnabled: config.ads.launchEnabled, maxDailyBudget: config.ads.maxDailyBudget };
    Object.assign(config.ads, { launchEnabled: true, maxDailyBudget: 1000 });
    try {
      await ownerA('PUT', '/api/ads/meta-mcp/settings', { allow_writes: true, allow_activate: true });
      const { id } = (await pool.query(`SELECT id FROM ad_whatsapp_drafts WHERE account_id = $1 AND platform_campaign_id = 'cmp_sin'`, [h.accountId])).rows[0];
      const before = recordedCalls.length;
      await assert.rejects(setDraftRunning(h.accountId, id, true), /\$5,000 MXN al día.*tope diario/);
      assert.equal(recordedCalls.length, before, 'nada llegó a Meta');
    } finally {
      Object.assign(config.ads, prevAds);
    }
    // Un borrador propio sí necesita su presupuesto.
    await assert.rejects(pool.query(`UPDATE ad_whatsapp_drafts SET status = 'draft' WHERE account_id = $1 AND platform_campaign_id = 'cmp_sin'`, [h.accountId]), /check constraint/);
  } finally {
    campaignsOverride = null;
    await pool.query(`DELETE FROM ad_connections WHERE account_id = $1 AND platform = 'meta_mcp'`, [h.accountId]);
  }
});

t('100% sin Zernio: sincroniza KPIs, campañas, alertas y el Auditor de campañas pausa automáticamente vía Meta Ads MCP', async () => {
  const prevZernio = process.env.ZERNIO_API_KEY;
  delete process.env.ZERNIO_API_KEY;
  try {
    // Confirmar que Zernio está completamente apagado en esta prueba.
    const ovBefore = (await ownerA('GET', '/api/ads')).json();
    assert.equal(ovBefore.enabled, false);

    // Sincronización directa de snapshot Meta Ads MCP → ad_connections/ad_accounts/ad_campaigns/ad_daily/ad_whatsapp_drafts
    const synced = await syncMetaMcpSnapshot(h.accountId);
    assert.equal(synced, true);
    // El revisor solo sigue la campaña de mensajes; la de ventas (sin chats de WhatsApp) no se juzga por costo por chat.
    const mirrored = (await pool.query(`SELECT platform_campaign_id FROM ad_whatsapp_drafts WHERE account_id = $1 ORDER BY 1`, [h.accountId])).rows.map((r) => r.platform_campaign_id);
    assert.deepEqual(mirrored, ['cmp_901']);

    const ov = (await ownerA('GET', '/api/ads')).json();
    assert.equal(ov.connections.length, 1);
    assert.equal(ov.connections[0].name, 'Meta Ads MCP');
    assert.equal(ov.connections[0].status, 'active');
    assert.equal(ov.spend.month.MXN, 900);
    assert.equal(ov.campaigns_total, 2);
    const camp901 = ov.campaigns.find((c: any) => c.name === 'Campaña WhatsApp Demo');
    assert.ok(camp901, 'la campaña sincronizada aparece en /api/ads');
    assert.equal(camp901.status, 'active');
    assert.equal(camp901.budget.amount, 300);
    assert.equal(camp901.ads, 2);
    assert.ok(ov.alerts.length >= 2, 'debe incluir alerta de campaña rechazada y error de pago de ads_get_errors');

    // El botón «Actualizar» (/api/ads/connections/:id/sync) y el cron horario (`queueDueAdSyncs` + `syncAdConnection`) funcionan sin Zernio.
    const connId = ov.connections[0].id;
    const manualSync = await ownerA('POST', `/api/ads/connections/${connId}/sync`);
    assert.equal(manualSync.statusCode, 200, manualSync.body);
    await pool.query(`UPDATE ad_connections SET synced_at = now() - interval '2 hours' WHERE id = $1`, [connId]);
    const queued = await queueDueAdSyncs();
    assert.ok(queued >= 1, 'queueDueAdSyncs programa conexiones meta_mcp sin Zernio');
    await syncAdConnection(connId);

    // Crear 2 conversaciones reales llegadas desde el anuncio ad_901 (gasto 900 MXN / 2 chats = 450 MXN/chat vs meta 100 MXN/chat).
    const bot = (await ownerA('POST', '/api/chatbots', { name: 'Bot Meta MCP', active: true })).json();
    const ch = (await ownerA('POST', '/api/channels', { type: 'whatsapp', name: 'WA Meta MCP', chatbot_id: bot.id, config: { instance: 'wa-meta-mcp' } })).json();
    for (let i = 1; i <= 2; i++) {
      const contact = (await pool.query(
        `INSERT INTO contacts (account_id, channel_id, external_id, phone, name) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [h.accountId, ch.id, `521550000000${i}@s.whatsapp.net`, `521550000000${i}`, `Lead ${i}`],
      )).rows[0];
      const conv = (await pool.query(
        `INSERT INTO conversations (account_id, channel_id, chatbot_id, contact_id) VALUES ($1, $2, $3, $4) RETURNING id`,
        [h.accountId, ch.id, bot.id, contact.id],
      )).rows[0];
      await pool.query(
        `INSERT INTO ad_referrals (account_id, conversation_id, contact_id, platform_ad_id, headline) VALUES ($1, $2, $3, $4, 'Promo DM 250')`,
        // Cada chat llegó por un anuncio distinto de la misma campaña: el revisor cuenta los dos.
        [h.accountId, conv.id, contact.id, i === 1 ? 'ad_901' : 'ad_903'],
      );
    }

    // Tope diario: encender una campaña que ya tiene en Meta más presupuesto que el tope no pasa (300 MXN/día vs. 200).
    const { callMetaMcpTool, previewMetaBudget } = await import('../src/ads/meta-mcp.js');
    const prevAds = { launchEnabled: config.ads.launchEnabled, maxDailyBudget: config.ads.maxDailyBudget };
    Object.assign(config.ads, { launchEnabled: true, maxDailyBudget: 200 });
    await ownerA('PUT', '/api/ads/meta-mcp/settings', { allow_writes: true, allow_activate: true });
    try {
      const before = recordedCalls.length;
      await assert.rejects(callMetaMcpTool(h.accountId, null, { tool: 'ads_activate_entity', args: { entity_id: 'cmp_901' } }), /\$300 MXN al día.*tope diario.*\$200 MXN/);
      await assert.rejects(callMetaMcpTool(h.accountId, null, { tool: 'ads_update_entity', args: { entity_id: 'cmp_901', daily_budget: 20001 } }), /tope diario/);
      await assert.rejects(callMetaMcpTool(h.accountId, null, { tool: 'ads_create_ad_set', args: { ad_account_id: 'act_123456', campaign_id: 'cmp_901', name: 'Caro', daily_budget: 90000 } }), /\$900 MXN/);
      // Tampoco con un presupuesto de relleno, por el id de uno de sus anuncios, ni acortando un presupuesto total.
      await assert.rejects(callMetaMcpTool(h.accountId, null, { tool: 'ads_activate_entity', args: { entity_id: 'cmp_901', budget: 1 } }), /\$300 MXN al día/);
      await assert.rejects(callMetaMcpTool(h.accountId, null, { tool: 'ads_activate_entity', args: { entity_id: 'ad_903' } }), /\$300 MXN al día/);
      await pool.query(`UPDATE ad_campaigns SET budget_type = 'lifetime', budget_amount = 3000 WHERE account_id = $1 AND platform_id = 'cmp_901'`, [h.accountId]);
      const ends = (days: number) => ({ entity_id: 'cmp_901', end_time: new Date(Date.now() + days * 86400_000 + 60_000).toISOString() });
      await assert.rejects(callMetaMcpTool(h.accountId, null, { tool: 'ads_update_entity', args: ends(2) }), /\$1,500 MXN al día/);
      assert.equal((await previewMetaBudget(h.accountId, 'ads_update_entity', ends(30), 'spend'))?.perDay, 100);
      await pool.query(`UPDATE ad_campaigns SET budget_type = 'daily', budget_amount = 300 WHERE account_id = $1 AND platform_id = 'cmp_901'`, [h.accountId]);
      // De lo que no está en la última actualización no se sabe el presupuesto: quien aprueba lo ve dicho.
      assert.deepEqual([(await previewMetaBudget(h.accountId, 'ads_activate_entity', { entity_id: 'adset_nuevo' }, 'spend'))?.unconfirmed, (await previewMetaBudget(h.accountId, 'ads_activate_entity', { entity_id: 'cmp_901' }, 'spend'))?.unconfirmed], [true, false]);
      assert.equal(recordedCalls.length, before, 'nada llegó a Meta');
      // Dentro del tope sí pasa, y pausar nunca se bloquea.
      await callMetaMcpTool(h.accountId, null, { tool: 'ads_update_entity', args: { entity_id: 'cmp_901', daily_budget: 20000 } });
      await callMetaMcpTool(h.accountId, null, { tool: 'ads_update_entity', args: { entity_id: 'cmp_901', status: 'PAUSED' } });
      assert.equal(recordedCalls.length, before + 2);
      const seen = await previewMetaBudget(h.accountId, 'ads_update_entity', { entity_id: 'cmp_901', daily_budget: 15000 }, 'spend');
      assert.deepEqual([seen?.problem, seen?.perDay, seen?.currency, seen?.cap], [null, 150, 'MXN', 200]);
    } finally {
      Object.assign(config.ads, prevAds);
    }

    // Configurar metas del Auditor con pausa automática encendida y correr revisión sin Zernio.
    const setJudge = await ownerA('PUT', '/api/ads/judge/settings', {
      enabled: true,
      auto_pause: true,
      target_cost_per_chat: 100,
      min_days: 3,
      min_impressions: 1000,
    });
    assert.equal(setJudge.statusCode, 200, setJudge.body);

    const callsBeforeJudge = recordedCalls.length;
    const judgeRun = await ownerA('POST', '/api/ads/judge/run');
    assert.equal(judgeRun.statusCode, 200, judgeRun.body);
    const jr = judgeRun.json();
    assert.equal(jr.ran, true);
    assert.equal(jr.judged, 1);
    assert.equal(jr.paused, 1, 'el Auditor debe pausar automáticamente vía Meta Ads MCP');

    // Verificar llamada real a Meta Ads MCP: ads_update_entity con status = PAUSED sobre cmp_901.
    const pauseCall = recordedCalls.slice(callsBeforeJudge).find((c) => c.tool === 'ads_update_entity');
    assert.ok(pauseCall, 'debió llamar ads_update_entity en Meta Ads MCP');
    assert.equal(pauseCall.args.entity_id, 'cmp_901');
    assert.equal(pauseCall.args.status, 'PAUSED');

    // El borrador espejo quedó pausado y registrado en ad_judgments; /mcp expone ver_revisor_campanas sin Zernio.
    assert.equal(jr.overview.results[0].status, 'paused');
    assert.equal(jr.overview.results[0].chats, 2);
    assert.equal(jr.overview.judgments[0].rule, 'chat_caro');
    assert.equal(jr.overview.judgments[0].action, 'paused');

    const mk = await ownerA('POST', '/api/mcp-keys', { name: 'Auditor MCP', areas: ['contenido'], days: 7, autonomy: 'read' });
    const mcpKey = mk.json().key;
    const mcpTools = (await h.app.inject({
      method: 'POST',
      url: '/mcp',
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${mcpKey}` },
    })).json().result.tools.map((x: any) => x.name);
    assert.ok(mcpTools.includes('ver_revisor_campanas'), 'ver_revisor_campanas debe estar disponible en /mcp sin Zernio');

    // Desconectar Meta Ads MCP limpia tanto meta_mcp_connections como el espejo en ad_connections.
    const disc = await ownerA('POST', '/api/ads/meta-mcp/disconnect');
    assert.equal(disc.statusCode, 200, disc.body);
    const afterDisc = (await ownerA('GET', '/api/ads')).json();
    assert.equal(afterDisc.connections.length, 0);
    assert.equal(afterDisc.campaigns_total, 0);
  } finally {
    if (prevZernio !== undefined) process.env.ZERNIO_API_KEY = prevZernio;
  }
});

