import crypto from 'node:crypto';
import { hideProvider } from '../connection-name.js';
import { HttpError } from '../access.js';
import { scheduleJob } from '../automation/store.js';
import { ZernioBusyError } from '../channels/zernio-budget.js';
import { accountProfile, ZernioOwnershipError } from '../channels/zernio-connect.js';
import { accountInfo, clientFor, clientForAccount, disconnectAccount, listOf, ZernioError, zernioEnabled, type ZernioClient } from '../channels/zernio.js';
import { config } from '../config.js';
import { query, queryOne, withTransaction } from '../db.js';
import { logEvent } from '../logs.js';

/**
 * Anuncios de todas las redes por Zernio Ads. El negocio conecta su administrador de anuncios de cada red (con la misma
 * llave de la plataforma y su mismo perfil de Zernio); Riverrun guarda una foto de sus cuentas publicitarias, campañas,
 * gasto diario y problemas, y la pantalla Anuncios la lee sin llamar a Zernio en cada visita.
 *
 * Igual que con las redes: una cuenta de anuncios solo se guarda si Zernio confirma que está en el perfil de ESE negocio
 * (leído de la base, nunca de la URL) y es de la red elegida.
 */

export interface AdNetwork {
  id: string;
  label: string;
  /** Red en `GET /v1/connect/{red}/ads`. */
  connect: string;
  /** Plataforma de la cuenta de anuncios que crea Zernio. */
  platform: string;
  /** Red de publicaciones que comparte la autorización (Meta, LinkedIn, Pinterest) o que se necesita antes (X). */
  parent?: string;
  parentRequired?: boolean;
}

export const AD_NETWORKS: readonly AdNetwork[] = [
  { id: 'meta', label: 'Meta (Facebook e Instagram)', connect: 'facebook', platform: 'metaads', parent: 'facebook' },
  { id: 'google', label: 'Google Ads', connect: 'googleads', platform: 'googleads' },
  { id: 'tiktok', label: 'TikTok', connect: 'tiktok', platform: 'tiktokads', parent: 'tiktok' },
  { id: 'linkedin', label: 'LinkedIn', connect: 'linkedin', platform: 'linkedinads', parent: 'linkedin' },
  { id: 'pinterest', label: 'Pinterest', connect: 'pinterest', platform: 'pinterestads', parent: 'pinterest' },
  { id: 'x', label: 'X (Twitter)', connect: 'twitter', platform: 'xads', parent: 'twitter', parentRequired: true },
  { id: 'reddit', label: 'Reddit', connect: 'redditads', platform: 'redditads' },
  { id: 'microsoft', label: 'Microsoft Advertising (Bing)', connect: 'microsoftads', platform: 'microsoftads' },
  { id: 'snapchat', label: 'Snapchat', connect: 'snapchatads', platform: 'snapchatads' },
];
export const adNetworkOf = (id: string) => AD_NETWORKS.find((n) => n.id === id);

/** Días de cifras que se guardan y se muestran. */
export const AD_WINDOW_DAYS = 30;
/** Cada cuánto se vuelve a traer una conexión. */
const SYNC_EVERY_MS = 3600_000;
const SESSION_TTL_MS = 30 * 60_000;
const MAX_CAMPAIGN_PAGES = 10;
const CAMPAIGN_PAGE = 100;
const MAX_ALERTS = 50;
/** Campañas que se muestran (las de más gasto); la pantalla dice cuántas hay en total. */
const MAX_SHOWN_CAMPAIGNS = 500;

const hashOf = (token: string) => crypto.createHash('sha256').update(token).digest('hex');
const utcDay = (offsetDays: number) => new Date(Date.now() + offsetDays * 86400_000).toISOString().slice(0, 10);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);
/** Texto de Zernio: sin caracteres de control (un NUL rompe PostgreSQL) y sin cortar una letra a la mitad. */
const str = (v: unknown, max = 300) => {
  const t = (typeof v === 'string' ? v : v == null ? '' : String(v)).replace(/[\u0000-\u001f\u007f]/g, ' ');
  return [...t].slice(0, max).join('').replace(/[\uD800-\uDFFF]/gu, '');
};

/* ------------------------------ Conectar ------------------------------ */

export type AdConnectResult = { kind: 'oauth'; authUrl: string } | { kind: 'connected'; id: string };

/** La red de publicaciones del negocio que comparte la autorización con la de anuncios (si la tiene conectada). */
async function parentAccount(accountId: string, platform: string): Promise<string> {
  const row = await queryOne<{ zernio_account_id: string }>(
    `SELECT zernio_account_id FROM social_accounts WHERE account_id = $1 AND via = 'zernio' AND platform = $2 AND status = 'active' ORDER BY connected_at LIMIT 1`, [accountId, platform]);
  return row?.zernio_account_id ?? '';
}

/**
 * Empieza a conectar los anuncios de una red. Si la red ya tiene la autorización (Meta, LinkedIn y Pinterest la comparten
 * con la red conectada), queda conectada en el momento; si no, devuelve la página donde se autoriza.
 */
export async function startAdsConnect(accountId: string, networkId: string, userId: string | null): Promise<AdConnectResult> {
  const net = adNetworkOf(networkId);
  if (!net) throw new HttpError(400, 'Elige una red válida');
  if (!config.publicBaseUrl.startsWith('https://')) throw new HttpError(400, 'Para conectar redes se necesita HTTPS: define PUBLIC_BASE_URL con tu dominio (https://...)');
  const parent = net.parent ? await parentAccount(accountId, net.parent) : '';
  if (net.parentRequired && !parent) throw new HttpError(400, `Primero conecta tu cuenta de ${net.label} en Conexiones; después conecta sus anuncios.`);
  const profileId = await accountProfile(accountId);
  await query(`DELETE FROM zernio_connect_sessions WHERE expires_at < now() - interval '1 day'`);
  const token = crypto.randomBytes(24).toString('base64url');
  await query(
    `INSERT INTO zernio_connect_sessions (state_hash, account_id, platform, created_by, kind, options, expires_at)
     VALUES ($1, $2, $3, $4, 'panel', $5, now() + make_interval(secs => $6))`,
    [hashOf(token), accountId, `ads:${net.id}`, userId, JSON.stringify({ profile_id: profileId }), SESSION_TTL_MS / 1000]);
  const q = new URLSearchParams({ profileId, redirect_url: `${config.publicBaseUrl}/zernio/ads-return/${token}` });
  if (parent) q.set('accountId', parent);
  const r = await clientForAccount(accountId).call<any>('GET', `/connect/${encodeURIComponent(net.connect)}/ads?${q}`);
  if (r?.alreadyConnected && r?.accountId) {
    await query(`UPDATE zernio_connect_sessions SET used_at = now() WHERE state_hash = $1`, [hashOf(token)]);
    return { kind: 'connected', id: await saveAdConnection(accountId, net, String(r.accountId), profileId, userId) };
  }
  const authUrl = String(r?.authUrl ?? r?.url ?? '');
  if (!/^https:\/\//i.test(authUrl)) throw new Error('La conexión con las redes no devolvió la página para autorizar los anuncios');
  return { kind: 'oauth', authUrl };
}

export type AdFinishCode = 'ok' | 'not_yours' | 'in_use' | 'cancelled' | 'expired' | 'error' | 'invalid';

/** Zernio regresó de la autorización: el estado sirve una sola vez y la cuenta de la URL se confirma con Zernio. */
export async function finishAdsConnect(token: string, q: Record<string, string | undefined>): Promise<{ code: AdFinishCode; accountId: string | null }> {
  if (!token || token.length > 100) return { code: 'invalid', accountId: null };
  const session = await queryOne<{ id: string; account_id: string; platform: string; created_by: string | null; options: any; fresh: boolean }>(
    `UPDATE zernio_connect_sessions SET used_at = now() WHERE state_hash = $1 AND used_at IS NULL AND platform LIKE 'ads:%' AND kind = 'panel'
     RETURNING id, account_id, platform, created_by, options, expires_at > now() AS fresh`, [hashOf(token)]);
  if (!session) return { code: 'invalid', accountId: null };
  if (!session.fresh) return { code: 'expired', accountId: session.account_id };
  const net = adNetworkOf(session.platform.slice(4));
  if (!net) return { code: 'invalid', accountId: session.account_id };
  if (q.error || !q.accountId || String(q.accountId).length > 100) {
    await logEvent({ level: 'warn', source: 'channel', message: `Anuncios: no se completó la conexión de ${net.label}${q.error ? ` (${str(q.error, 80)})` : ''}`, accountId: session.account_id });
    return { code: q.error ? 'cancelled' : 'error', accountId: session.account_id };
  }
  try {
    const profileId = str(session.options?.profile_id) || (await accountProfile(session.account_id));
    await saveAdConnection(session.account_id, net, String(q.accountId), profileId, session.created_by);
    return { code: 'ok', accountId: session.account_id };
  } catch (e: any) {
    if (e instanceof ZernioOwnershipError) return { code: e.code, accountId: session.account_id };
    await logEvent({ level: 'error', source: 'channel', message: `Anuncios: no se pudo guardar la conexión de ${net.label}: ${e?.message ?? e}`, accountId: session.account_id });
    return { code: 'error', accountId: session.account_id };
  }
}

/** Guarda la conexión de anuncios si Zernio confirma que está en el perfil del negocio y es de la red elegida. */
export async function saveAdConnection(accountId: string, net: AdNetwork, zernioAccountId: string, profileId: string, userId: string | null): Promise<string> {
  const info = await accountInfo(clientFor(), profileId, zernioAccountId);
  if (!info || info.platform !== net.platform) {
    await logEvent({ level: 'warn', source: 'channel', message: 'Anuncios: la cuenta devuelta no pertenece al perfil de este negocio; no se conectó', accountId, details: { account: zernioAccountId } });
    throw new ZernioOwnershipError('not_yours', 'Esa cuenta de anuncios no pertenece a este negocio. Vuelve a pulsar «Conectar» e inicia sesión con la cuenta correcta.');
  }
  const row = await queryOne<{ id: string }>(
    `INSERT INTO ad_connections (account_id, zernio_account_id, profile_id, network, platform, username, display_name, status, connected_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8)
     ON CONFLICT (zernio_account_id) DO UPDATE SET profile_id = $3, network = $4, platform = $5, username = $6, display_name = $7, status = 'active',
       sync_error = '', updated_at = now()
     WHERE ad_connections.account_id = $1 RETURNING id`,
    [accountId, zernioAccountId, profileId, net.id, net.platform, info.username, info.displayName, userId]);
  if (!row) throw new ZernioOwnershipError('in_use', 'Esa cuenta de anuncios ya está conectada en otro negocio.');
  await recordAdEventSafe({ accountId, connectionId: row.id, network: net.id, kind: 'connected', name: info.displayName || info.username, userId });
  await queueAdSync(accountId, row.id, 0);
  await logEvent({ level: 'info', source: 'channel', message: `Anuncios: ${net.label} conectado${info.username ? ` (${info.username})` : ''}`, accountId });
  return row.id;
}

/** Desconecta los anuncios de una red: primero en Zernio (si falla, no se toca nada) y luego aquí, con sus cifras. */
export async function disconnectAdConnection(accountId: string, id: string, userId: string | null = null) {
  const row = await queryOne<{ zernio_account_id: string; network: string; platform: string; display_name: string; username: string }>(
    `SELECT zernio_account_id, network, platform, display_name, username FROM ad_connections WHERE id = $1 AND account_id = $2`, [id, accountId]);
  if (!row) throw new HttpError(404, 'Conexión de anuncios no encontrada');
  if (row.platform === 'meta_mcp') {
    const { disconnectMetaMcp } = await import('./meta-mcp.js');
    await disconnectMetaMcp(accountId);
    await recordAdEventSafe({ accountId, connectionId: null, network: row.network, kind: 'disconnected', name: row.display_name || 'Meta Ads MCP', userId });
    return;
  }
  await disconnectAccount(clientFor(), row.zernio_account_id).catch((e) => {
    if (e instanceof ZernioError && e.status === 404) return;
    throw new HttpError(502, `No se pudo desconectar la cuenta; inténtalo de nuevo en unos minutos (${e?.message ?? e})`);
  });
  await query(`DELETE FROM ad_connections WHERE id = $1 AND account_id = $2`, [id, accountId]);
  await recordAdEventSafe({ accountId, connectionId: null, network: row.network, kind: 'disconnected', name: row.display_name || row.username, userId });
  await logEvent({ level: 'warn', source: 'admin', message: `Anuncios: ${adNetworkOf(row.network)?.label ?? row.network} desconectado`, accountId });
}

/* ------------------------------ Historia (Actividad) ------------------------------ */

export type AdEventKind = 'connected' | 'disconnected' | 'created' | 'status' | 'budget' | 'removed';
interface AdEventInput {
  accountId: string; connectionId: string | null; network: string; kind: AdEventKind;
  campaignId?: string; name?: string; before?: string; after?: string; currency?: string; userId?: string | null;
}

/** Anota un cambio de anuncios para la pantalla Actividad. */
export async function recordAdEvent(e: AdEventInput): Promise<void> {
  await query(
    `INSERT INTO ad_events (account_id, connection_id, network, kind, campaign_id, name, before, after, currency, user_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [e.accountId, e.connectionId, str(e.network, 20) || 'otra', e.kind, str(e.campaignId, 120), str(e.name, 300), str(e.before, 40), str(e.after, 40), str(e.currency, 8), e.userId ?? null]);
}

/** Igual, pero una falla al anotar no deshace lo que ya se hizo (conectar, desconectar, sincronizar): solo se registra. */
async function recordAdEventSafe(e: AdEventInput): Promise<void> {
  try {
    await recordAdEvent(e);
  } catch (err: any) {
    await logEvent({ level: 'error', source: 'channel', message: `Anuncios: no se pudo anotar en Actividad (${e.kind}): ${err?.message ?? err}`, accountId: e.accountId });
  }
}

interface StoredCampaign { platform_id: string; name: string; status: string; budget_amount: string | null; currency: string }
const budgetText = (v: unknown) => (v === null || v === undefined || v === '' ? '' : String(Number(v)));

/**
 * Lo que cambió entre la foto guardada y la nueva: campañas nuevas, cambios de estado y de presupuesto, y las que ya no
 * están (solo si la lista llegó completa). La primera sincronización no anota «nuevas»: serían todas las de la cuenta.
 */
export function diffCampaigns(before: StoredCampaign[], after: { id: string; name: string; status: string; budget: string; currency: string }[], firstSync: boolean, complete: boolean) {
  const old = new Map(before.map((c) => [c.platform_id, c]));
  const events: Omit<AdEventInput, 'accountId' | 'connectionId' | 'network'>[] = [];
  for (const c of after) {
    const prev = old.get(c.id);
    if (!prev) { if (!firstSync) events.push({ kind: 'created', campaignId: c.id, name: c.name, after: c.status, currency: c.currency }); continue; }
    if (prev.status !== c.status) events.push({ kind: 'status', campaignId: c.id, name: c.name, before: prev.status, after: c.status, currency: c.currency });
    if (budgetText(prev.budget_amount) !== c.budget && c.budget !== '') events.push({ kind: 'budget', campaignId: c.id, name: c.name, before: budgetText(prev.budget_amount), after: c.budget, currency: c.currency });
  }
  if (complete) {
    const now = new Set(after.map((c) => c.id));
    for (const p of before) if (!now.has(p.platform_id)) events.push({ kind: 'removed', campaignId: p.platform_id, name: p.name, before: p.status, currency: p.currency });
  }
  return events;
}

/* ------------------------------ Sincronizar ------------------------------ */

export const queueAdSync = (accountId: string, connectionId: string, delayMs = 0) =>
  scheduleJob({ account_id: accountId, type: 'ads_sync', payload: { connection_id: connectionId }, run_at: new Date(Date.now() + delayMs), dedupe_key: `ads_sync:${connectionId}` });

/** Problemas que señala Zernio, en palabras del negocio (Zernio los da en inglés). */
const ALERT_TITLES: Record<string, string> = {
  ad_rejected: 'La red rechazó un anuncio',
  delivery_issue: 'Una campaña tiene problemas para mostrarse',
  payment: 'La cuenta publicitaria tiene un problema de pago',
  budget_limited: 'Una campaña se acabó su presupuesto del día',
  spend_no_results: 'Una campaña gasta y no consigue resultados',
  connection_lost: 'Hay que volver a conectar los anuncios de esta red',
  sync_failing: 'No se pudieron traer los datos de una cuenta publicitaria',
};

/** Páginas de las redes donde se resuelve un problema de anuncios (pagos, cuentas, anuncios rechazados). */
const FIX_DOMAINS = ['facebook.com', 'ads.google.com', 'ads.tiktok.com', 'linkedin.com', 'pinterest.com', 'ads.x.com', 'ads.reddit.com', 'ads.microsoft.com', 'ads.snapchat.com'];
/** Solo enlaces https a las redes conocidas (nunca el panel de Zernio ni otro sitio). */
const safeFixUrl = (u: unknown) => {
  try {
    const raw = String(u ?? '');
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    const ok = raw.length <= 500 && url.protocol === 'https:' && !url.username && !url.password && FIX_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
    return ok ? url.toString() : '';
  } catch {
    return '';
  }
};

export const toAlert = (a: any) => ({
  // Clave estable para el panel, sin el id de Zernio.
  id: a?.id ? crypto.createHash('sha256').update(String(a.id)).digest('base64url').slice(0, 16) : '',
  kind: str(a?.kind, 40),
  severity: ['error', 'warning', 'info'].includes(a?.severity) ? a.severity : 'warning',
  title: ALERT_TITLES[a?.kind] ?? 'Hay algo que revisar en tus anuncios',
  level: str(a?.entity?.level, 20),
  name: str(a?.entity?.name, 200),
  detected_at: str(a?.detectedAt, 40) || null,
  fix_url: safeFixUrl(a?.fix?.url),
});

/** Cifras de una campaña que se guardan (lo que la red no da queda vacío, no en cero). */
const toMetrics = (m: any) => Object.fromEntries(
  ['spend', 'impressions', 'reach', 'clicks', 'ctr', 'cpc', 'cpm', 'conversions', 'costPerConversion', 'roas']
    .map((k) => [k, num(m?.[k])]).filter(([, v]) => v !== null));

/** Todas las páginas de campañas (como máximo MAX_CAMPAIGN_PAGES) y si la lista quedó completa. */
async function listCampaigns(client: ZernioClient, zid: string, from: string, to: string): Promise<{ items: any[]; complete: boolean }> {
  const items: any[] = [];
  for (let page = 1; page <= MAX_CAMPAIGN_PAGES; page++) {
    const q = new URLSearchParams({ accountId: zid, fromDate: from, toDate: to, status: 'not_deleted', includeEmpty: 'true', limit: String(CAMPAIGN_PAGE), page: String(page) });
    const r = await client.call<any>('GET', `/ads/campaigns?${q}`);
    if (!Array.isArray(r?.campaigns)) throw new ShapeError('campañas');
    items.push(...r.campaigns);
    const pages = num(r?.pagination?.pages);
    // Completa solo si Zernio dice cuántas páginas hay, o si esta página vino incompleta (es la última).
    if (pages !== null ? page >= pages : r.campaigns.length < CAMPAIGN_PAGE) return { items, complete: true };
  }
  return { items, complete: false };
}

/** Zernio respondió con una forma que no se conoce: no se borra nada con esa respuesta. */
class ShapeError extends Error {
  constructor(what: string) { super(`La conexión con las redes respondió sin la lista de ${what}`); }
}

const int = (v: unknown, max = Number.MAX_SAFE_INTEGER) => Math.min(Math.max(Math.trunc(num(v) ?? 0), 0), max);
const INT32 = 2 ** 31 - 1;

export interface AdSnapshot {
  accounts: { id: string; name: string; currency: string; status: string }[];
  campaigns: any[];
  complete: boolean;
  days: { ad_account_id: string; day: string; currency: string; spend: number; impressions: number; clicks: number; conversions: number }[];
  alerts: ReturnType<typeof toAlert>[];
  from: string;
}

/** Lo que hay en Zernio de una conexión (sin tocar la base). Una forma desconocida falla en vez de borrar datos. */
async function fetchSnapshot(client: ZernioClient, zid: string): Promise<AdSnapshot> {
  const from = utcDay(-(AD_WINDOW_DAYS - 1));
  const to = utcDay(0);
  const id = encodeURIComponent(zid);
  const acc = await client.call<any>('GET', `/ads/accounts?accountId=${id}`);
  if (!Array.isArray(acc?.accounts)) throw new ShapeError('cuentas publicitarias');
  const accounts = acc.accounts.map((a: any) => ({ id: str(a?.id, 120), name: str(a?.name, 200), currency: str(a?.currency, 8).toUpperCase(), status: str(a?.accountStatus ?? a?.status ?? a?.approvalStatus, 40) }))
    .filter((a: { id: string }) => a.id);
  const { items, complete } = await listCampaigns(client, zid, from, to);
  const timeline = await client.call<any>('GET', `/ads/timeline?${new URLSearchParams({ accountId: zid, fromDate: from, toDate: to, breakdown: 'adAccount' })}`);
  if (!Array.isArray(timeline?.rows)) throw new ShapeError('gasto diario');
  // Una fila por cuenta y día (si Zernio repite una, cuenta la última).
  const byKey = new Map<string, AdSnapshot['days'][number]>();
  for (const d of timeline.rows) {
    const day = /^\d{4}-\d{2}-\d{2}/.test(str(d?.date)) ? str(d.date).slice(0, 10) : null;
    if (!day) continue;
    const row = { ad_account_id: str(d?.adAccountId, 120), day, currency: str(d?.currency, 8).toUpperCase(), spend: Math.max(0, num(d?.spend) ?? 0), impressions: int(d?.impressions), clicks: int(d?.clicks), conversions: Math.max(0, num(d?.conversions) ?? 0) };
    byKey.set(`${row.ad_account_id}|${day}`, row);
  }
  const alerts = listOf(await client.call<any>('GET', `/ads/alerts?accountId=${id}`), 'alerts').map(toAlert).filter((a) => a.id).slice(0, MAX_ALERTS);
  return { accounts, campaigns: items, complete, days: [...byKey.values()], alerts, from };
}

/** Escribe la foto en una sola transacción: o queda toda, o nada. Si la conexión ya no existe (se desconectó), no escribe. */
export async function writeSnapshot(conn: { id: string; account_id: string }, snap: AdSnapshot): Promise<boolean> {
  let events: AdEventInput[] = [];
  const saved = await withTransaction(async (db) => {
    // Bloquea la conexión: dos sincronizaciones de la misma conexión escriben una después de la otra.
    const own = await db.query(`SELECT network, synced_at FROM ad_connections WHERE id = $1 FOR UPDATE`, [conn.id]);
    if (!own.rowCount) return false;
    const { network, synced_at: syncedAt } = own.rows[0];
    const stored = (await db.query(`SELECT platform_id, name, status, budget_amount, currency FROM ad_campaigns WHERE connection_id = $1`, [conn.id])).rows as StoredCampaign[];
    const fresh: { id: string; name: string; status: string; budget: string; currency: string }[] = [];
    for (const a of snap.accounts) {
      await db.query(
        `INSERT INTO ad_accounts (connection_id, account_id, platform_id, name, currency, status) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (connection_id, platform_id) DO UPDATE SET name = $4, currency = $5, status = $6, updated_at = now()`,
        [conn.id, conn.account_id, a.id, a.name, a.currency, a.status]);
    }
    await db.query(`DELETE FROM ad_accounts WHERE connection_id = $1 AND platform_id <> ALL($2::text[])`, [conn.id, snap.accounts.map((a) => a.id)]);
    const seen = new Set<string>();
    for (const c of snap.campaigns) {
      const id = str(c?.platformCampaignId ?? c?._id, 120);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const budget = c?.budget ?? c?.campaignBudget ?? null;
      await db.query(
        `INSERT INTO ad_campaigns (connection_id, account_id, platform_id, ad_account_id, ad_account_name, name, status, review_status, goal, budget_amount, budget_type, currency, ad_count, metrics)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (connection_id, platform_id) DO UPDATE SET ad_account_id = $4, ad_account_name = $5, name = $6, status = $7, review_status = $8, goal = $9,
           budget_amount = $10, budget_type = $11, currency = $12, ad_count = $13, metrics = $14, updated_at = now()`,
        [conn.id, conn.account_id, id, str(c?.platformAdAccountId, 120), str(c?.platformAdAccountName, 200), str(c?.campaignName, 300), str(c?.status, 30),
          str(c?.reviewStatus, 30), str(c?.goal, 40), num(budget?.amount), str(budget?.type, 20), str(c?.currency, 8).toUpperCase(), int(c?.adCount, INT32),
          JSON.stringify(toMetrics(c?.metrics))]);
      fresh.push({ id, name: str(c?.campaignName, 300), status: str(c?.status, 30), budget: budgetText(num(budget?.amount)), currency: str(c?.currency, 8).toUpperCase() });
    }
    // Sin foto anterior (primera vez, o la primera falló) no se anotan «nuevas»: serían todas las de la cuenta.
    events = diffCampaigns(stored, fresh, !syncedAt || !stored.length, snap.complete).map((e) => ({ ...e, accountId: conn.account_id, connectionId: conn.id, network }));
    // Solo con la lista completa se borra lo que ya no está en la red.
    if (snap.complete) await db.query(`DELETE FROM ad_campaigns WHERE connection_id = $1 AND platform_id <> ALL($2::text[])`, [conn.id, [...seen]]);
    // El gasto diario del periodo se reemplaza entero (las redes corrigen cifras de días pasados).
    await db.query(`DELETE FROM ad_daily WHERE connection_id = $1 AND (day >= $2::date OR day < $3::date)`, [conn.id, snap.from, utcDay(-(AD_WINDOW_DAYS + 7))]);
    for (const d of snap.days) {
      await db.query(
        `INSERT INTO ad_daily (connection_id, account_id, ad_account_id, day, currency, spend, impressions, clicks, conversions) VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9)`,
        [conn.id, conn.account_id, d.ad_account_id, d.day, d.currency, d.spend, d.impressions, d.clicks, d.conversions]);
    }
    await db.query(`UPDATE ad_connections SET status = 'active', alerts = $2, sync_error = '', synced_at = now(), sync_started_at = NULL, updated_at = now() WHERE id = $1`,
      [conn.id, JSON.stringify(snap.alerts)]);
    return true;
  });
  // La historia se anota después de guardar: si falla, las cifras ya quedaron al día.
  for (const e of events) await recordAdEventSafe(e);
  return saved;
}

/**
 * Trae de Zernio (o de Meta Ads MCP cuando `platform = 'meta_mcp'`) las cuentas publicitarias, campañas (30 días),
 * gasto diario y problemas de una conexión y los guarda de una vez.
 */
export async function syncAdConnection(connectionId: string, client: ZernioClient = clientFor(null, 'background')): Promise<void> {
  const conn = await queryOne<{ id: string; account_id: string; zernio_account_id: string; profile_id: string; platform: string }>(
    `UPDATE ad_connections SET sync_started_at = now() WHERE id = $1 RETURNING id, account_id, zernio_account_id, profile_id, platform`, [connectionId]);
  if (!conn) return;
  if (conn.platform === 'meta_mcp') {
    const { syncMetaMcpSnapshot } = await import('./meta-mcp.js');
    await syncMetaMcpSnapshot(conn.account_id);
    return;
  }
  if (!zernioEnabled()) {
    await query(`UPDATE ad_connections SET sync_started_at = NULL WHERE id = $1`, [conn.id]).catch(() => undefined);
    return;
  }
  try {
    await writeSnapshot(conn, await fetchSnapshot(client, conn.zernio_account_id));
  } catch (e: any) {
    // Zernio ocupado: se vuelve a intentar en un minuto, sin marcar error ni dejar «actualizando» colgado.
    if (e instanceof ZernioBusyError) {
      await query(`UPDATE ad_connections SET sync_started_at = NULL WHERE id = $1`, [conn.id]);
      await queueAdSync(conn.account_id, conn.id, 60_000);
      return;
    }
    // Un 404 solo es «ya no existe» si la cuenta tampoco está en el perfil del negocio (no por una ruta que cambió).
    const gone = e instanceof ZernioError && e.status === 404
      && !(await accountInfo(client, conn.profile_id, conn.zernio_account_id).catch(() => ({} as any)));
    const billing = e instanceof ZernioError && e.status === 402;
    const why = gone ? 'Esta conexión de anuncios ya no existe; vuelve a conectarla.'
      : billing ? 'La cuenta de conexión de la plataforma necesita un método de pago para traer anuncios.'
        : 'No se pudieron traer los anuncios en la última revisión.';
    await query(`UPDATE ad_connections SET status = $2, sync_error = $3, synced_at = now(), sync_started_at = NULL, updated_at = now() WHERE id = $1`,
      [conn.id, gone ? 'needs_reconnect' : 'error', why]);
    await logEvent({ level: billing ? 'error' : 'warn', source: 'channel', message: `Anuncios: ${why} (${e?.message ?? e})`, accountId: conn.account_id });
  }
}

/** Cada hora: programa la sincronización de las conexiones que tocan (Zernio y Meta Ads MCP). */
export async function queueDueAdSyncs(limit = 200): Promise<number> {
  const zernio = zernioEnabled();
  const metaMcp = config.metaAdsMcp.enabled;
  if (!zernio && !metaMcp) return 0;
  const rows = await query<{ id: string; account_id: string }>(
    `SELECT c.id, c.account_id FROM ad_connections c JOIN accounts a ON a.id = c.account_id
      WHERE a.active AND c.status <> 'needs_reconnect'
        AND (($3 AND c.platform <> 'meta_mcp') OR ($4 AND c.platform = 'meta_mcp'))
        AND (c.synced_at IS NULL OR c.synced_at < now() - make_interval(secs => $1))
      ORDER BY c.synced_at NULLS FIRST LIMIT $2`, [SYNC_EVERY_MS / 1000 - 300, limit, zernio, metaMcp]);
  for (const [i, r] of rows.entries()) await queueAdSync(r.account_id, r.id, i * 2000);
  return rows.length;
}

export function startAdsSync(intervalMs = SYNC_EVERY_MS) {
  const run = () => void queueDueAdSyncs().catch((e) => logEvent({ level: 'warn', source: 'channel', message: `Anuncios: ${e?.message ?? e}` }));
  setTimeout(run, 5 * 60_000).unref();
  setInterval(run, intervalMs).unref();
}

/* ------------------------------ Lo que ve el negocio ------------------------------ */

type Money = Record<string, number>;
const addTo = (m: Money, currency: string, v: number) => { const k = currency || '—'; m[k] = Math.round(((m[k] ?? 0) + v) * 100) / 100; };

/**
 * Pantalla Anuncios: conexiones, gasto de hoy / 7 / 30 días por moneda (nunca se convierten monedas), cifras por red,
 * campañas de todas las redes y problemas. Sin ids de Zernio.
 */
export async function adsOverview(accountId: string) {
  const conns = await query<any>(
    `SELECT id, network, username, display_name, status, alerts, sync_error, synced_at, sync_started_at, connected_at FROM ad_connections WHERE account_id = $1 ORDER BY connected_at, id`, [accountId]);
  const daily = await query<{ connection_id: string; day: string; currency: string; spend: string; impressions: string; clicks: string; conversions: string }>(
    `SELECT connection_id, to_char(day, 'YYYY-MM-DD') AS day, currency, spend, impressions, clicks, conversions FROM ad_daily
      WHERE account_id = $1 AND day > $2::date ORDER BY day`, [accountId, utcDay(-AD_WINDOW_DAYS)]);
  const campaigns = await query<any>(
    `SELECT c.connection_id, c.platform_id, c.ad_account_name, c.name, c.status, c.review_status, c.goal, c.budget_amount, c.budget_type, c.currency, c.ad_count, c.metrics, k.network
       FROM ad_campaigns c JOIN ad_connections k ON k.id = c.connection_id WHERE c.account_id = $1
      ORDER BY coalesce((c.metrics->>'spend')::numeric, 0) DESC, c.name LIMIT $2`, [accountId, MAX_SHOWN_CAMPAIGNS]);
  const total = (await queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM ad_campaigns WHERE account_id = $1`, [accountId]))?.n ?? 0;
  const today = utcDay(0);
  const week = utcDay(-6);
  const spend = { today: {} as Money, week: {} as Money, month: {} as Money };
  const byConn = new Map<string, { spend: Money; impressions: number; clicks: number; conversions: number }>();
  const series = new Map<string, Money>();
  for (const d of daily) {
    const v = Number(d.spend) || 0;
    addTo(spend.month, d.currency, v);
    if (d.day >= week) addTo(spend.week, d.currency, v);
    if (d.day === today) addTo(spend.today, d.currency, v);
    const c = byConn.get(d.connection_id) ?? { spend: {}, impressions: 0, clicks: 0, conversions: 0 };
    addTo(c.spend, d.currency, v);
    c.impressions += Number(d.impressions) || 0;
    c.clicks += Number(d.clicks) || 0;
    c.conversions += Number(d.conversions) || 0;
    byConn.set(d.connection_id, c);
    const s = series.get(d.day) ?? {};
    addTo(s, d.currency, v);
    series.set(d.day, s);
  }
  const label = (network: string) => adNetworkOf(network)?.label ?? network;
  // Clave de la campaña para el panel (sin ids de la red ni de Zernio).
  const keyOf = (c: any) => crypto.createHash('sha256').update(`${c.connection_id}:${c.platform_id}`).digest('base64url').slice(0, 16);
  const SEVERITY = ['error', 'warning', 'info'];
  return {
    enabled: zernioEnabled(),
    window_days: AD_WINDOW_DAYS,
    networks: AD_NETWORKS.map((n) => ({ id: n.id, label: n.label, needs_social: !!n.parentRequired })),
    connections: conns.map((c) => {
      const totals = byConn.get(c.id) ?? { spend: {}, impressions: 0, clicks: 0, conversions: 0 };
      return {
        id: c.id, network: c.network, label: label(c.network), name: c.display_name || c.username || label(c.network), status: c.status,
        error: hideProvider(c.sync_error || ''), synced_at: c.synced_at, syncing: !!c.sync_started_at && (!c.synced_at || c.sync_started_at > c.synced_at),
        alerts: Array.isArray(c.alerts) ? c.alerts.length : 0, totals: { ...totals, conversions: Math.round(totals.conversions * 100) / 100 },
      };
    }),
    spend,
    series: [...series.entries()].map(([day, s]) => ({ day, spend: s })),
    campaigns_total: total,
    campaigns: campaigns.map((c) => ({
      key: keyOf(c), network: c.network, network_label: label(c.network), ad_account: c.ad_account_name, name: c.name, status: c.status, review_status: c.review_status,
      goal: c.goal, budget: c.budget_amount == null ? null : { amount: Number(c.budget_amount), type: c.budget_type }, currency: c.currency, ads: c.ad_count, metrics: c.metrics ?? {},
    })),
    alerts: conns.flatMap((c) => (Array.isArray(c.alerts) ? c.alerts : []).map((a: any) => ({ ...a, network: c.network, network_label: label(c.network) })))
      .sort((a, b) => SEVERITY.indexOf(a.severity) - SEVERITY.indexOf(b.severity)),
  };
}

