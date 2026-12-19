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
import crypto from 'node:crypto';
import fs from 'node:fs';
import { HttpError } from '../access.js';
import { ATTACHMENT_MAX_BYTES, attachmentAbsolutePath } from '../attachments.js';
import { metaConnectEnabled } from '../channels/meta-connect.js';
import { config } from '../config.js';
import { query, queryOne } from '../db.js';
import { logEvent } from '../logs.js';
import { decryptSecret, encryptSecret } from '../secret.js';
import { recordAdEvent } from './ads.js';
import { clearMetaMcpSession, fetchMetaMcpTools, invokeMetaMcpTool, MetaMcpError, normalizeMetaMcpUrl, type RemoteMcpTool } from './meta-mcp-client.js';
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
  'pages_manage_ads',
  'instagram_basic',
  'instagram_branded_content_ads_brand',
  'facebook_branded_content_ads_brand',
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

/**
 * Clasifica el riesgo efectivo de una herramienta de Meta Ads MCP tomando en cuenta el nombre,
 * las anotaciones del servidor MCP y (opcionalmente) los argumentos de la llamada concreta.
 */
export function classifyMetaMcpTool(
  tool: Pick<RemoteMcpTool, 'name' | 'annotations'>,
  args?: Record<string, unknown>,
): MetaMcpRisk {
  const n = tool.name.toLowerCase();
  const statusArg = typeof args?.status === 'string' ? args.status.trim().toUpperCase() : '';
  const nestedStatus = typeof (args?.fields as any)?.status === 'string' ? String((args?.fields as any).status).trim().toUpperCase() : '';
  const activating = statusArg === 'ACTIVE' || nestedStatus === 'ACTIVE';

  if (DELETE_OR_SENSITIVE_TOOLS.has(n) || /(?:^|_)delete(?:_|$)|(?:^|_)remove(?:_|$)/.test(n) || tool.annotations?.destructiveHint === true) {
    return 'delete';
  }
  if (SPEND_TOOLS.has(n) || (n === 'ads_update_entity' && activating) || (DRAFT_CREATE_TOOLS.has(n) && activating)) {
    return 'spend';
  }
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
  const root = result.structured;
  const rawList: any[] = Array.isArray(root)
    ? root
    : Array.isArray((root as any)?.data) ? (root as any).data
    : Array.isArray((root as any)?.ad_accounts) ? (root as any).ad_accounts
    : Array.isArray((root as any)?.accounts) ? (root as any).accounts
    : [];
  const out: DiscoveredAdAccount[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rawId = String(item.id ?? item.account_id ?? '').trim();
    if (!rawId) continue;
    const id = rawId.startsWith('act_') ? rawId : /^\d+$/.test(rawId) ? `act_${rawId}` : rawId;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: String(item.name ?? item.business_name ?? id).slice(0, 120),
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

  const abs = attachmentAbsolutePath(asset.file_path);
  const stat = await fs.promises.stat(abs).catch(() => null);
  if (!stat) throw new HttpError(400, 'El archivo de esa pieza ya no está disponible en el servidor.');
  const max = asset.kind === 'video' ? AD_VIDEO_MAX_BYTES : ATTACHMENT_MAX_BYTES;
  if (stat.size > max) throw new HttpError(400, `El archivo supera el máximo permitido (${Math.round(max / 1024 / 1024)} MB).`);

  const buffer = await fs.promises.readFile(abs);
  const ext = asset.format || (asset.kind === 'video' ? 'mp4' : 'jpg');
  const filename = String(asset.meta?.original_name || asset.file_path.split('/').pop() || `pieza.${ext}`).slice(0, 120);
  const mime = asset.kind === 'video' ? 'video/mp4' : ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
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
