import crypto from 'node:crypto';
import { HttpError } from '../access.js';
import { config } from '../config.js';
import { query, queryOne, withTransaction } from '../db.js';
import { logEvent } from '../logs.js';
import { decryptSecret, encryptSecret } from '../secret.js';
import { metaGraph } from './meta-graph.js';

/**
 * Conectar páginas de Facebook y su Instagram para publicar directo, sin Zernio. Es para las cuentas propias de quien
 * administra la plataforma: con el acceso estándar de Meta la app solo sirve a quien tiene un rol en ella. Solo publica:
 * los mensajes y comentarios siguen por donde estaban.
 */

/**
 * Meta pide ads_read y ads_management para publicar en Instagram cuando el acceso a la página viene de un portafolio
 * de negocios, aunque aquí no se usen para anuncios.
 */
const SCOPES = [
  'pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'instagram_basic', 'instagram_content_publish',
  'business_management', 'ads_read', 'ads_management',
];
export const META_PUBLISH_SESSION_MINUTES = 30;
export const META_PUBLISH_COOKIE = 'meta_publish_nonce';
export const metaPublishEnabled = () => !!(config.metaPublish.appId && config.metaPublish.appSecret);
const redirectUrl = () => `${config.publicBaseUrl}/meta/publish/callback`;
const hashOf = (v: string) => crypto.createHash('sha256').update(v).digest('hex');

interface Page {
  id: string;
  name: string;
  picture: string;
  token: string;
  instagram: { id: string; username: string; picture: string } | null;
}

/** Una conexión abandonada a la mitad no deja guardados los tokens de sus páginas. */
export async function prunePublishSessions(): Promise<number> {
  return (await query(`DELETE FROM meta_publish_sessions WHERE expires_at < now() RETURNING id`)).length;
}

/** Abre la conexión: la dirección de Facebook y el secreto que va en una cookie del navegador que la pidió. */
export async function startPublishConnect(accountId: string, userId: string): Promise<{ url: string; nonce: string }> {
  if (!metaPublishEnabled()) throw new HttpError(400, 'Falta configurar la app de Meta para publicar directo (META_PUBLISH_APP_ID y META_PUBLISH_APP_SECRET).');
  if (!config.publicBaseUrl.startsWith('https://')) throw new HttpError(400, 'Facebook exige HTTPS: define PUBLIC_BASE_URL con tu dominio (https://...)');
  await prunePublishSessions();
  const state = crypto.randomBytes(24).toString('base64url');
  const nonce = crypto.randomBytes(24).toString('base64url');
  await query(
    `INSERT INTO meta_publish_sessions (account_id, state, nonce_hash, created_by, expires_at) VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5))`,
    [accountId, hashOf(state), hashOf(nonce), userId, META_PUBLISH_SESSION_MINUTES]);
  const q = new URLSearchParams({ client_id: config.metaPublish.appId, redirect_uri: redirectUrl(), state, response_type: 'code', scope: SCOPES.join(',') });
  return { url: `${config.meta.dialogUrl}/${config.metaPublish.graphVersion}/dialog/oauth?${q}`, nonce };
}

/** Por qué no se completó: viaja en la dirección como código y el panel pone el texto. */
export type PublishConnectError = 'cancelado' | 'navegador' | 'vencido' | 'fallo';

/** Regreso de Facebook: cambia el código por un token de larga duración y guarda las páginas para elegir. */
export async function finishPublishConnect(state: string, code: string, nonce: string): Promise<{ sessionId: string; accountId: string } | { error: PublishConnectError }> {
  if (!nonce) return { error: 'navegador' };
  const session = await queryOne<{ id: string; account_id: string }>(
    `UPDATE meta_publish_sessions SET state = NULL WHERE state = $1 AND nonce_hash = $2 AND expires_at > now() RETURNING id, account_id`, [hashOf(state), hashOf(nonce)]);
  if (!session) return { error: 'vencido' };
  const app = { client_id: config.metaPublish.appId, client_secret: config.metaPublish.appSecret };
  try {
    const short = await metaGraph('GET', 'oauth/access_token', { ...app, redirect_uri: redirectUrl(), code });
    // El token de una página que viene de uno de larga duración no vence solo.
    const long = await metaGraph('GET', 'oauth/access_token', { ...app, grant_type: 'fb_exchange_token', fb_exchange_token: short.access_token });
    const res = await metaGraph('GET', 'me/accounts', {
      access_token: long.access_token, limit: '100',
      fields: 'id,name,access_token,picture{url},instagram_business_account{id,username,profile_picture_url}',
    });
    const pages: Page[] = (Array.isArray(res.data) ? res.data : []).filter((p: any) => p?.id && p?.access_token).map((p: any) => {
      const ig = p.instagram_business_account;
      return {
        id: String(p.id), name: String(p.name ?? ''), picture: String(p.picture?.data?.url ?? ''), token: String(p.access_token),
        instagram: ig?.id ? { id: String(ig.id), username: String(ig.username ?? ''), picture: String(ig.profile_picture_url ?? '') } : null,
      };
    });
    await query(`UPDATE meta_publish_sessions SET pages_enc = $2 WHERE id = $1`, [session.id, encryptSecret(JSON.stringify(pages))]);
    return { sessionId: session.id, accountId: session.account_id };
  } catch (e) {
    await logEvent({ level: 'error', source: 'channel', message: `Publicar directo con Meta: no se pudo completar la conexión: ${(e as Error)?.message ?? e}`, accountId: session.account_id });
    return { error: 'fallo' };
  }
}

async function pagesOf(sessionId: string, accountId: string): Promise<Page[]> {
  const row = await queryOne<{ pages_enc: string }>(
    `SELECT pages_enc FROM meta_publish_sessions WHERE id = $1 AND account_id = $2 AND expires_at > now() AND pages_enc <> ''`, [sessionId, accountId]);
  const plain = row ? decryptSecret(row.pages_enc) : null;
  if (!plain) throw new HttpError(404, 'La conexión con Facebook venció. Vuelve a empezar.');
  return JSON.parse(plain) as Page[];
}

/** Las páginas para elegir, sin sus tokens. */
export async function publishSessionPages(sessionId: string, accountId: string): Promise<Omit<Page, 'token'>[]> {
  return (await pagesOf(sessionId, accountId)).map(({ token: _token, ...page }) => page);
}

export interface PublishPick { page_id: string; facebook: boolean; instagram: boolean }

/** Conecta lo elegido, todo o nada. Una cuenta que ya estaba renueva su token. */
export async function applyPublishPicks(sessionId: string, accountId: string, picks: PublishPick[]): Promise<number> {
  const pages = await pagesOf(sessionId, accountId);
  const chosen = picks.flatMap((pick) => {
    const page = pages.find((p) => p.id === pick.page_id);
    if (!page) return [];
    return [
      pick.facebook ? { page, platform: 'facebook', id: page.id, username: '', name: page.name, picture: page.picture } : null,
      pick.instagram && page.instagram ? { page, platform: 'instagram', id: page.instagram.id, username: page.instagram.username, name: page.name, picture: page.instagram.picture } : null,
    ].filter((x) => x !== null);
  });
  if (!chosen.length) throw new HttpError(400, 'Elige al menos una página o un Instagram');
  await withTransaction(async (db) => {
    for (const c of chosen) {
      const row = (await db.query<{ id: string }>(
        `INSERT INTO social_accounts (account_id, via, zernio_account_id, platform, username, display_name, picture, status)
         VALUES ($1, 'meta', $2, $3, $4, $5, $6, 'active')
         ON CONFLICT (zernio_account_id) DO UPDATE SET username = $4, display_name = $5, picture = $6, status = 'active', down_since = NULL, updated_at = now()
         WHERE social_accounts.account_id = $1 RETURNING id`,
        // La columna identifica la cuenta en toda la plataforma; con este prefijo nunca choca con un id de Zernio.
        [accountId, `meta:${c.platform}:${c.id}`, c.platform, c.username, c.name, c.picture])).rows[0];
      if (!row) throw new HttpError(409, `${c.username ? `@${c.username}` : c.name} ya está conectada para publicar directo en otro negocio. Desconéctala allá primero.`);
      await db.query(
        `INSERT INTO meta_publish_connections (social_account_id, page_id, external_id, access_token_enc) VALUES ($1, $2, $3, $4)
         ON CONFLICT (social_account_id) DO UPDATE SET page_id = $2, external_id = $3, access_token_enc = $4, updated_at = now()`,
        [row.id, c.page.id, c.id, encryptSecret(c.page.token)]);
    }
    await db.query(`DELETE FROM meta_publish_sessions WHERE id = $1`, [sessionId]);
  });
  await logEvent({ level: 'info', source: 'channel', message: `Publicar directo con Meta: ${chosen.length === 1 ? '1 cuenta conectada' : `${chosen.length} cuentas conectadas`}`, accountId });
  return chosen.length;
}
