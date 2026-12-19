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
  categorizeMetaMcpTool, classifyMetaMcpTool, parseDiscoveredAdAccounts, sanitizeMetaMcpArgs,
} from '../src/ads/meta-mcp.js';
import { ownerOnly } from '../src/team/runner.js';

test('normalizeMetaMcpUrl: acepta el servidor oficial HTTPS y rechaza URLs inseguras o privadas', () => {
  assert.equal(normalizeMetaMcpUrl('https://mcp.facebook.com/ads/'), 'https://mcp.facebook.com/ads');
  assert.equal(normalizeMetaMcpUrl(''), 'https://mcp.facebook.com/ads');
  assert.throws(() => normalizeMetaMcpUrl('http://mcp.facebook.com/ads'), /HTTPS/);
  assert.throws(() => normalizeMetaMcpUrl('https://127.0.0.1/ads'), /locales o privadas/);
  assert.throws(() => normalizeMetaMcpUrl('https://169.254.169.254/latest'), /locales o privadas/);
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
  // Edición de entidad: editar presupuesto/pausa = write; activar = spend
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', status: 'PAUSED' }), 'write');
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', status: 'ACTIVE' }), 'spend');
  assert.equal(classifyMetaMcpTool({ name: 'ads_update_entity' }, { entity_id: '1', fields: { status: 'ACTIVE' } }), 'spend');
  // Activación y boost = spend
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

test('parseDiscoveredAdAccounts: normaliza cuentas con o sin prefijo act_', () => {
  const out = parseDiscoveredAdAccounts({
    structured: {
      data: [
        { id: 'act_111', name: 'Tienda MX', currency: 'MXN', account_status: 1 },
        { account_id: '222', business_name: 'Tienda US', currency: 'USD', status: 'ACTIVE' },
        { id: 'act_111', name: 'Duplicada' },
      ],
    },
  });
  assert.deepEqual(out, [
    { id: 'act_111', name: 'Tienda MX', currency: 'MXN', status: '1' },
    { id: 'act_222', name: 'Tienda US', currency: 'USD', status: 'ACTIVE' },
  ]);
});
