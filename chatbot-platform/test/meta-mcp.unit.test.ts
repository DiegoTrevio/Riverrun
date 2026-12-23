/**
 * Pruebas unitarias de Meta Ads MCP (sin base de datos):
 *  - Normalización y bloqueo SSRF de la URL del servidor MCP.
 *  - Parseo de respuestas JSON y `text/event-stream` (SSE).
 *  - Clasificación de riesgo y categoría sobre las herramientas oficiales de Meta Ads MCP (lectura, borrador, cambio, gasto y borrado).
 *  - Protección `PAUSED` por defecto al crear campañas, conjuntos y anuncios.
 *  - Extracción de cuentas publicitarias descubiertas.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeMetaMcpUrl, parseMcpResponseBody } from '../src/ads/meta-mcp-client.js';
import {
  buildMetaMcpAccountArgs, buildMetaMcpEntityQueryArgs, buildMetaMcpStatusArgs, categorizeMetaMcpTool,
  classifyMetaMcpTool, isMessagingCampaign, META_MCP_FULL_SCOPES, parseDiscoveredAdAccounts, sanitizeMetaMcpArgs,
} from '../src/ads/meta-mcp.js';
import { ownerOnly } from '../src/team/runner.js';

test('normalizeMetaMcpUrl: acepta solo el servidor oficial de Meta y rechaza cualquier otro', () => {
  assert.equal(normalizeMetaMcpUrl('https://mcp.facebook.com/ads/'), 'https://mcp.facebook.com/ads');
  assert.equal(normalizeMetaMcpUrl(''), 'https://mcp.facebook.com/ads');
  assert.throws(() => normalizeMetaMcpUrl('http://mcp.facebook.com/ads'), /servidor oficial/);
  assert.throws(() => normalizeMetaMcpUrl('https://127.0.0.1/ads'), /servidor oficial/);
  assert.throws(() => normalizeMetaMcpUrl('https://169.254.169.254/latest'), /servidor oficial/);
  // Nombres que resuelven a direcciones internas o servidores ajenos (se llevarían el token de Meta).
  assert.throws(() => normalizeMetaMcpUrl('https://127.0.0.1.nip.io/ads'), /servidor oficial/);
  assert.throws(() => normalizeMetaMcpUrl('https://[::ffff:127.0.0.1]/ads'), /servidor oficial/);
  assert.throws(() => normalizeMetaMcpUrl('https://atacante.example/ads'), /servidor oficial/);
  assert.throws(() => normalizeMetaMcpUrl('https://mcp.facebook.com.atacante.example/ads'), /servidor oficial/);
  assert.throws(() => normalizeMetaMcpUrl('https://mcp.facebook.com:8443/ads'), /servidor oficial/);
  assert.throws(() => normalizeMetaMcpUrl('https://user:pass@mcp.facebook.com/ads'), /credenciales/);
});

test('parseMcpResponseBody: soporta JSON directo y respuestas SSE multipaquete', () => {
  const json = parseMcpResponseBody('application/json', JSON.stringify({ jsonrpc: '2.0', id: 7, result: { ok: true } }), 7);
  assert.deepEqual(json.result, { ok: true });

  const sse = [
    'event: message',
    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":50}}',
    '',
    'event: message',
    'data: {"jsonrpc":"2.0","id":9,"result":{"content":[{"type":"text","text":"listo"}]}}',
    '',
  ].join('\n');
  const parsed = parseMcpResponseBody('text/event-stream; charset=utf-8', sse, 9);
  assert.equal(parsed.id, 9);
  assert.equal(parsed.result.content[0].text, 'listo');
});

test('classifyMetaMcpTool y categorizeMetaMcpTool: cubren todas las categorías y niveles de riesgo', () => {
  // Lecturas
  for (const name of [
    'ads_get_ad_accounts', 'ads_get_ad_entities', 'ads_get_opportunity_score', 'ads_insights_performance_trend',
    'ads_library_search', 'ads_get_ig_media', 'ads_get_ad_account_custom_audiences', 'ads_catalog_list_catalogs',
    'ads_catalog_get_diagnostics', 'ads_get_datasets', 'ads_pixel_event_read', 'ads_experiment_list_tests',
    'ads_get_errors', 'ads_get_help_article', 'ads_account_get_activity_logs',
  ]) {
    assert.equal(classifyMetaMcpTool({ name }), 'read', name);
  }
  // Borradores en pausa
  for (const name of ['ads_create_campaign', 'ads_create_ad_set', 'ads_create_ad', 'ads_create_creative', 'ads_create_upload_url']) {
    assert.equal(classifyMetaMcpTool({ name }, { name: 'Demo', status: 'PAUSED' }), 'draft', name);
  }
  // Si intentan crear directamente en ACTIVE → sube a spend (nunca bypass!)
  assert.equal(classifyMetaMcpTool({ name: 'ads_create_campaign' }, { name: 'Demo', status: 'ACTIVE' }), 'spend');
  // Edición de entidad: editar presupuesto/pausa = write; activar (en cualquier estructura) = spend
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', status: 'PAUSED' }), 'write');
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', status: 'ACTIVE' }), 'spend');
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', fields: { status: 'ACTIVE' } }), 'spend');
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', updates: { status: 'ACTIVE' } }), 'spend');
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', params: { status: 'ACTIVE' } }), 'spend');
  // Subir presupuesto o puja de una campaña que ya corre gasta: pide la misma aprobación que activar.
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', daily_budget: 1000000 }), 'spend');
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', fields: { lifetime_budget: '500000' } }), 'spend');
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', bid_amount: 900 }), 'spend');
  // Formas que antes se escapaban: `fields` como texto JSON y `configured_status`.
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', fields: '{"status":"ACTIVE"}' }), 'spend');
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', configured_status: 'ACTIVE' }), 'spend');
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', fields: '{"daily_budget":99999}' }), 'spend');
  // Cambiar solo el nombre sigue siendo un cambio normal; un borrador con presupuesto sigue naciendo en pausa.
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', name: 'Nuevo nombre' }), 'write');
  assert.equal(classifyMetaMcpTool({ name: 'ads_create_campaign' }, { name: 'Demo', status: 'PAUSED', daily_budget: 30000 }), 'draft');
  // Activación y boost = spend
  // Mover fechas acorta un presupuesto total; «destructiva» no quita los frenos de gasto; lo que no se puede leer se trata como gasto.
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', end_time: '2027-01-01' }), 'spend');
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity', annotations: { destructiveHint: true } }, { entity_id: '1', daily_budget: 100 }), 'spend');
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity', annotations: { destructiveHint: true } }, { entity_id: '1', name: 'x' }), 'delete');
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', fields: `{"status":"ACTIVE","x":"${'a'.repeat(21_000)}"}` }), 'spend');
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', fields: [{ name: 'status', value: 'ACTIVE' }] }), 'spend');
  assert.equal(classifyMetaMcpTool({ name: 'ads_activate_entity' }, { entity_id: '1' }), 'spend');
  assert.equal(classifyMetaMcpTool({ name: 'ads_boost_ig_post' }, { media_id: '1' }), 'spend');
  // Borrados y carga de clientes = delete
  for (const name of ['ads_delete_custom_audience', 'ads_catalog_delete_product', 'ads_pixel_event_delete', 'ads_update_custom_audience_users']) {
    assert.equal(classifyMetaMcpTool({ name }), 'delete', name);
  }
  // Herramienta nueva desconocida: segura por defecto (write)
  assert.equal(classifyMetaMcpTool({ name: 'ads_future_mutation' }), 'write');
  assert.equal(classifyMetaMcpTool({ name: 'ads_future_info', annotations: { readOnlyHint: true } }), 'read');

  // Categorías
  assert.equal(categorizeMetaMcpTool('ads_insights_anomaly_signal'), 'reportes');
  assert.equal(categorizeMetaMcpTool('ads_get_ad_accounts'), 'cuentas');
  assert.equal(categorizeMetaMcpTool('ads_create_campaign'), 'campanas');
  assert.equal(categorizeMetaMcpTool('ads_library_search'), 'creativos');
  assert.equal(categorizeMetaMcpTool('ads_create_custom_audience'), 'audiencias');
  assert.equal(categorizeMetaMcpTool('ads_catalog_product_create'), 'catalogos');
  assert.equal(categorizeMetaMcpTool('ads_get_dataset_quality'), 'pixeles');
  assert.equal(categorizeMetaMcpTool('ads_experiment_abtest_create_test'), 'experimentos');
  assert.equal(categorizeMetaMcpTool('ads_get_errors'), 'diagnostico');
});

test('isMessagingCampaign: el revisor solo sigue por objetivo las campañas de mensajes', () => {
  for (const g of ['OUTCOME_ENGAGEMENT', 'MESSAGES', 'outcome_engagement', 'WHATSAPP_MESSAGES']) assert.equal(isMessagingCampaign(g), true, g);
  for (const g of ['OUTCOME_SALES', 'OUTCOME_TRAFFIC', 'OUTCOME_AWARENESS', 'OUTCOME_LEADS', 'OUTCOME_APP_PROMOTION', '', null]) {
    assert.equal(isMessagingCampaign(g), false, String(g));
  }
});

test('sanitizeMetaMcpArgs y ownerOnly: creaciones en borrador nacen PAUSED y gasto/edición siempre pasan por el dueño', () => {
  assert.equal(sanitizeMetaMcpArgs('ads_create_campaign', { name: 'Promo' }, 'draft').status, 'PAUSED');
  assert.equal(sanitizeMetaMcpArgs('ads_create_ad_set', { name: 'Set 1' }, 'draft').status, 'PAUSED');
  assert.equal(sanitizeMetaMcpArgs('ads_create_ad', { name: 'Ad 1' }, 'draft').status, 'PAUSED');

  assert.equal(ownerOnly('meta_mcp_ejecutar', { herramienta: 'ads_create_campaign', argumentos: { name: 'X' } }), false);
  assert.equal(ownerOnly('meta_mcp_ejecutar', { herramienta: 'ads_create_campaign', argumentos: { name: 'X', status: 'ACTIVE' } }), true);
  assert.equal(ownerOnly('meta_mcp_ejecutar', { herramienta: 'ads_update_entity', argumentos: { entity_id: '1', daily_budget: 5000 } }), true);
  assert.equal(ownerOnly('meta_mcp_ejecutar', { herramienta: 'ads_activate_entity', argumentos: { entity_id: '1' } }), true);
  assert.equal(ownerOnly('meta_mcp_ejecutar', { herramienta: 'ads_delete_custom_audience', argumentos: { audience_id: '1' } }), true);
});

test('parseDiscoveredAdAccounts: normaliza cuentas con id, ad_account_id, account_id, texto JSON y filtra no consultables', () => {
  const out = parseDiscoveredAdAccounts({
    text: JSON.stringify({
      data: [
        { id: 'act_111', name: 'Tienda MX', currency: 'MXN', account_status: 1 },
        { ad_account_id: '222', account_name: 'Tienda US', currency: 'USD', is_ads_mcp_enabled: true, is_queryable: true },
        { ad_account_id: '333', name: 'No habilitada', is_ads_mcp_enabled: false },
        { account_id: '444', name: 'No consultable', is_queryable: false },
        { id: 'act_111', name: 'Duplicada' },
      ],
    }),
  });
  assert.deepEqual(out, [
    { id: 'act_111', name: 'Tienda MX', currency: 'MXN', status: '1' },
    { id: 'act_222', name: 'Tienda US', currency: 'USD', status: 'active' },
  ]);
});

test('constructores guiados por inputSchema: solo emiten parámetros válidos del servidor Meta Ads MCP real', () => {
  // Esquema estilo Meta real: level enum mayúsculas, ad_account_id numérico, time_range (sin entity_type ni date_preset)
  const realEntitiesTool = {
    inputSchema: {
      type: 'object',
      properties: {
        ad_account_id: { type: 'string', description: 'Numeric ad account ID without act_ prefix' },
        level: { type: 'string', enum: ['CAMPAIGN', 'ADSET', 'AD'] },
        time_range: { type: 'object' },
        limit: { type: 'number' },
      },
      required: ['ad_account_id', 'level'],
    },
  };
  assert.deepEqual(
    buildMetaMcpEntityQueryArgs(realEntitiesTool, { adAccountId: 'act_123456', level: 'campaign', from: '2026-11-22', until: '2026-12-22', limit: 100 }),
    { ad_account_id: '123456', level: 'CAMPAIGN', time_range: { since: '2026-11-22', until: '2026-12-22' }, limit: 100 },
  );

  // Esquema con updates anidado (sin status en raíz ni entity_type)
  const updateWithNested = {
    name: 'ads_update_entity',
    inputSchema: {
      type: 'object',
      properties: {
        entity_id: { type: 'string' },
        updates: { type: 'object' },
      },
      required: ['entity_id', 'updates'],
    },
  };
  assert.deepEqual(
    buildMetaMcpStatusArgs(updateWithNested, { entityId: 'cmp_901', entityType: 'campaign', adAccountId: 'act_123456', status: 'PAUSED' }),
    { entity_id: 'cmp_901', updates: { status: 'PAUSED' } },
  );

  // Account args con date_preset solamente
  assert.deepEqual(
    buildMetaMcpAccountArgs({ inputSchema: { properties: { account_id: { type: 'string' }, date_preset: { type: 'string', enum: ['LAST_30D', 'LAST_7D'] } } } }, {
      adAccountId: 'act_999', from: '2026-11-22', until: '2026-12-22',
    }),
    { account_id: 'act_999', date_preset: 'LAST_30D' },
  );

  // Scopes OAuth oficiales: exactamente los 7 scopes estándar sin permisos extra de Branded Content
  assert.deepEqual([...META_MCP_FULL_SCOPES], [
    'ads_mcp_management', 'ads_read', 'ads_management', 'catalog_management', 'business_management', 'pages_show_list', 'instagram_basic',
  ]);
});
