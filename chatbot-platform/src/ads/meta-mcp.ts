/**
 * Integración nativa con el servidor oficial de Meta Ads MCP (https://mcp.facebook.com/ads).
 *
 * Permite conectar cada negocio con Meta Ads MCP mediante:
 * 1. OAuth 2.0 (Facebook Login for Business con la app META_APP_ID / META_APP_SECRET de la instalación), o
 * 2. Access Token directo (User Access Token o Employee System User Token con `ads_mcp_management`).
 *
 * Descubre dinámicamente todas las herramientas disponibles en la cuenta (94+ herramientas oficiales de Meta:
 * reportes, cuentas, campañas, conjuntos, anuncios, creativos, audiencias, catálogos, píxeles, experimentos A/B y
 * diagnóstico), las clasifica por categoría y riesgo real, aplica compuertas de seguridad (`allow_writes`,
 * `allow_activate`, creación pausada por defecto y confirmación humana para gasto/borrado) y permite subir piezas
 * de Riverrun (`creative_assets`) directo a Meta (`adimages`/`advideos`) para completar flujos de punta a punta.
 */
import { assertFaithful } from '../creative/fidelity.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { HttpError } from '../access.js';
import { ATTACHMENT_MAX_BYTES, attachmentAbsolutePath } from '../attachments.js';
import { metaConnectEnabled } from '../channels/meta-connect.js';
import { config } from '../config.js';
import { query, queryOne } from '../db.js';
import { logEvent } from '../logs.js';
import { decryptSecret, encryptSecret } from '../secret.js';
import { AD_WINDOW_DAYS, queueAdSync, recordAdEvent, toAlert, writeSnapshot, type AdSnapshot } from './ads.js';
import { clearMetaMcpSession, fetchMetaMcpTools, invokeMetaMcpTool, MetaMcpError, normalizeMetaMcpUrl, type RemoteMcpTool } from './meta-mcp-client.js';
import { adsLaunchSettings } from './launch-settings.js';
import { durationDays, embeddedJson, overCapReason, type RequestedBudget, requestedBudgets, scheduleOf, SPEND_WORDS, withPairs, ZERO_DECIMAL_CURRENCIES } from './meta-mcp-budget.js';
import { AD_VIDEO_MAX_BYTES } from './whatsapp.js';

export const META_MCP_NONCE_COOKIE = 'meta_mcp_nonce';
const OAUTH_SESSION_MINUTES = 30;
const nonceHash = (nonce: string) => crypto.createHash('sha256').update(nonce).digest('hex');

/** Permisos oficiales del servidor Meta Ads MCP (docs.facebook.com/documentation/mcp/ads-mcp-server). */
export const META_MCP_FULL_SCOPES = [
  'ads_mcp_management',
  'ads_read',
  'ads_management',
  'catalog_management',
  'business_management',
  'pages_show_list',
  'instagram_basic',
] as const;

export const META_MCP_READ_SCOPES = [
  'ads_mcp_management',
  'ads_read',
  'business_management',
  'pages_show_list',
  'instagram_basic',
] as const;

export const META_MCP_CATEGORIES = [
  'reportes', 'cuentas', 'campanas', 'creativos', 'audiencias', 'catalogos', 'pixeles', 'experimentos', 'diagnostico',
] as const;
export type MetaMcpCategory = (typeof META_MCP_CATEGORIES)[number];

export const META_MCP_CATEGORY_LABELS: Record<MetaMcpCategory, string> = {
  reportes: 'Reportes e insights',
  cuentas: 'Cuentas y páginas',
  campanas: 'Campañas, conjuntos y anuncios',
  creativos: 'Creativos, medios e Instagram',
  audiencias: 'Audiencias personalizadas',
  catalogos: 'Catálogos y productos',
  pixeles: 'Píxeles, datasets y conversiones',
  experimentos: 'Pruebas A/B y lift',
  diagnostico: 'Diagnóstico y ayuda',
};

/**
 * Niveles de riesgo de una herramienta de Meta Ads MCP:
 * - `read`: solo lectura (no modifica nada en Meta).
 * - `draft`: crea entidades nuevas en pausa (campaña, conjunto, anuncio, creativo, upload url); no inicia gasto.
 * - `write`: modifica entidades existentes, audiencias, catálogos, píxeles o experimentos (siempre pide confirmación).
 * - `spend`: activa entrega/gasto real (`ads_activate_entity`, `ads_boost_ig_post`, o activar vía `ads_update_entity`).
 * - `delete`: borra permanentemente objetos o sube listas de clientes con hash (`*_delete*`, `ads_update_custom_audience_users`).
 */
export type MetaMcpRisk = 'read' | 'draft' | 'write' | 'spend' | 'delete';

export interface DiscoveredMetaTool extends RemoteMcpTool {
  category: MetaMcpCategory;
  risk: MetaMcpRisk;
}

export interface DiscoveredAdAccount {
  id: string;
  name: string;
  currency: string;
  status: string;
}

interface ConnectionRow {
  account_id: string;
  server_url: string;
  auth_mode: 'oauth' | 'token';
  access_token_enc: string;
  token_expires_at: string | null;
  scopes: string[];
  default_ad_account_id: string;
  ad_accounts: DiscoveredAdAccount[];
  tools_cache: DiscoveredMetaTool[];
  tools_synced_at: string | null;
  allow_writes: boolean;
  allow_activate: boolean;
  status: 'active' | 'error' | 'expired';
  last_error: string;
  connected_by: string | null;
  created_at: string;
  updated_at: string;
}

const SPEND_TOOLS = new Set([
  'ads_activate_entity',
  'ads_boost_ig_post',
]);

const DELETE_OR_SENSITIVE_TOOLS = new Set([
  'ads_delete_custom_audience',
  'ads_catalog_delete_video_template',
  'ads_catalog_delete_product',
  'ads_catalog_product_set_delete',
  'ads_catalog_product_feed_delete',
  'ads_catalog_product_feed_delete_rule',
  'ads_pixel_event_delete',
  'ads_pixel_parameter_delete',
  'ads_update_custom_audience_users',
]);

const DRAFT_CREATE_TOOLS = new Set([
  'ads_create_campaign',
  'ads_create_ad_set',
  'ads_create_ad',
  'ads_create_creative',
  'ads_create_upload_url',
]);

const EXPLICIT_READ_TOOLS = new Set([
  'ads_get_ad_entities',
  'ads_get_opportunity_score',
  'ads_insights_advertiser_context',
  'ads_insights_anomaly_signal',
  'ads_insights_auction_ranking_benchmarks',
  'ads_insights_industry_benchmark',
  'ads_insights_performance_trend',
  'ads_get_ad_accounts',
  'ads_get_ad_account_pages',
  'ads_get_pages_for_business',
  'ads_get_user_pages',
  'ads_get_field_context',
  'ads_get_creatives',
  'ads_get_creative_ads',
  'ads_get_ad_images',
  'ads_get_ad_videos',
  'ads_get_ad_preview',
  'ads_library_search',
  'ads_get_ig_accounts',
  'ads_get_ig_media',
  'ads_get_ad_account_custom_audiences',
  'ads_get_custom_audience',
  'ads_get_custom_audience_adsets',
  'ads_catalog_list_catalogs',
  'ads_catalog_list_dpa_eligible_catalogs',
  'ads_catalog_get_suggested_filter',
  'ads_catalog_list_guidance',
  'ads_catalog_list_video_template_assets',
  'ads_catalog_list_video_templates',
  'ads_catalog_get_diagnostics',
  'ads_catalog_get_dynamic_ads_health',
  'ads_catalog_get_data_sources',
  'ads_catalog_list_products',
  'ads_catalog_list_product_sets',
  'ads_catalog_list_product_feeds',
  'ads_catalog_get_product_feed_upload_sessions',
  'ads_catalog_get_feed_rules',
  'ads_catalog_event_source_get',
  'ads_catalog_event_source_get_catalogs',
  'ads_catalog_event_source_get_health',
  'ads_catalog_event_source_get_recommendations',
  'ads_get_datasets',
  'ads_get_dataset_details',
  'ads_get_dataset_stats',
  'ads_get_dataset_quality',
  'ads_pixel_event_read',
  'ads_pixel_parameter_read',
  'ads_get_customconversions',
  'ads_get_errors',
  'ads_get_help_article',
  'ads_experiment_list_tests',
  'ads_experiment_check_eligibility',
  'ads_experiment_abtest_get_test',
  'ads_experiment_lift_get_test',
  'ads_account_get_activity_logs',
]);

/** Clasifica una herramienta de Meta Ads MCP en su categoría funcional para búsqueda y navegación. */
export function categorizeMetaMcpTool(name: string): MetaMcpCategory {
  const n = name.toLowerCase();
  if (n.includes('catalog') || n === 'ads_create_upload_url') return 'catalogos';
  if (n.includes('audience')) return 'audiencias';
  if (n.includes('pixel') || n.includes('dataset') || n.includes('customconversion')) return 'pixeles';
  if (n.includes('experiment') || n.includes('abtest') || n.includes('lift')) return 'experimentos';
  if (n.includes('creative') || n.includes('image') || n.includes('video') || n.includes('preview') || n.includes('library') || n.includes('_ig_')) return 'creativos';
  if (n.includes('insights') || n.includes('opportunity_score') || n.includes('activity_log')) return 'reportes';
  if (n.includes('error') || n.includes('help_article')) return 'diagnostico';
  if (n.includes('ad_accounts') || n.includes('pages') || n.includes('field_context')) return 'cuentas';
  if (n.includes('campaign') || n.includes('ad_set') || n.includes('adset') || n.includes('_ad') || n.includes('entity')) return 'campanas';
  return 'diagnostico';
}

/** Claves que cambian cuánto se gasta (presupuesto, puja, tope de gasto). */
const BUDGET_KEY = /budget|bid_amount|bid_cap|bid_constraints|spend_cap|bid_strategy/i;
/** Claves de estado: `status`, `configured_status`, `effective_status`… */
const STATUS_KEY = /(?:^|_)status$/i;

/**
 * Busca en los argumentos (a cualquier profundidad, también dentro de JSON escrito como texto) si la llamada activa algo
 * o cambia presupuesto/puja. Así no se escapa un `fields` mandado como cadena ni un `configured_status`.
 */
export function scanSpendSignals(args: unknown): { activating: boolean; budgetChange: boolean } {
  const out = { activating: false, budgetChange: false };
  const suspicious = () => { out.activating = true; out.budgetChange = true; };
  const visit = (value: unknown, key: string, depth: number) => {
    if (value === null || value === undefined) return;
    // Más hondo de lo que se revisa: si habla de gasto, se trata como gasto.
    if (depth > 6) { if (SPEND_WORDS.test(JSON.stringify(value))) suspicious(); return; }
    if (typeof value === 'string') {
      const t = value.trim();
      if (key && STATUS_KEY.test(key) && t.toUpperCase() === 'ACTIVE') out.activating = true;
      const json = embeddedJson(t, depth);
      if (json === 'unreadable') suspicious();
      else if (json) visit(json.value, key, depth + 1);
      if (key && BUDGET_KEY.test(key) && t !== '') out.budgetChange = true;
      return;
    }
    if (typeof value === 'number') {
      if (key && BUDGET_KEY.test(key)) out.budgetChange = true;
      return;
    }
    if (Array.isArray(value)) { for (const v of value) visit(v, key, depth + 1); return; }
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(withPairs(value as Record<string, unknown>))) {
        if (BUDGET_KEY.test(k) && v !== null && v !== undefined && typeof v !== 'object') out.budgetChange = true;
        visit(v, k, depth + 1);
      }
    }
  };
  visit(args, '', 0);
  return out;
}

/**
 * Clasifica el riesgo efectivo de una herramienta de Meta Ads MCP tomando en cuenta el nombre,
 * las anotaciones del servidor MCP y (opcionalmente) los argumentos de la llamada concreta.
 */
export function classifyMetaMcpTool(
  tool: Pick<RemoteMcpTool, 'name' | 'annotations'>,
  args?: Record<string, unknown>,
): MetaMcpRisk {
  const n = tool.name.toLowerCase();
  const { activating, budgetChange } = scanSpendSignals(args);

  if (DELETE_OR_SENSITIVE_TOOLS.has(n) || /(?:^|_)delete(?:_|$)|(?:^|_)remove(?:_|$)/.test(n) ) {
    return 'delete';
  }
  // Subir un presupuesto o una puja en una campaña que ya corre gasta igual que activarla; mover sus fechas también
  // (acortar un presupuesto total lo gasta en menos días). Va antes de «destructiva»: esa marca no quita el tope.
  if (SPEND_TOOLS.has(n) || (n === 'ads_update_entity' && (activating || budgetChange || scheduleOf(args) !== null)) || (DRAFT_CREATE_TOOLS.has(n) && activating)) {
    return 'spend';
  }
  if (tool.annotations?.destructiveHint === true) return 'delete';
  if (DRAFT_CREATE_TOOLS.has(n)) return 'draft';

  const looksWrite = /(?:^|_)(create|update|edit|activate|boost|connect|disconnect|set|publish|launch|pause|resume)(?:_|$)/.test(n);
  if (EXPLICIT_READ_TOOLS.has(n)) return 'read';
  if (!looksWrite && (tool.annotations?.readOnlyHint === true || /^(ads_get_|ads_insights_|ads_library_|ads_account_get_|ads_catalog_(?:list|get)_|ads_experiment_(?:list|check)_)/.test(n) || /_(?:get|list|read|search)(?:_|$)/.test(n))) {
    return 'read';
  }
  return 'write';
}

/** En creaciones de campaña/conjunto/anuncio, garantiza que si no se pidió activar explícitamente siempre nazcan en PAUSED. */
export function sanitizeMetaMcpArgs(toolName: string, rawArgs: Record<string, unknown>, risk: MetaMcpRisk): Record<string, unknown> {
  const out: Record<string, unknown> = { ...rawArgs };
  const n = toolName.toLowerCase();
  if (risk === 'draft' && (n === 'ads_create_campaign' || n === 'ads_create_ad_set' || n === 'ads_create_ad')) {
    if (!out.status) out.status = 'PAUSED';
  }
  return out;
}

export const metaMcpEnabled = () => config.metaAdsMcp.enabled;
export const metaMcpRedirectUrl = () => `${config.publicBaseUrl}/meta/ads-mcp/callback`;
const graphBase = () => `${config.metaGraphUrl}/${config.meta.graphVersion}`;

function mapMcpErr(e: unknown): never {
  if (e instanceof HttpError) throw e;
  if (e instanceof MetaMcpError) throw new HttpError(e.status, e.message);
  throw new HttpError(502, `Error al comunicar con Meta Ads MCP: ${String((e as any)?.message ?? e).slice(0, 220)}`);
}

async function getConnection(accountId: string): Promise<ConnectionRow | null> {
  return queryOne<ConnectionRow>(`SELECT * FROM meta_mcp_connections WHERE account_id = $1`, [accountId]);
}

function decryptToken(row: ConnectionRow): string {
  const token = decryptSecret(row.access_token_enc);
  if (!token) throw new HttpError(409, 'No se pudo descifrar el token de Meta Ads MCP; vuelve a conectarlo en Anuncios.');
  return token;
}

/** Intenta extraer cuentas publicitarias (`act_…`) del resultado JSON de `ads_get_ad_accounts`. */
export function parseDiscoveredAdAccounts(result: { structured?: unknown; text?: string }): DiscoveredAdAccount[] {
  let root: any = result.structured;
  if (root === undefined && result.text) {
    try { root = JSON.parse(result.text); } catch { root = undefined; }
  }
  const rawList: any[] = Array.isArray(root)
    ? root
    : Array.isArray(root?.data) ? root.data
    : Array.isArray(root?.ad_accounts) ? root.ad_accounts
    : Array.isArray(root?.accounts) ? root.accounts
    : [];
  const out: DiscoveredAdAccount[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    if (item.is_ads_mcp_enabled === false || item.is_queryable === false) continue;
    const rawId = String(item.id ?? item.ad_account_id ?? item.account_id ?? '').trim();
    if (!rawId) continue;
    const id = rawId.startsWith('act_') ? rawId : /^\d+$/.test(rawId) ? `act_${rawId}` : rawId;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: String(item.name ?? item.account_name ?? item.business_name ?? id).slice(0, 120),
      currency: String(item.currency ?? '').slice(0, 8),
      status: String(item.account_status ?? item.status ?? 'active').slice(0, 40),
    });
  }
  return out;
}

function enrichTools(raw: RemoteMcpTool[]): DiscoveredMetaTool[] {
  return raw.map((t) => ({
    ...t,
    category: categorizeMetaMcpTool(t.name),
    risk: classifyMetaMcpTool(t),
  }));
}

async function discoverFromServer(serverUrl: string, token: string): Promise<{ tools: DiscoveredMetaTool[]; adAccounts: DiscoveredAdAccount[] }> {
  const rawTools = await fetchMetaMcpTools(serverUrl, token);
  const tools = enrichTools(rawTools);
  let adAccounts: DiscoveredAdAccount[] = [];
  if (tools.some((t) => t.name === 'ads_get_ad_accounts')) {
    try {
      const r = await invokeMetaMcpTool(serverUrl, token, 'ads_get_ad_accounts', {});
      if (!r.isError) adAccounts = parseDiscoveredAdAccounts(r);
    } catch { /* no bloquear si el listado de cuentas tarda o requiere parámetro */ }
  }
  return { tools, adAccounts };
}

/* ------------------------------ Conexión (Token y OAuth) ------------------------------ */

export async function connectMetaMcpToken(accountId: string, userId: string | null, input: {
  access_token: string;
  server_url?: string;
  default_ad_account_id?: string;
  allow_writes?: boolean;
  allow_activate?: boolean;
}) {
  if (!metaMcpEnabled()) throw new HttpError(400, 'Meta Ads MCP está apagado en esta instalación.');
  const token = input.access_token.trim();
  if (token.length < 16 || token.length > 4096) throw new HttpError(400, 'El token de Meta no tiene un formato válido.');
  const serverUrl = normalizeMetaMcpUrl(input.server_url);
  let discovered: { tools: DiscoveredMetaTool[]; adAccounts: DiscoveredAdAccount[] };
  try {
    discovered = await discoverFromServer(serverUrl, token);
  } catch (e) {
    mapMcpErr(e);
  }
  const existing = await getConnection(accountId);
  const defaultAct = normalizeAdAccountId(input.default_ad_account_id)
    || existing?.default_ad_account_id
    || (discovered.adAccounts.length === 1 ? discovered.adAccounts[0].id : '');
  const allowWrites = input.allow_writes ?? existing?.allow_writes ?? false;
  const allowActivate = allowWrites ? (input.allow_activate ?? existing?.allow_activate ?? false) : false;

  await query(
    `INSERT INTO meta_mcp_connections (
       account_id, server_url, auth_mode, access_token_enc, scopes, default_ad_account_id,
       ad_accounts, tools_cache, tools_synced_at, allow_writes, allow_activate, status, last_error, connected_by, updated_at
     ) VALUES ($1, $2, 'token', $3, $4, $5, $6::jsonb, $7::jsonb, now(), $8, $9, 'active', '', $10, now())
     ON CONFLICT (account_id) DO UPDATE SET
       server_url = EXCLUDED.server_url, auth_mode = 'token', access_token_enc = EXCLUDED.access_token_enc,
       token_expires_at = NULL, default_ad_account_id = EXCLUDED.default_ad_account_id,
       ad_accounts = EXCLUDED.ad_accounts, tools_cache = EXCLUDED.tools_cache, tools_synced_at = now(),
       allow_writes = EXCLUDED.allow_writes, allow_activate = EXCLUDED.allow_activate,
       status = 'active', last_error = '', connected_by = EXCLUDED.connected_by, updated_at = now()`,
    [accountId, serverUrl, encryptSecret(token), [], defaultAct, JSON.stringify(discovered.adAccounts), JSON.stringify(discovered.tools), allowWrites, allowActivate, userId],
  );
  await logEvent({ level: 'info', source: 'channel', message: `Meta Ads MCP conectado por token (${discovered.tools.length} herramientas descubiertas)`, accountId }).catch(() => undefined);
  await syncMetaMcpSnapshot(accountId).catch(() => false);
  return metaMcpOverview(accountId);
}

/** Inicia el flujo OAuth 2.0 oficial de Meta (Facebook Login for Business) para el servidor Meta Ads MCP. */
export async function startMetaMcpOAuth(accountId: string, userId: string, o: { read_only?: boolean; server_url?: string } = {}): Promise<{ url: string; nonce: string }> {
  if (!metaMcpEnabled()) throw new HttpError(400, 'Meta Ads MCP está apagado en esta instalación.');
  if (!metaConnectEnabled()) throw new HttpError(400, 'La app de Meta no está configurada en esta instalación (faltan META_APP_ID y META_APP_SECRET). Puedes conectar con un Access Token directo.');
  if (!config.publicBaseUrl.startsWith('https://')) throw new HttpError(400, 'Meta exige HTTPS para OAuth: define PUBLIC_BASE_URL con tu dominio (https://...) o conecta con un Access Token directo.');
  const serverUrl = normalizeMetaMcpUrl(o.server_url);
  await query(`DELETE FROM meta_mcp_oauth_sessions WHERE expires_at < now()`);
  const state = crypto.randomBytes(24).toString('base64url');
  const nonce = crypto.randomBytes(24).toString('base64url');
  await query(
    `INSERT INTO meta_mcp_oauth_sessions (account_id, state, nonce_hash, read_only, server_url, created_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7))`,
    [accountId, state, nonceHash(nonce), !!o.read_only, serverUrl, userId, OAUTH_SESSION_MINUTES],
  );
  const scopes = o.read_only ? META_MCP_READ_SCOPES : META_MCP_FULL_SCOPES;
  const q = new URLSearchParams({
    client_id: config.meta.appId,
    redirect_uri: metaMcpRedirectUrl(),
    state,
    response_type: 'code',
    scope: scopes.join(','),
  });
  return { url: `${config.meta.dialogUrl}/${config.meta.graphVersion}/dialog/oauth?${q}`, nonce };
}

export type MetaMcpOAuthCode = 'ok' | 'cancelado' | 'navegador' | 'vencido' | 'fallo';

async function graphJson<T = any>(path: string, params: Record<string, string>): Promise<T> {
  const url = new URL(`${graphBase()}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(30_000) });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || data?.error) {
    throw new Error(`Meta ${path} → ${res.status}: ${data?.error?.message ?? 'error'}`);
  }
  return data as T;
}

/** Completa el retorno de Facebook OAuth, obtiene token de larga duración, descubre herramientas y guarda la conexión. */
export async function finishMetaMcpOAuth(state: string, code: string, nonce: string): Promise<{ code: MetaMcpOAuthCode; accountId?: string }> {
  if (!nonce) return { code: 'navegador' };
  const session = await queryOne<{ id: string; account_id: string; read_only: boolean; server_url: string; created_by: string | null }>(
    `UPDATE meta_mcp_oauth_sessions SET state = NULL WHERE state = $1 AND nonce_hash = $2 AND expires_at > now()
     RETURNING id, account_id, read_only, server_url, created_by`,
    [state, nonceHash(nonce)],
  );
  if (!session) return { code: 'vencido' };
  try {
    const short = await graphJson<{ access_token: string; expires_in?: number }>('oauth/access_token', {
      client_id: config.meta.appId,
      client_secret: config.meta.appSecret,
      redirect_uri: metaMcpRedirectUrl(),
      code,
    });
    let token = short.access_token;
    let expiresIn = Number(short.expires_in ?? 0);
    try {
      const long = await graphJson<{ access_token?: string; expires_in?: number }>('oauth/access_token', {
        grant_type: 'fb_exchange_token',
        client_id: config.meta.appId,
        client_secret: config.meta.appSecret,
        fb_exchange_token: short.access_token,
      });
      if (long?.access_token) {
        token = long.access_token;
        expiresIn = Number(long.expires_in ?? expiresIn);
      }
    } catch { /* si el token ya es de larga duración, conservarlo */ }
    const expiresAt = expiresIn > 0 ? new Date(Date.now() + expiresIn * 1000) : null;
    const discovered = await discoverFromServer(session.server_url, token);
    const scopes = session.read_only ? [...META_MCP_READ_SCOPES] : [...META_MCP_FULL_SCOPES];
    const defaultAct = discovered.adAccounts.length === 1 ? discovered.adAccounts[0].id : '';
    await query(
      `INSERT INTO meta_mcp_connections (
         account_id, server_url, auth_mode, access_token_enc, token_expires_at, scopes, default_ad_account_id,
         ad_accounts, tools_cache, tools_synced_at, allow_writes, allow_activate, status, last_error, connected_by, updated_at
       ) VALUES ($1, $2, 'oauth', $3, $4, $5, $6, $7::jsonb, $8::jsonb, now(), $9, false, 'active', '', $10, now())
       ON CONFLICT (account_id) DO UPDATE SET
         server_url = EXCLUDED.server_url, auth_mode = 'oauth', access_token_enc = EXCLUDED.access_token_enc,
         token_expires_at = EXCLUDED.token_expires_at, scopes = EXCLUDED.scopes,
         default_ad_account_id = CASE WHEN meta_mcp_connections.default_ad_account_id <> '' THEN meta_mcp_connections.default_ad_account_id ELSE EXCLUDED.default_ad_account_id END,
         ad_accounts = EXCLUDED.ad_accounts, tools_cache = EXCLUDED.tools_cache, tools_synced_at = now(),
         allow_writes = CASE WHEN $11 THEN false ELSE meta_mcp_connections.allow_writes END,
         status = 'active', last_error = '', connected_by = EXCLUDED.connected_by, updated_at = now()`,
      [session.account_id, session.server_url, encryptSecret(token), expiresAt, scopes, defaultAct, JSON.stringify(discovered.adAccounts), JSON.stringify(discovered.tools), !session.read_only, session.created_by, session.read_only],
    );
    await logEvent({ level: 'info', source: 'channel', message: `Meta Ads MCP conectado por OAuth (${discovered.tools.length} herramientas)`, accountId: session.account_id }).catch(() => undefined);
    await syncMetaMcpSnapshot(session.account_id).catch(() => false);
    return { code: 'ok', accountId: session.account_id };
  } catch (e: any) {
    await logEvent({ level: 'error', source: 'channel', message: `Meta Ads MCP: falló OAuth: ${String(e?.message ?? e).slice(0, 240)}`, accountId: session.account_id }).catch(() => undefined);
    return { code: 'fallo', accountId: session.account_id };
  }
}

export async function syncMetaMcp(accountId: string) {
  const row = await getConnection(accountId);
  if (!row) throw new HttpError(404, 'Meta Ads MCP no está conectado en este perfil.');
  const token = decryptToken(row);
  try {
    const discovered = await discoverFromServer(row.server_url, token);
    const defaultAct = row.default_ad_account_id || (discovered.adAccounts.length === 1 ? discovered.adAccounts[0].id : '');
    await query(
      `UPDATE meta_mcp_connections
          SET ad_accounts = $2::jsonb, tools_cache = $3::jsonb, tools_synced_at = now(),
              default_ad_account_id = $4, status = 'active', last_error = '', updated_at = now()
        WHERE account_id = $1`,
      [accountId, JSON.stringify(discovered.adAccounts), JSON.stringify(discovered.tools), defaultAct],
    );
    await syncMetaMcpSnapshot(accountId).catch(() => false);
    return metaMcpOverview(accountId);
  } catch (e: any) {
    const status = e instanceof MetaMcpError && e.code === 'auth' ? 'expired' : 'error';
    const msg = String(e?.message ?? e).slice(0, 300);
    await query(`UPDATE meta_mcp_connections SET status = $2, last_error = $3, updated_at = now() WHERE account_id = $1`, [accountId, status, msg]).catch(() => undefined);
    mapMcpErr(e);
  }
}

export async function updateMetaMcpSettings(accountId: string, patch: {
  allow_writes?: boolean;
  allow_activate?: boolean;
  default_ad_account_id?: string;
  server_url?: string;
}) {
  const row = await getConnection(accountId);
  if (!row) throw new HttpError(404, 'Meta Ads MCP no está conectado en este perfil.');
  const allowWrites = patch.allow_writes ?? row.allow_writes;
  const allowActivate = allowWrites ? (patch.allow_activate ?? row.allow_activate) : false;
  const defaultAct = patch.default_ad_account_id !== undefined ? normalizeAdAccountId(patch.default_ad_account_id) : row.default_ad_account_id;
  const serverUrl = patch.server_url !== undefined ? normalizeMetaMcpUrl(patch.server_url) : row.server_url;
  await query(
    `UPDATE meta_mcp_connections SET allow_writes = $2, allow_activate = $3, default_ad_account_id = $4, server_url = $5, updated_at = now() WHERE account_id = $1`,
    [accountId, allowWrites, allowActivate, defaultAct, serverUrl],
  );
  return metaMcpOverview(accountId);
}

export async function disconnectMetaMcp(accountId: string) {
  const row = await getConnection(accountId);
  if (row) {
    const token = decryptSecret(row.access_token_enc);
    if (token) clearMetaMcpSession(row.server_url, token);
  }
  await query(`DELETE FROM meta_mcp_connections WHERE account_id = $1`, [accountId]);
  await query(`DELETE FROM ad_connections WHERE account_id = $1 AND platform = 'meta_mcp'`, [accountId]);
  await logEvent({ level: 'warn', source: 'admin', message: 'Meta Ads MCP desconectado', accountId }).catch(() => undefined);
}

/* ------------------------------ Resumen y catálogo ------------------------------ */

export async function metaMcpOverview(accountId: string) {
  const [row, recentCalls] = await Promise.all([
    getConnection(accountId),
    query<{ tool_name: string; risk: string; ok: boolean; error: string; ms: number; created_at: string }>(
      `SELECT tool_name, risk, ok, error, ms, created_at FROM meta_mcp_calls WHERE account_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [accountId],
    ),
  ]);
  const oauthAvailable = metaConnectEnabled() && config.publicBaseUrl.startsWith('https://');
  if (!row) {
    return {
      enabled: metaMcpEnabled(),
      connected: false,
      oauth_available: oauthAvailable,
      default_url: config.metaAdsMcp.defaultUrl,
      connection: null,
      categories: [],
      recent_calls: [],
    };
  }
  const tools = Array.isArray(row.tools_cache) ? row.tools_cache : [];
  const byCategory = META_MCP_CATEGORIES.map((cat) => {
    const list = tools.filter((t) => t.category === cat);
    return {
      id: cat,
      label: META_MCP_CATEGORY_LABELS[cat],
      total: list.length,
      read: list.filter((t) => t.risk === 'read').length,
      write: list.filter((t) => t.risk !== 'read').length,
    };
  }).filter((c) => c.total > 0);

  return {
    enabled: metaMcpEnabled(),
    connected: true,
    oauth_available: oauthAvailable,
    default_url: config.metaAdsMcp.defaultUrl,
    connection: {
      server_url: row.server_url,
      auth_mode: row.auth_mode,
      status: row.status,
      last_error: row.last_error,
      token_expires_at: row.token_expires_at,
      scopes: row.scopes ?? [],
      default_ad_account_id: row.default_ad_account_id,
      ad_accounts: Array.isArray(row.ad_accounts) ? row.ad_accounts : [],
      allow_writes: row.allow_writes,
      allow_activate: row.allow_activate,
      tools_count: tools.length,
      read_tools_count: tools.filter((t) => t.risk === 'read').length,
      write_tools_count: tools.filter((t) => t.risk !== 'read').length,
      tools_synced_at: row.tools_synced_at,
      updated_at: row.updated_at,
    },
    categories: byCategory,
    recent_calls: recentCalls,
  };
}

/** Lista las herramientas descubiertas en el servidor Meta Ads MCP para la cuenta, con filtros opcionales. */
export async function listMetaMcpTools(accountId: string, o: { category?: string; search?: string; tool?: string } = {}) {
  const row = await getConnection(accountId);
  if (!row) {
    return {
      connected: false,
      default_ad_account_id: '',
      ad_accounts: [] as DiscoveredAdAccount[],
      allow_writes: false,
      allow_activate: false,
      total: 0,
      tools: [] as any[],
      nota: 'Meta Ads MCP no está conectado todavía. Conéctalo en Anuncios → Meta Ads MCP.',
    };
  }
  const all = Array.isArray(row.tools_cache) ? row.tools_cache : [];
  if (o.tool) {
    const exact = all.find((t) => t.name === o.tool);
    return {
      connected: true,
      status: row.status,
      default_ad_account_id: row.default_ad_account_id,
      ad_accounts: row.ad_accounts ?? [],
      allow_writes: row.allow_writes,
      allow_activate: row.allow_activate,
      total: exact ? 1 : 0,
      tools: exact ? [exact] : [],
      ...(exact ? {} : { nota: `La herramienta «${o.tool}» no aparece en esta cuenta de Meta Ads MCP. Usa categoria="todas" o actualiza herramientas.` }),
    };
  }
  const q = String(o.search ?? '').trim().toLowerCase();
  const cat = String(o.category ?? '').trim().toLowerCase();
  const filtered = all.filter((t) => {
    if (cat && cat !== 'todas' && t.category !== cat) return false;
    if (q && !t.name.toLowerCase().includes(q) && !t.description.toLowerCase().includes(q)) return false;
    return true;
  });
  return {
    connected: true,
    status: row.status,
    default_ad_account_id: row.default_ad_account_id,
    ad_accounts: row.ad_accounts ?? [],
    allow_writes: row.allow_writes,
    allow_activate: row.allow_activate,
    total: filtered.length,
    tools: filtered.slice(0, 60).map((t) => ({
      name: t.name,
      category: t.category,
      risk: t.risk,
      description: t.description.slice(0, 260),
      required: Array.isArray((t.inputSchema as any)?.required) ? (t.inputSchema as any).required : [],
    })),
  };
}

/* ------------------------------ Ejecución de herramientas ------------------------------ */

/** Obtiene los metadatos y riesgo de una herramienta concreta en esta cuenta (sin ejecutarla). */
export async function inspectMetaMcpTool(accountId: string, toolName: string, args: Record<string, unknown> = {}): Promise<{
  connected: boolean;
  allowWrites: boolean;
  allowActivate: boolean;
  defaultAdAccountId: string;
  tool: DiscoveredMetaTool | null;
  risk: MetaMcpRisk;
  category: MetaMcpCategory;
}> {
  const row = await getConnection(accountId);
  if (!row) {
    const fallbackRisk = classifyMetaMcpTool({ name: toolName }, args);
    return { connected: false, allowWrites: false, allowActivate: false, defaultAdAccountId: '', tool: null, risk: fallbackRisk, category: categorizeMetaMcpTool(toolName) };
  }
  const found = (Array.isArray(row.tools_cache) ? row.tools_cache : []).find((t) => t.name === toolName) ?? null;
  const risk = classifyMetaMcpTool(found ?? { name: toolName }, args);
  return {
    connected: true,
    allowWrites: row.allow_writes,
    allowActivate: row.allow_activate,
    defaultAdAccountId: row.default_ad_account_id,
    tool: found,
    risk,
    category: found?.category ?? categorizeMetaMcpTool(toolName),
  };
}

const bareAccount = (id: unknown) => String(id ?? '').trim().replace(/^act_/i, '');
/** Datos con los que Meta señala a qué campaña, conjunto o anuncio se aplica la llamada. */
const ENTITY_ID_KEYS = ['entity_id', 'entity_ids', 'campaign_id', 'campaign_ids', 'adset_id', 'ad_set_id', 'ad_id', 'object_id', 'id', 'ids'];

export interface MetaBudgetCheck {
  /** Por qué no se puede (pasa el tope), o null. */
  problem: string | null;
  /** Lo que gastaría al día, para la tarjeta de aprobación; null: la llamada no trae ni activa un presupuesto conocido. */
  perDay: number | null;
  currency: string;
  cap: number;
  /** Enciende algo o mueve sus fechas y no se sabe qué presupuesto tiene: quien aprueba debe revisarlo en Meta. */
  unconfirmed: boolean;
}

/**
 * Tope diario de la instalación (el mismo de los anuncios a WhatsApp) para una llamada a Meta: cuenta el presupuesto que
 * trae la llamada y, si enciende una campaña, también el que esa campaña ya tiene en Meta según la última actualización.
 * Los borradores también lo cumplen: después se encienden sin volver a escribir el presupuesto.
 */
async function checkMetaBudget(accountId: string, row: ConnectionRow, toolName: string, args: Record<string, unknown>, risk: MetaMcpRisk): Promise<MetaBudgetCheck> {
  const cap = (await adsLaunchSettings()).max_daily_budget;
  const none: MetaBudgetCheck = { problem: null, perDay: null, currency: '', cap, unconfirmed: false };
  if (risk === 'read') return none;
  const tool = toolName.toLowerCase();
  const activating = SPEND_TOOLS.has(tool) || scanSpendSignals(args).activating;
  const schedule = tool === 'ads_update_entity' ? scheduleOf(args) : null;

  const ids = ENTITY_ID_KEYS.flatMap((k) => (Array.isArray(args[k]) ? args[k] as unknown[] : [args[k]])).map((v) => String(v ?? '').trim()).filter(Boolean);
  // Por el id de la campaña o por el de cualquiera de sus anuncios.
  const known = ids.length ? await query<{ budget_amount: string | null; budget_type: string; currency: string }>(
    `SELECT c.budget_amount, c.budget_type, c.currency FROM ad_campaigns c JOIN ad_connections k ON k.id = c.connection_id
      WHERE c.account_id = $1 AND k.platform = 'meta_mcp' AND (c.platform_id = ANY($2::text[]) OR EXISTS (
        SELECT 1 FROM ad_whatsapp_drafts d WHERE d.account_id = c.account_id AND d.connection_id = c.connection_id
           AND d.platform_campaign_id = c.platform_id AND d.platform_ad_ids && $2::text[]))`, [accountId, ids]) : [];
  const currency = String(known.find((c) => c.currency)?.currency || accountCurrency(row, args, ids.length > 0)).toUpperCase();

  const asked = requestedBudgets(args, currency);
  // Encenderla sin cambiarle el presupuesto gasta el que ya tiene en Meta; solo una actualización lo reemplaza.
  const replaced = tool === 'ads_update_entity' && asked.length > 0;
  const stored = (activating || schedule) && !replaced
    ? known.filter((c) => Number(c.budget_amount) > 0).map((c): RequestedBudget => {
      const lifetime = c.budget_type === 'lifetime';
      return { key: 'budget', type: lifetime ? 'lifetime' : 'daily', perDay: Number(c.budget_amount) / (lifetime && schedule ? durationDays(schedule) : 1) };
    })
    : [];
  const budgets = [...asked, ...stored];
  const unconfirmed = (activating || !!schedule) && !replaced && !stored.length;
  if (!budgets.length) return { ...none, currency, unconfirmed };
  return { problem: overCapReason(budgets, cap, currency), perDay: Math.max(...budgets.map((b) => b.perDay)), currency, cap, unconfirmed };
}

/**
 * Moneda de la cuenta publicitaria de la llamada. Si se cambia algo sin decir de qué cuenta es y las cuentas del negocio
 * no tienen la misma moneda, no se adivina (vacía: se toma la lectura más cara).
 */
function accountCurrency(row: ConnectionRow, args: Record<string, unknown>, changesEntity: boolean): string {
  const accounts = Array.isArray(row.ad_accounts) ? row.ad_accounts : [];
  const wanted = bareAccount(args.ad_account_id ?? args.account_id ?? args.act_id);
  if (!wanted && changesEntity && new Set(accounts.map((a) => String(a.currency ?? '').toUpperCase())).size > 1) return '';
  return String(accounts.find((a) => bareAccount(a.id) === (wanted || bareAccount(row.default_ad_account_id)))?.currency ?? '');
}

/** Lo mismo antes de ejecutar, para que la tarjeta de aprobación diga cuánto se gastaría al día. */
export async function previewMetaBudget(accountId: string, toolName: string, args: Record<string, unknown>, risk: MetaMcpRisk): Promise<MetaBudgetCheck | null> {
  const row = await getConnection(accountId);
  return row ? checkMetaBudget(accountId, row, toolName, args, risk) : null;
}

export async function callMetaMcpTool(accountId: string, userId: string | null, o: {
  tool: string;
  args?: Record<string, unknown>;
  readOnlyOnly?: boolean;
}): Promise<{
  tool: string;
  risk: MetaMcpRisk;
  category: MetaMcpCategory;
  is_error: boolean;
  text: string;
  data?: unknown;
}> {
  if (!metaMcpEnabled()) throw new HttpError(400, 'Meta Ads MCP está apagado en esta instalación.');
  const row = await getConnection(accountId);
  if (!row) throw new HttpError(400, 'Meta Ads MCP no está conectado en este perfil. Conéctalo en Anuncios → Meta Ads MCP.');
  const toolName = String(o.tool ?? '').trim();
  if (!/^[A-Za-z0-9_.:-]{2,120}$/.test(toolName)) throw new HttpError(400, 'Nombre de herramienta de Meta Ads MCP inválido.');

  const cached = (Array.isArray(row.tools_cache) ? row.tools_cache : []).find((t) => t.name === toolName);
  if (row.tools_cache?.length && !cached) {
    throw new HttpError(400, `La herramienta «${toolName}» no está disponible en esta cuenta de Meta Ads MCP. Consulta el catálogo primero.`);
  }
  const rawArgs = (o.args && typeof o.args === 'object' && !Array.isArray(o.args)) ? o.args : {};
  const risk = classifyMetaMcpTool(cached ?? { name: toolName }, rawArgs);
  const category = cached?.category ?? categorizeMetaMcpTool(toolName);

  if (o.readOnlyOnly && risk !== 'read') {
    throw new HttpError(403, `«${toolName}» modifica o activa algo en Meta (${risk}); no se puede correr en modo solo consulta.`);
  }
  if (risk !== 'read' && !row.allow_writes) {
    throw new HttpError(403, 'Meta Ads MCP está en modo solo lectura para este perfil. Activa «Permitir borradores y cambios» en Anuncios → Meta Ads MCP.');
  }
  if (risk === 'spend' && !row.allow_activate) {
    throw new HttpError(403, 'Activar gasto o promocionar desde Meta Ads MCP está apagado en este perfil. Enciende «Permitir proponer activación de gasto» en Anuncios → Meta Ads MCP.');
  }
  // El freno de toda la instalación (Sistema › Publicar anuncios / ADS_LAUNCH_ENABLED) vale también por esta vía.
  if (risk === 'spend' && !(await adsLaunchSettings()).enabled) {
    throw new HttpError(403, 'Publicar anuncios está apagado en esta instalación. El superadministrador lo enciende en Sistema › Publicar anuncios (o con ADS_LAUNCH_ENABLED en el servidor).');
  }

  const budget = await checkMetaBudget(accountId, row, toolName, rawArgs, risk);
  if (budget.problem) throw new HttpError(400, budget.problem);

  const finalArgs = sanitizeMetaMcpArgs(toolName, rawArgs, risk);
  const token = decryptToken(row);
  const started = Date.now();
  try {
    const res = await invokeMetaMcpTool(row.server_url, token, toolName, finalArgs);
    const ms = Date.now() - started;
    await query(
      `INSERT INTO meta_mcp_calls (account_id, user_id, tool_name, risk, ok, error, ms) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [accountId, userId, toolName, risk, !res.isError, res.isError ? res.text.slice(0, 300) : '', ms],
    ).catch(() => undefined);
    if (row.status !== 'active') {
      await query(`UPDATE meta_mcp_connections SET status = 'active', last_error = '', updated_at = now() WHERE account_id = $1`, [accountId]).catch(() => undefined);
    }
    if (!res.isError && risk !== 'read') {
      const kind = risk === 'delete' ? 'removed' : risk === 'draft' ? 'created' : risk === 'spend' ? 'status' : 'status';
      const targetName = String((finalArgs as any).name ?? (finalArgs as any).entity_id ?? (finalArgs as any).campaign_id ?? toolName).slice(0, 200);
      await recordAdEvent({
        accountId,
        connectionId: null,
        network: 'meta',
        kind,
        campaignId: String((finalArgs as any).entity_id ?? (finalArgs as any).campaign_id ?? '').slice(0, 120),
        name: `Meta MCP · ${toolName}: ${targetName}`,
        after: risk,
        userId,
      }).catch(() => undefined);
      const mirror = await queryOne<{ id: string }>(
        `SELECT id FROM ad_connections WHERE account_id = $1 AND platform = 'meta_mcp' LIMIT 1`,
        [accountId],
      ).catch(() => null);
      if (mirror) await queueAdSync(accountId, mirror.id, 15_000).catch(() => undefined);
    }
    return {
      tool: toolName,
      risk,
      category,
      is_error: res.isError,
      text: res.text,
      ...(res.structured !== undefined ? { data: res.structured } : {}),
    };
  } catch (e: any) {
    const ms = Date.now() - started;
    const msg = String(e?.message ?? e).slice(0, 300);
    await query(
      `INSERT INTO meta_mcp_calls (account_id, user_id, tool_name, risk, ok, error, ms) VALUES ($1, $2, $3, $4, false, $5, $6)`,
      [accountId, userId, toolName, risk, msg, ms],
    ).catch(() => undefined);
    if (e instanceof MetaMcpError && e.code === 'auth') {
      await query(`UPDATE meta_mcp_connections SET status = 'expired', last_error = $2, updated_at = now() WHERE account_id = $1`, [accountId, msg]).catch(() => undefined);
    }
    mapMcpErr(e);
  }
}

/* ------------------------------ Subida de piezas de Riverrun a Meta ------------------------------ */

function normalizeAdAccountId(raw?: string): string {
  const v = String(raw ?? '').trim();
  if (!v) return '';
  if (/^act_\d{3,30}$/.test(v)) return v;
  if (/^\d{3,30}$/.test(v)) return `act_${v}`;
  throw new HttpError(400, 'El identificador de la cuenta publicitaria de Meta debe ser «act_123456…» o solo dígitos.');
}

/**
 * Sube una foto o video de Riverrun (`creative_assets`, del motor creativo o subido a mano) directamente a la cuenta
 * publicitaria de Meta conectada por Meta Ads MCP (`POST /act_<id>/adimages` o `POST /act_<id>/advideos`).
 * Devuelve `image_hash` (fotos) o `video_id` (videos) listo para `ads_create_creative` / `ads_create_ad`.
 */
export async function uploadAssetToMetaMcp(accountId: string, userId: string | null, input: {
  asset_id: string;
  ad_account_id?: string;
  title?: string;
}): Promise<{ kind: 'image' | 'video'; asset_id: string; ad_account_id: string; image_hash?: string; video_id?: string; url?: string }> {
  if (!metaMcpEnabled()) throw new HttpError(400, 'Meta Ads MCP está apagado en esta instalación.');
  const row = await getConnection(accountId);
  if (!row) throw new HttpError(400, 'Meta Ads MCP no está conectado en este perfil. Conéctalo en Anuncios → Meta Ads MCP.');
  if (!row.allow_writes) throw new HttpError(403, 'Meta Ads MCP está en modo solo lectura. Activa «Permitir borradores y cambios» en Anuncios → Meta Ads MCP.');

  const actId = normalizeAdAccountId(input.ad_account_id) || row.default_ad_account_id || row.ad_accounts?.[0]?.id || '';
  if (!actId) throw new HttpError(400, 'Indica la cuenta publicitaria de Meta (act_…) o elige una cuenta por defecto en Anuncios → Meta Ads MCP.');

  const asset = await queryOne<{ id: string; file_path: string; kind: string; format: string; meta: any }>(
    `SELECT id, file_path, kind, format, meta FROM creative_assets WHERE id = $1 AND account_id = $2`,
    [input.asset_id, accountId],
  );
  if (!asset) throw new HttpError(404, 'Esa pieza no existe en este perfil.');
  if (asset.kind !== 'image' && asset.kind !== 'video') throw new HttpError(400, 'Solo se pueden subir fotos o videos a Meta Ads.');
  assertFaithful(asset.meta);

  const abs = attachmentAbsolutePath(asset.file_path);
  const stat = await fs.promises.stat(abs).catch(() => null);
  if (!stat) throw new HttpError(400, 'El archivo de esa pieza ya no está disponible en el servidor.');
  const max = asset.kind === 'video' ? AD_VIDEO_MAX_BYTES : ATTACHMENT_MAX_BYTES;
  if (stat.size > max) throw new HttpError(400, `El archivo supera el máximo permitido (${Math.round(max / 1024 / 1024)} MB).`);

  const buffer = await fs.promises.readFile(abs);
  const ext = asset.format || (asset.kind === 'video' ? 'mp4' : 'jpg');
  const filename = String(asset.meta?.original_name || asset.file_path.split('/').pop() || `pieza.${ext}`).slice(0, 120);
  const mime = asset.kind === 'video' ? (ext === 'mov' ? 'video/quicktime' : 'video/mp4') : ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  const token = decryptToken(row);
  const form = new FormData();
  form.append('access_token', token);
  const endpoint = asset.kind === 'video' ? `${graphBase()}/${actId}/advideos` : `${graphBase()}/${actId}/adimages`;
  if (asset.kind === 'video') {
    form.append('source', new Blob([buffer], { type: mime }), filename);
    if (input.title) form.append('title', input.title.slice(0, 120));
  } else {
    form.append('filename', new Blob([buffer], { type: mime }), filename);
  }

  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(endpoint, { method: 'POST', body: form, signal: AbortSignal.timeout(120_000) });
  } catch (e: any) {
    throw new HttpError(502, `No se pudo subir la pieza a Meta: ${String(e?.message ?? e).slice(0, 200)}`);
  }
  const data: any = await res.json().catch(() => ({}));
  const ms = Date.now() - started;
  if (!res.ok || data?.error) {
    const msg = String(data?.error?.message ?? `HTTP ${res.status}`).slice(0, 260);
    await query(
      `INSERT INTO meta_mcp_calls (account_id, user_id, tool_name, risk, ok, error, ms) VALUES ($1, $2, $3, 'draft', false, $4, $5)`,
      [accountId, userId, asset.kind === 'video' ? 'graph_upload_video' : 'graph_upload_image', msg, ms],
    ).catch(() => undefined);
    throw new HttpError(res.status === 401 ? 401 : 502, `Meta rechazó la subida de la pieza: ${msg}`);
  }

  await query(
    `INSERT INTO meta_mcp_calls (account_id, user_id, tool_name, risk, ok, error, ms) VALUES ($1, $2, $3, 'draft', true, '', $4)`,
    [accountId, userId, asset.kind === 'video' ? 'graph_upload_video' : 'graph_upload_image', ms],
  ).catch(() => undefined);

  if (asset.kind === 'video') {
    const videoId = String(data?.id ?? '');
    if (!videoId) throw new HttpError(502, 'Meta no devolvió el id del video subido.');
    return { kind: 'video', asset_id: asset.id, ad_account_id: actId, video_id: videoId };
  }
  const images = data?.images && typeof data.images === 'object' ? Object.values<any>(data.images) : [];
  const first = images[0] ?? data;
  const hash = String(first?.hash ?? '');
  if (!hash) throw new HttpError(502, 'Meta no devolvió el image_hash de la foto subida.');
  return { kind: 'image', asset_id: asset.id, ad_account_id: actId, image_hash: hash, ...(first?.url ? { url: String(first.url) } : {}) };
}

/* ------------------------------ Sincronización a tablas de Anuncios y Auditor (sin Zernio) ------------------------------ */

const utcDay = (offsetDays: number) => new Date(Date.now() + offsetDays * 86400_000).toISOString().slice(0, 10);
const finiteNum = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);
const safeStr = (v: unknown, max = 300) => [...String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ')].slice(0, max).join('');

function unwrapList(res: { structured?: unknown; text?: string }, keys: string[]): any[] {
  let root: any = res.structured;
  if (root === undefined && res.text) {
    try { root = JSON.parse(res.text); } catch { root = undefined; }
  }
  if (Array.isArray(root)) return root;
  if (!root || typeof root !== 'object') return [];
  for (const k of keys) {
    if (Array.isArray(root[k])) return root[k];
  }
  return [];
}

function normalizeMetaStatus(raw: unknown): string {
  const s = String(raw ?? '').trim().toUpperCase();
  if (!s) return 'paused';
  if (s === 'ACTIVE' || s === 'IN_PROCESS') return 'active';
  if (s === 'PAUSED' || s === 'CAMPAIGN_PAUSED' || s === 'ADSET_PAUSED' || s === 'AD_PAUSED') return 'paused';
  if (s.includes('REJECT') || s.includes('DISAPPROVED') || s === 'WITH_ISSUES') return 'rejected';
  if (s === 'PENDING_REVIEW' || s === 'PREAPPROVED') return 'pending_review';
  if (s === 'COMPLETED') return 'completed';
  if (s === 'ARCHIVED' || s === 'DELETED' || s === 'CANCELLED') return 'cancelled';
  return s.toLowerCase().slice(0, 30);
}

function parseMetaBudget(item: any, currency: string): { amount: number; type: 'daily' | 'lifetime' } | null {
  const cur = currency.toUpperCase();
  const divisor = ZERO_DECIMAL_CURRENCIES.has(cur) ? 1 : 100;
  const parseMinorOrMajor = (raw: unknown): number | null => {
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
      const n = Number(raw.trim());
      return Number.isFinite(n) && n > 0 ? Math.round((n / divisor) * 100) / 100 : null;
    }
    const n = finiteNum(raw);
    return n !== null && n > 0 ? Math.round(n * 100) / 100 : null;
  };
  if (item?.budget && typeof item.budget === 'object') {
    const amt = finiteNum(item.budget.amount);
    if (amt !== null && amt > 0) return { amount: amt, type: item.budget.type === 'lifetime' ? 'lifetime' : 'daily' };
  }
  const daily = parseMinorOrMajor(item?.daily_budget_amount ?? item?.daily_budget);
  if (daily !== null) return { amount: daily, type: 'daily' };
  const life = parseMinorOrMajor(item?.lifetime_budget_amount ?? item?.lifetime_budget);
  if (life !== null) return { amount: life, type: 'lifetime' };
  return null;
}

function extractMetaMetrics(item: any): Record<string, number> {
  const src = (Array.isArray(item?.insights?.data) && item.insights.data[0])
    || (item?.insights && typeof item.insights === 'object' && !Array.isArray(item.insights) ? item.insights : null)
    || (item?.metrics && typeof item.metrics === 'object' ? item.metrics : null)
    || item;
  const out: Record<string, number> = {};
  const set = (key: string, val: unknown) => {
    const n = finiteNum(val);
    if (n !== null && n >= 0) out[key] = Math.round(n * 10000) / 10000;
  };
  set('spend', src?.spend);
  set('impressions', src?.impressions);
  set('reach', src?.reach);
  set('clicks', src?.clicks);
  set('ctr', src?.ctr);
  set('cpc', src?.cpc);
  set('cpm', src?.cpm);
  set('conversions', src?.conversions);
  set('costPerConversion', src?.costPerConversion ?? src?.cost_per_conversion);
  set('roas', src?.roas ?? src?.purchase_roas?.[0]?.value);
  if (out.conversions === undefined && Array.isArray(src?.actions)) {
    let total = 0;
    for (const a of src.actions) {
      const t = String(a?.action_type ?? '');
      if (/messaging_conversation_started|onsite_conversion\.messaging|purchase|lead/.test(t)) {
        total += finiteNum(a?.value) ?? 0;
      }
    }
    if (total > 0) out.conversions = Math.round(total * 100) / 100;
  }
  return out;
}

/** Adapta un valor a las opciones `enum` del esquema real si existen (respetando mayúsculas/minúsculas). */
function matchSchemaEnum(prop: any, preferred: string): string {
  const list = Array.isArray(prop?.enum) ? prop.enum.filter((x: unknown) => typeof x === 'string') : [];
  if (!list.length) return preferred;
  const exact = list.find((v: string) => v === preferred);
  if (exact) return exact;
  const low = preferred.toLowerCase();
  const ci = list.find((v: string) => v.toLowerCase() === low);
  return ci ?? list[0];
}

/** Formatea `act_123` según lo que pida el esquema real (con `act_` o solo dígitos si indica numérico). */
function formatAdAccountForSchema(prop: any, actId: string): string {
  const desc = String(prop?.description ?? '').toLowerCase();
  const pat = String(prop?.pattern ?? '');
  const numericOnly = pat === '^\\d+$' || pat === '^[0-9]+$' || /numeric|without.*act_|digits only|solo d[ií]gitos/.test(desc);
  if (numericOnly) return actId.replace(/^act_/, '');
  return actId.startsWith('act_') ? actId : /^\d+$/.test(actId) ? `act_${actId}` : actId;
}

/**
 * Construye argumentos 100% compatibles con el `inputSchema` real de `ads_get_ad_entities` descubierto del servidor
 * Meta Ads MCP (`level` vs `entity_type`, `time_range` vs `date_preset`, `ad_account_id` numérico o `act_…`), evitando
 * enviar parámetros desconocidos que el servidor oficial rechaza con `Unknown argument(s)`.
 */
export function buildMetaMcpEntityQueryArgs(
  tool: Pick<RemoteMcpTool, 'inputSchema'> | null | undefined,
  o: { adAccountId: string; level: 'campaign' | 'ad'; from?: string; until?: string; limit?: number },
): Record<string, unknown> {
  const props: Record<string, any> = (tool?.inputSchema as any)?.properties && typeof (tool?.inputSchema as any).properties === 'object'
    ? (tool?.inputSchema as any).properties : {};
  const keys = Object.keys(props);
  if (!keys.length) {
    return { ad_account_id: o.adAccountId, level: o.level };
  }
  const args: Record<string, unknown> = {};
  const acctKey = ['ad_account_id', 'account_id', 'act_id'].find((k) => k in props);
  if (acctKey) args[acctKey] = formatAdAccountForSchema(props[acctKey], o.adAccountId);

  const levelKey = ['level', 'entity_type', 'entity_level', 'object_type'].find((k) => k in props);
  if (levelKey) args[levelKey] = matchSchemaEnum(props[levelKey], o.level);

  if (o.from && o.until) {
    if ('time_range' in props) args.time_range = { since: o.from, until: o.until };
    else if ('date_preset' in props) args.date_preset = matchSchemaEnum(props.date_preset, 'last_30d');
    else if ('since' in props && 'until' in props) { args.since = o.from; args.until = o.until; }
  }
  if (o.limit && 'limit' in props) args.limit = o.limit;
  const required: string[] = Array.isArray((tool?.inputSchema as any)?.required) ? (tool?.inputSchema as any).required : [];
  if ('fields' in props && required.includes('fields')) {
    args.fields = o.level === 'campaign'
      ? ['id', 'name', 'status', 'effective_status', 'objective', 'daily_budget', 'lifetime_budget', 'created_time', 'spend', 'impressions', 'clicks', 'conversions']
      : ['id', 'campaign_id', 'name', 'status'];
  }
  return args;
}

/** Construye argumentos guiados por `inputSchema` para herramientas de cuenta (`ads_insights_performance_trend`, `ads_get_errors`). */
export function buildMetaMcpAccountArgs(
  tool: Pick<RemoteMcpTool, 'inputSchema'> | null | undefined,
  o: { adAccountId: string; from?: string; until?: string },
): Record<string, unknown> {
  const props: Record<string, any> = (tool?.inputSchema as any)?.properties && typeof (tool?.inputSchema as any).properties === 'object'
    ? (tool?.inputSchema as any).properties : {};
  const keys = Object.keys(props);
  if (!keys.length) return { ad_account_id: o.adAccountId };
  const args: Record<string, unknown> = {};
  const acctKey = ['ad_account_id', 'account_id', 'act_id'].find((k) => k in props);
  if (acctKey) args[acctKey] = formatAdAccountForSchema(props[acctKey], o.adAccountId);
  if (o.from && o.until) {
    if ('time_range' in props) args.time_range = { since: o.from, until: o.until };
    else if ('date_preset' in props) args.date_preset = matchSchemaEnum(props.date_preset, 'last_30d');
    else if ('since' in props && 'until' in props) { args.since = o.from; args.until = o.until; }
  }
  return args;
}

/**
 * Construye argumentos guiados por `inputSchema` para `ads_update_entity` o `ads_activate_entity`
 * (soportando `entity_id`/`id`, `status` directo o anidado en `updates`/`fields`/`params`, y `ad_account_id` solo si el esquema lo pide).
 */
export function buildMetaMcpStatusArgs(
  tool: Pick<RemoteMcpTool, 'name' | 'inputSchema'> | null | undefined,
  o: { entityId: string; entityType: 'campaign' | 'adset' | 'ad'; adAccountId?: string; status?: 'PAUSED' | 'ACTIVE' },
): Record<string, unknown> {
  const props: Record<string, any> = (tool?.inputSchema as any)?.properties && typeof (tool?.inputSchema as any).properties === 'object'
    ? (tool?.inputSchema as any).properties : {};
  const keys = Object.keys(props);
  if (!keys.length) {
    return o.status
      ? { entity_id: o.entityId, status: o.status }
      : { entity_id: o.entityId };
  }
  const args: Record<string, unknown> = {};
  const idKey = ['entity_id', 'id', 'campaign_id', 'object_id'].find((k) => k in props);
  args[idKey ?? 'entity_id'] = o.entityId;

  if (o.adAccountId) {
    const acctKey = ['ad_account_id', 'account_id', 'act_id'].find((k) => k in props);
    if (acctKey) args[acctKey] = formatAdAccountForSchema(props[acctKey], o.adAccountId);
  }
  const typeKey = ['entity_type', 'level', 'object_type'].find((k) => k in props);
  if (typeKey) args[typeKey] = matchSchemaEnum(props[typeKey], o.entityType);

  if (o.status) {
    if ('status' in props) args.status = matchSchemaEnum(props.status, o.status);
    else if ('updates' in props) args.updates = { status: o.status };
    else if ('fields' in props) args.fields = { status: o.status };
    else if ('params' in props) args.params = { status: o.status };
    else args.status = o.status;
  }
  return args;
}

/**
 * Sincroniza cuentas publicitarias, campañas (30 días), gasto diario, alertas y seguimiento del Auditor de campañas
 * directamente desde Meta Ads MCP hacia `ad_connections` (`platform = 'meta_mcp'`), `ad_accounts`, `ad_campaigns`,
 * `ad_daily` y `ad_whatsapp_drafts`. Permite operar `#/anuncios` y `src/ads/judge.ts` al 100% sin Zernio.
 */
export async function syncMetaMcpSnapshot(accountId: string): Promise<boolean> {
  if (!metaMcpEnabled()) return false;
  const row = await getConnection(accountId);
  if (!row) {
    await query(`DELETE FROM ad_connections WHERE account_id = $1 AND platform = 'meta_mcp'`, [accountId]).catch(() => undefined);
    return false;
  }
  const zernioId = `meta-mcp:${accountId}`;
  const conn = await queryOne<{ id: string; account_id: string }>(
    `INSERT INTO ad_connections (account_id, zernio_account_id, profile_id, network, platform, username, display_name, status, connected_by, sync_started_at)
     VALUES ($1, $2, '', 'meta', 'meta_mcp', '', 'Meta Ads MCP', 'active', $3, now())
     ON CONFLICT (zernio_account_id) DO UPDATE SET display_name = 'Meta Ads MCP', sync_started_at = now(), updated_at = now()
     WHERE ad_connections.account_id = $1
     RETURNING id, account_id`,
    [accountId, zernioId, row.connected_by],
  );
  if (!conn) return false;

  const token = decryptSecret(row.access_token_enc);
  if (!token) {
    await query(
      `UPDATE ad_connections SET status = 'needs_reconnect', sync_error = $2, sync_started_at = NULL, updated_at = now() WHERE id = $1`,
      [conn.id, 'No se pudo descifrar el token de Meta Ads MCP; vuelve a conectarlo en Anuncios.'],
    ).catch(() => undefined);
    return false;
  }

  const tools = Array.isArray(row.tools_cache) ? row.tools_cache : [];
  const toolOf = (name: string) => tools.find((t) => t.name === name) ?? null;
  const hasTool = (name: string) => !tools.length || Boolean(toolOf(name));
  const from = utcDay(-(AD_WINDOW_DAYS - 1));
  const to = utcDay(0);

  try {
    let accounts: DiscoveredAdAccount[] = Array.isArray(row.ad_accounts) ? [...row.ad_accounts] : [];
    if (!accounts.length && hasTool('ads_get_ad_accounts')) {
      const r = await invokeMetaMcpTool(row.server_url, token, 'ads_get_ad_accounts', {}).catch(() => null);
      if (r && !r.isError) {
        accounts = parseDiscoveredAdAccounts(r);
        if (accounts.length) {
          await query(`UPDATE meta_mcp_connections SET ad_accounts = $2::jsonb, updated_at = now() WHERE account_id = $1`, [accountId, JSON.stringify(accounts)]).catch(() => undefined);
        }
      }
    }
    if (!accounts.length && row.default_ad_account_id) {
      accounts = [{ id: row.default_ad_account_id, name: row.default_ad_account_id, currency: '', status: 'active' }];
    }
    if (row.default_ad_account_id && !accounts.some((a) => a.id === row.default_ad_account_id)) {
      accounts.unshift({ id: row.default_ad_account_id, name: row.default_ad_account_id, currency: '', status: 'active' });
    }
    // Priorizar la cuenta publicitaria por defecto y acotar el número de cuentas por corrida.
    accounts.sort((a, b) => (a.id === row.default_ad_account_id ? -1 : b.id === row.default_ad_account_id ? 1 : 0));
    // Una cuenta publicitaria que ya trae otra conexión (Meta por Zernio) no se cuenta dos veces: gasto, campañas y revisor.
    const covered = await query<{ platform_id: string }>(
      `SELECT a.platform_id FROM ad_accounts a JOIN ad_connections c ON c.id = a.connection_id
        WHERE a.account_id = $1 AND a.connection_id <> $2 AND c.status = 'active'`,
      [accountId, conn.id],
    ).catch(() => [] as { platform_id: string }[]);
    const bareAct = (id: string) => String(id ?? '').trim().replace(/^act_/i, '');
    const coveredSet = new Set(covered.map((c) => bareAct(c.platform_id)).filter(Boolean));
    const targetAccounts = accounts.filter((a) => !coveredSet.has(bareAct(a.id))).slice(0, 10);

    const campaigns: any[] = [];
    const byDayKey = new Map<string, AdSnapshot['days'][number]>();
    const alerts: ReturnType<typeof toAlert>[] = [];
    const adIdsByCampaign = new Map<string, string[]>();
    const createdAtByCampaign = new Map<string, string>();
    let complete = true;

    const addDailyRow = (adAccountId: string, day: string, currency: string, spend: number, impressions: number, clicks: number, conversions: number) => {
      const k = `${adAccountId}|${day}`;
      const cur = byDayKey.get(k) ?? { ad_account_id: adAccountId, day, currency, spend: 0, impressions: 0, clicks: 0, conversions: 0 };
      cur.spend = Math.round((cur.spend + Math.max(0, spend)) * 100) / 100;
      cur.impressions += Math.max(0, Math.trunc(impressions));
      cur.clicks += Math.max(0, Math.trunc(clicks));
      cur.conversions = Math.round((cur.conversions + Math.max(0, conversions)) * 100) / 100;
      if (!cur.currency && currency) cur.currency = currency;
      byDayKey.set(k, cur);
    };

    const entitiesTool = toolOf('ads_get_ad_entities');
    const trendTool = toolOf('ads_insights_performance_trend');
    const errorsTool = toolOf('ads_get_errors');

    for (const acct of targetAccounts) {
      const acctCurrency = safeStr(acct.currency, 8).toUpperCase();
      let acctHasDaily = false;
      let acctSpendSum = 0;
      let acctImpSum = 0;
      let acctClickSum = 0;
      let acctConvSum = 0;
      let acctObservedCurrency = acctCurrency;

      // 1. Anuncios de la cuenta (para `ad_count` y `platform_ad_id` que conecta con `ad_referrals` y el Auditor).
      if (hasTool('ads_get_ad_entities')) {
        const adsArgs = buildMetaMcpEntityQueryArgs(entitiesTool, { adAccountId: acct.id, level: 'ad', limit: 100 });
        const adsRes = await invokeMetaMcpTool(row.server_url, token, 'ads_get_ad_entities', adsArgs).catch((e: Error) => ({ isError: true, text: e.message }) as Awaited<ReturnType<typeof invokeMetaMcpTool>>);
        if (adsRes.isError) {
          // Se conservan los anuncios ya conocidos de cada campaña; los nuevos se cuentan cuando Meta conteste.
          await logEvent({ level: 'warn', source: 'channel', message: `Meta Ads MCP: no se pudieron leer los anuncios de ${acct.id}: ${adsRes.text.slice(0, 200)}`, accountId }).catch(() => undefined);
        } else {
          for (const ad of unwrapList(adsRes, ['data', 'ads', 'entities', 'items'])) {
            const adId = safeStr(ad?.id ?? ad?.ad_id ?? ad?.platformAdId, 120);
            const campId = safeStr(ad?.campaign_id ?? ad?.campaign?.id ?? ad?.platformCampaignId, 120);
            if (!adId || !campId) continue;
            const list = adIdsByCampaign.get(campId) ?? [];
            if (!list.includes(adId)) list.push(adId);
            adIdsByCampaign.set(campId, list);
          }
        }
      }

      // 2. Campañas y métricas del periodo (30 días).
      if (hasTool('ads_get_ad_entities')) {
        const campArgs = buildMetaMcpEntityQueryArgs(entitiesTool, { adAccountId: acct.id, level: 'campaign', from, until: to, limit: 100 });
        const campRes = await invokeMetaMcpTool(row.server_url, token, 'ads_get_ad_entities', campArgs);
        if (campRes.isError) {
          complete = false;
        } else {
          const items = unwrapList(campRes, ['data', 'campaigns', 'entities', 'items']);
          for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const id = safeStr(item.id ?? item.campaign_id ?? item.platformCampaignId, 120);
            if (!id) continue;
            const currency = safeStr(item.currency || acctCurrency, 8).toUpperCase();
            if (!acctObservedCurrency && currency) acctObservedCurrency = currency;
            const effectiveStatus = safeStr(item.effective_status ?? item.review_status ?? '', 30);
            const status = normalizeMetaStatus(item.effective_status ?? item.status);
            const reviewStatus = /REJECT|DISAPPROVED|WITH_ISSUES/i.test(effectiveStatus) ? 'rejected' : effectiveStatus.toLowerCase();
            const budget = parseMetaBudget(item, currency);
            const metrics = extractMetaMetrics(item);
            const knownAds = adIdsByCampaign.get(id) ?? [];
            const inlineAdId = safeStr(item.platform_ad_id ?? item.ad_id ?? item.ads?.data?.[0]?.id, 120);
            if (inlineAdId && !knownAds.includes(inlineAdId)) {
              knownAds.unshift(inlineAdId);
              adIdsByCampaign.set(id, knownAds);
            }
            const adCount = finiteNum(item.ad_count ?? item.adCount) ?? (knownAds.length || (Array.isArray(item.ads?.data) ? item.ads.data.length : 0));
            const createdRaw = safeStr(item.created_time ?? item.start_time ?? item.created_at, 40);
            if (createdRaw && !Number.isNaN(Date.parse(createdRaw))) createdAtByCampaign.set(id, createdRaw);

            campaigns.push({
              platformCampaignId: id,
              platformAdAccountId: acct.id,
              platformAdAccountName: acct.name || acct.id,
              campaignName: safeStr(item.name ?? item.campaign_name ?? item.campaignName ?? id, 300),
              status,
              reviewStatus,
              goal: safeStr(item.objective ?? item.goal, 40),
              budget,
              currency,
              adCount,
              metrics,
            });

            acctSpendSum += metrics.spend ?? 0;
            acctImpSum += metrics.impressions ?? 0;
            acctClickSum += metrics.clicks ?? 0;
            acctConvSum += metrics.conversions ?? 0;

            if (status === 'rejected' || reviewStatus === 'rejected') {
              alerts.push(toAlert({
                id: `meta-mcp:rejected:${id}`,
                kind: 'ad_rejected',
                severity: 'error',
                entity: { level: 'campaign', name: safeStr(item.name ?? id, 200) },
                detectedAt: new Date().toISOString(),
                fix: { url: `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${encodeURIComponent(acct.id.replace(/^act_/, ''))}` },
              }));
            }

            // Si Meta incluyó desglose diario dentro de la campaña, acumularlo.
            const dailyList = Array.isArray(item.daily) ? item.daily : (Array.isArray(item.insights?.data) && item.insights.data.length > 1 ? item.insights.data : []);
            for (const d of dailyList) {
              const day = /^\d{4}-\d{2}-\d{2}/.test(String(d?.date_start ?? d?.date ?? d?.day ?? ''))
                ? String(d.date_start ?? d.date ?? d.day).slice(0, 10) : '';
              if (!day || day < from || day > to) continue;
              acctHasDaily = true;
              addDailyRow(acct.id, day, currency, finiteNum(d?.spend) ?? 0, finiteNum(d?.impressions) ?? 0, finiteNum(d?.clicks) ?? 0, finiteNum(d?.conversions) ?? 0);
            }
          }
        }
      }

      // 3. Tendencia diaria oficial (`ads_insights_performance_trend`), si está disponible en la cuenta.
      if (!acctHasDaily && hasTool('ads_insights_performance_trend')) {
        const trendArgs = buildMetaMcpAccountArgs(trendTool, { adAccountId: acct.id, from, until: to });
        const trendRes = await invokeMetaMcpTool(row.server_url, token, 'ads_insights_performance_trend', trendArgs).catch(() => null);
        if (trendRes && !trendRes.isError) {
          for (const d of unwrapList(trendRes, ['data', 'rows', 'trend', 'daily', 'items'])) {
            const rawDay = String(d?.date_start ?? d?.date ?? d?.day ?? '');
            const day = /^\d{4}-\d{2}-\d{2}/.test(rawDay) ? rawDay.slice(0, 10) : '';
            if (!day || day < from || day > to) continue;
            acctHasDaily = true;
            addDailyRow(
              acct.id,
              day,
              safeStr(d?.currency || acctObservedCurrency, 8).toUpperCase(),
              finiteNum(d?.spend) ?? 0,
              finiteNum(d?.impressions) ?? 0,
              finiteNum(d?.clicks) ?? 0,
              finiteNum(d?.conversions) ?? 0,
            );
          }
        }
      }

      // Respaldo: si no hubo serie diaria desglosada, el acumulado del periodo se anota el primer día de la ventana.
      // Así cuenta en el total de 30 días sin inflar «Gasto de hoy» ni los últimos 7 días.
      if (!acctHasDaily && (acctSpendSum > 0 || acctImpSum > 0 || acctClickSum > 0)) {
        addDailyRow(acct.id, from, acctObservedCurrency, acctSpendSum, acctImpSum, acctClickSum, acctConvSum);
      }

      // 4. Diagnóstico de errores de entrega (`ads_get_errors`), mejor esfuerzo.
      if (hasTool('ads_get_errors')) {
        const errArgs = buildMetaMcpAccountArgs(errorsTool, { adAccountId: acct.id });
        const errRes = await invokeMetaMcpTool(row.server_url, token, 'ads_get_errors', errArgs).catch(() => null);
        if (errRes && !errRes.isError) {
          for (const er of unwrapList(errRes, ['data', 'errors', 'issues', 'items']).slice(0, 20)) {
            const msg = safeStr(er?.message ?? er?.error_user_msg ?? er?.title ?? er?.description, 200);
            const rawKind = String(er?.kind ?? er?.type ?? er?.code ?? '').toLowerCase();
            const kind = /reject|disapprov/.test(rawKind + msg) ? 'ad_rejected'
              : /payment|billing|spend_limit/.test(rawKind + msg) ? 'payment'
              : /budget/.test(rawKind + msg) ? 'budget_limited'
              : 'delivery_issue';
            const eid = safeStr(er?.id ?? er?.entity_id ?? msg, 100);
            if (!eid) continue;
            alerts.push(toAlert({
              id: `meta-mcp:err:${acct.id}:${eid}`,
              kind,
              severity: kind === 'payment' || kind === 'ad_rejected' ? 'error' : 'warning',
              entity: { level: safeStr(er?.level ?? 'account', 20), name: safeStr(er?.entity_name ?? er?.name ?? msg ?? acct.name, 200) },
              detectedAt: safeStr(er?.detected_at ?? er?.created_time, 40) || new Date().toISOString(),
              fix: { url: `https://adsmanager.facebook.com/adsmanager/manage/campaigns?act=${encodeURIComponent(acct.id.replace(/^act_/, ''))}` },
            }));
          }
        }
      }
    }

    const dedupAlerts = [...new Map(alerts.filter((a) => a.id).map((a) => [a.id, a])).values()].slice(0, 50);
    const snap: AdSnapshot = {
      accounts: targetAccounts.map((a) => ({
        id: safeStr(a.id, 120),
        name: safeStr(a.name || a.id, 200),
        currency: safeStr(a.currency, 8).toUpperCase(),
        status: safeStr(a.status || 'active', 40),
      })),
      campaigns,
      complete,
      days: [...byDayKey.values()],
      alerts: dedupAlerts,
      from,
    };

    const saved = await writeSnapshot(conn, snap);
    if (!saved) return false;

    // 5. Espejo para el Revisor de campañas (`src/ads/judge.ts`): enlaza campañas activas/pausadas de Meta MCP con `ad_referrals`.
    await syncMetaMcpTrackedDrafts(accountId, conn.id, campaigns, adIdsByCampaign, createdAtByCampaign, complete);

    await query(
      `UPDATE meta_mcp_connections SET status = 'active', last_error = '', updated_at = now() WHERE account_id = $1`,
      [accountId],
    ).catch(() => undefined);
    return true;
  } catch (e: any) {
    const authErr = e instanceof MetaMcpError && e.code === 'auth';
    const msg = safeStr(e?.message ?? e, 300);
    await query(
      `UPDATE ad_connections SET status = $2, sync_error = $3, synced_at = now(), sync_started_at = NULL, updated_at = now() WHERE id = $1`,
      [conn.id, authErr ? 'needs_reconnect' : 'error', msg],
    ).catch(() => undefined);
    if (authErr) {
      await query(
        `UPDATE meta_mcp_connections SET status = 'expired', last_error = $2, updated_at = now() WHERE account_id = $1`,
        [accountId, msg],
      ).catch(() => undefined);
    }
    await logEvent({ level: 'warn', source: 'channel', message: `Meta Ads MCP: error al sincronizar campañas: ${msg}`, accountId }).catch(() => undefined);
    return false;
  }
}

/**
 * Objetivos de Meta con los que se arman los anuncios a WhatsApp: «Interacción» (`OUTCOME_ENGAGEMENT`, el de mensajes en
 * el esquema actual de Meta) y el antiguo `MESSAGES`. Ventas, tráfico, reconocimiento, clientes potenciales o apps
 * se siguen solo si ya trajeron chats de WhatsApp.
 */
export function isMessagingCampaign(goal: unknown): boolean {
  const g = String(goal ?? '').trim().toUpperCase();
  return g === 'OUTCOME_ENGAGEMENT' || g === 'ENGAGEMENT' || g.includes('MESSAG') || g.includes('WHATSAPP');
}

/** Anuncios que se siguen por campaña. */
const MAX_TRACKED_ADS = 500;

/**
 * Mantiene registros de seguimiento en `ad_whatsapp_drafts` para las campañas sincronizadas desde Meta Ads MCP,
 * de modo que el Auditor (`src/ads/judge.ts`) evalúe gasto real vs. chats (`ad_referrals`) y ventas del embudo,
 * y pueda pausar vía Meta Ads MCP sin depender de Zernio.
 */
async function syncMetaMcpTrackedDrafts(
  accountId: string,
  connectionId: string,
  campaigns: any[],
  adIdsByCampaign: Map<string, string[]>,
  createdAtByCampaign: Map<string, string>,
  complete = true,
): Promise<void> {
  const referrals = await query<{ platform_ad_id: string }>(
    `SELECT DISTINCT platform_ad_id FROM ad_referrals WHERE account_id = $1 AND platform_ad_id <> ''`,
    [accountId],
  );
  const referralSet = new Set(referrals.map((r) => r.platform_ad_id));
  const seenCampaignIds: string[] = [];
  let mirrored = 0;

  for (const c of campaigns) {
    const campId = safeStr(c.platformCampaignId, 120);
    const adAccountId = safeStr(c.platformAdAccountId, 120);
    if (!campId || !adAccountId) continue;
    const mappedStatus = c.status === 'active' ? 'launched' : c.status === 'paused' ? 'paused' : null;
    if (!mappedStatus) continue;
    const adIds = adIdsByCampaign.get(campId) ?? [];
    // El revisor mide costo por chat: solo se siguen campañas de mensajes o que ya trajeron chats de WhatsApp.
    // Una campaña de ventas o tráfico sin chats no es «mala», no apunta a WhatsApp.
    if (!isMessagingCampaign(c.goal) && !adIds.some((id) => referralSet.has(id))) continue;
    if (mirrored >= 50) continue;
    mirrored += 1;
    seenCampaignIds.push(campId);

    // Todos los anuncios de la campaña: el gasto es de todos, así que los chats también.
    const allAdIds = adIds.slice(0, MAX_TRACKED_ADS);
    const matchedAdId = adIds.find((id) => referralSet.has(id)) ?? adIds[0] ?? '';
    const name = safeStr(c.campaignName || campId, 120) || campId;
    const headline = safeStr(name, 60);
    // Sin presupuesto diario en la campaña (está en el conjunto de anuncios o es un total) se guarda «no se sabe».
    const budgetAmt = c.budget?.type === 'daily' && Number(c.budget.amount) > 0 ? Number(c.budget.amount) : null;
    const currency = safeStr(c.currency, 8).toUpperCase();
    const launchedAt = createdAtByCampaign.get(campId) ?? null;

    const existing = await queryOne<{ id: string; platform_ad_id: string }>(
      `SELECT id, platform_ad_id FROM ad_whatsapp_drafts
        WHERE account_id = $1 AND connection_id = $2 AND platform_campaign_id = $3
        LIMIT 1`,
      [accountId, connectionId, campId],
    );
    if (existing) {
      await query(
        `UPDATE ad_whatsapp_drafts
            SET name = $2, headline = $3, status = $4, daily_budget = $5, currency = $6,
                platform_ad_id = CASE WHEN $7 <> '' THEN $7 ELSE platform_ad_id END,
                -- Se conservan los que ya no vienen en la lista: su gasto y sus chats siguen contando en el periodo.
                platform_ad_ids = (SELECT coalesce(array_agg(x.id), '{}') FROM (
                  SELECT u.id FROM unnest($9::text[] || platform_ad_ids) WITH ORDINALITY u(id, n) GROUP BY u.id ORDER BY min(u.n) LIMIT $10) x),
                launched_at = COALESCE(launched_at, $8::timestamptz, now()),
                updated_at = now()
          WHERE id = $1`,
        [existing.id, name, headline, mappedStatus, budgetAmt, currency, matchedAdId, launchedAt, allAdIds, MAX_TRACKED_ADS],
      );
    } else {
      await query(
        `INSERT INTO ad_whatsapp_drafts (
           account_id, connection_id, ad_account_id, name, headline, body, daily_budget, currency,
           status, platform_campaign_id, platform_ad_id, launched_at, platform_ad_ids
         ) VALUES ($1, $2, $3, $4, $5, 'Sincronizada desde Meta Ads MCP', $6, $7, $8, $9, $10, COALESCE($11::timestamptz, now()), $12::text[])`,
        [accountId, connectionId, adAccountId, name, headline, budgetAmt, currency, mappedStatus, campId, matchedAdId, launchedAt, allAdIds],
      );
    }
  }

  // Con una lista incompleta (Meta falló en alguna cuenta) no se sabe qué desapareció: no se toca nada.
  if (!complete) return;
  // Si una campaña seguida desapareció o pasó a archivada/terminada, marcar su seguimiento como pausado para no juzgarla más.
  if (seenCampaignIds.length) {
    await query(
      `UPDATE ad_whatsapp_drafts SET status = 'paused', updated_at = now()
        WHERE account_id = $1 AND connection_id = $2 AND status = 'launched' AND platform_campaign_id <> ALL($3::text[])`,
      [accountId, connectionId, seenCampaignIds],
    );
  } else {
    await query(
      `UPDATE ad_whatsapp_drafts SET status = 'paused', updated_at = now()
        WHERE account_id = $1 AND connection_id = $2 AND status = 'launched'`,
      [accountId, connectionId],
    );
  }
}

