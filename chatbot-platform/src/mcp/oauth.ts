/**
 * Conectar un asistente de IA (Grok Bot u otro) con OAuth 2.1 en vez de pegar una llave (etapa 4). Lo que pide la
 * especificación de autorización de MCP: metadatos del recurso (RFC 9728) y del servidor de autorización (RFC 8414),
 * registro dinámico de clientes (RFC 7591), código de autorización con PKCE S256 y llaves de renovación que cambian en
 * cada uso. Spec: https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization
 *
 * El asistente manda a la persona a /oauth/authorize; Riverrun la lleva al panel (#/autorizar-ia), donde inicia sesión
 * si hace falta y elige qué áreas ve el asistente, su autonomía y el vencimiento, como con una llave. Al aprobar se crea
 * una llave MCP más (`mcp_keys.oauth_client_id`): se ve, se revoca y se registra igual que las demás.
 */
import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { HttpError, notFound, requireRole, targetAccount } from '../access.js';
import { config } from '../config.js';
import { query, queryOne, withTransaction } from '../db.js';
import { stepUp } from '../identity/step-up.js';
import { ipLimitKey, limited } from '../identity/rate-limit.js';
import { logEvent } from '../logs.js';
import { actor, recordSecurity } from '../security-log.js';
import { esc, parse } from '../routes/util.js';
import { hashKey, MCP_AREAS, MCP_AUTONOMY, MCP_KEY_DEFAULT_DAYS, MCP_KEY_MAX_DAYS, MCP_KEYS_PER_ACCOUNT, newMcpKey, revokeMcpKey } from './keys.js';

/** Lo que dura la llave de acceso; después el asistente la renueva. */
export const ACCESS_SECONDS = 3600;
const REQUEST_MINUTES = 10;
const CODE_MINUTES = 5;
const REGISTER_PER_HOUR = 20;
const TOKEN_PER_MINUTE = 60;
const STATE_MAX = 500;

const base = () => config.publicBaseUrl.replace(/\/+$/, '');
export const resourceUrl = () => `${base()}/mcp`;
export const resourceMetadataUrl = () => `${base()}/.well-known/oauth-protected-resource`;
const random = (prefix: string) => `${prefix}${crypto.randomBytes(24).toString('base64url')}`;
const s256 = (verifier: string) => crypto.createHash('sha256').update(verifier).digest('base64url');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Solo https, o http a la propia computadora (apps de escritorio); sin fragmento. */
export function validRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.hash || u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

const RegisterBody = z.object({
  // Lo escribe el propio asistente: sin saltos de línea ni caracteres de control (se muestra al aprobar).
  client_name: z.string().transform((s) => s.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim()).pipe(z.string().min(1).max(100)).default('Asistente de IA'),
  redirect_uris: z.array(z.string().max(500)).min(1).max(5),
  token_endpoint_auth_method: z.enum(['none']).default('none'),
}).passthrough();

const ApproveBody = z.object({
  account_id: z.string().optional(),
  areas: z.array(z.enum(MCP_AREAS)).min(1).max(MCP_AREAS.length).transform((a) => [...new Set(a)]),
  autonomy: z.enum(MCP_AUTONOMY).default('read'),
  days: z.number().int().min(1).max(MCP_KEY_MAX_DAYS).default(MCP_KEY_DEFAULT_DAYS),
});

function withParams(uri: string, params: Record<string, string>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return u.toString();
}

const tokenError = (reply: FastifyReply, error: string, description: string, code = 400) =>
  reply.code(code).header('cache-control', 'no-store').send({ error, error_description: description });

function errorPage(reply: FastifyReply, message: string) {
  return reply.code(400).type('text/html; charset=utf-8').header('cache-control', 'no-store').header('referrer-policy', 'no-referrer')
    .send(`<!doctype html><html lang="es"><meta charset="utf-8"><title>No se pudo conectar</title><body style="font-family:system-ui;max-width:32rem;margin:3rem auto;padding:0 1rem"><h1>No se pudo conectar el asistente</h1><p>${esc(message)}</p></body></html>`);
}

/**
 * Llave de acceso y de renovación nuevas para una llave MCP de OAuth (las anteriores dejan de servir). Con `expected`
 * solo rota si la renovación presentada sigue siendo la vigente (dos renovaciones a la vez: gana una sola).
 */
async function issueTokens(keyId: string, expected?: string): Promise<Record<string, unknown> | null> {
  const access = newMcpKey();
  const refresh = random('rrr_');
  const row = await queryOne<{ areas: string[]; left: number }>(
    `UPDATE mcp_keys SET key_hash = $2, prefix = $3, prev_refresh_hash = refresh_hash, refresh_hash = $4,
            access_expires_at = LEAST(now() + make_interval(secs => $5), expires_at)
      WHERE id = $1 AND revoked_at IS NULL AND expires_at > now() AND ($6::text IS NULL OR refresh_hash = $6)
      RETURNING areas, extract(epoch FROM expires_at - now())::int AS left`,
    [keyId, access.hash, access.prefix, hashKey(refresh), ACCESS_SECONDS, expected ?? null],
  );
  if (!row) return null;
  return { access_token: access.key, token_type: 'Bearer', expires_in: Math.max(1, Math.min(ACCESS_SECONDS, row.left)), refresh_token: refresh, scope: row.areas.join(' ') };
}

/** Un código o una renovación usados dos veces: alguien los copió. Se corta la conexión y queda en la bitácora. */
async function revokeForReuse(keyId: string, what: string): Promise<void> {
  const k = await queryOne<{ account_id: string; name: string }>(`SELECT account_id, name FROM mcp_keys WHERE id = $1`, [keyId]);
  if (!(await revokeMcpKey(keyId)) || !k) return;
  await logEvent({ level: 'warn', source: 'admin', message: `Asistente de IA desconectado: ${k.name} usó otra vez ${what} (posible copia); vuelve a conectarlo si fuiste tú`, accountId: k.account_id });
  await recordSecurity({ kind: 'mcp.oauth_reuse', accountId: k.account_id, target: k.name, details: { what } });
}

interface CodeRow { key_id: string; client_id: string; redirect_uri: string; code_challenge: string; used_at: Date | null; expired: boolean }

async function exchangeCode(b: Record<string, string>, reply: FastifyReply) {
  const clientId = String(b.client_id ?? '');
  const codeHash = hashKey(String(b.code ?? ''));
  const code = await queryOne<CodeRow>(
    `SELECT key_id, client_id, redirect_uri, code_challenge, used_at, expires_at < now() AS expired FROM mcp_oauth_codes WHERE code_hash = $1`,
    [codeHash],
  );
  if (!code || code.expired || code.client_id !== clientId || code.redirect_uri !== String(b.redirect_uri ?? '')) {
    return tokenError(reply, 'invalid_grant', 'El código no es válido o ya venció');
  }
  // PKCE primero: sin el verificador nadie puede revocar la conexión de otro con un código ya usado.
  if (s256(String(b.code_verifier ?? '')) !== code.code_challenge) return tokenError(reply, 'invalid_grant', 'PKCE no coincide');
  if (code.used_at) {
    // Un código usado dos veces: alguien lo copió. Se revoca la conexión entera (RFC 6749 §4.1.2).
    await revokeForReuse(code.key_id, 'un código de autorización');
    return tokenError(reply, 'invalid_grant', 'Ese código ya se usó');
  }
  const claimed = await queryOne(`UPDATE mcp_oauth_codes SET used_at = now() WHERE code_hash = $1 AND used_at IS NULL RETURNING key_id`, [codeHash]);
  if (!claimed) return tokenError(reply, 'invalid_grant', 'Ese código ya se usó');
  const tokens = await issueTokens(code.key_id);
  if (!tokens) return tokenError(reply, 'invalid_grant', 'La conexión ya no está vigente');
  await query(`UPDATE mcp_oauth_clients SET last_used_at = now() WHERE client_id = $1`, [clientId]);
  return reply.header('cache-control', 'no-store').send(tokens);
}

async function refreshTokens(b: Record<string, string>, reply: FastifyReply) {
  const presented = hashKey(String(b.refresh_token ?? ''));
  const clientId = String(b.client_id ?? '');
  const key = await queryOne<{ id: string }>(
    `SELECT k.id FROM mcp_keys k JOIN accounts a ON a.id = k.account_id
      WHERE k.refresh_hash = $1 AND k.oauth_client_id = $2 AND k.revoked_at IS NULL AND k.expires_at > now() AND a.active`,
    [presented, clientId],
  );
  if (!key) {
    // Una renovación que ya se cambió por otra: la usó alguien más (o el asistente perdió la respuesta). Se corta.
    const reused = await queryOne<{ id: string }>(`SELECT id FROM mcp_keys WHERE prev_refresh_hash = $1 AND oauth_client_id = $2 AND revoked_at IS NULL`, [presented, clientId]);
    if (reused) await revokeForReuse(reused.id, 'una llave de renovación');
    return tokenError(reply, 'invalid_grant', 'La llave de renovación no es válida');
  }
  const tokens = await issueTokens(key.id, presented);
  if (!tokens) return tokenError(reply, 'invalid_grant', 'La conexión ya no está vigente');
  return reply.header('cache-control', 'no-store').send(tokens);
}

/** Rutas públicas: metadatos, registro, autorización y llaves. */
export async function mcpOAuthRoutes(root: FastifyInstance): Promise<void> {
  await root.register(async (app) => {
    // /oauth/token llega como formulario (así lo pide OAuth). Solo en este ámbito.
    app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 8 * 1024 }, (_req, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    });
    // Clientes MCP que corren en el navegador (inspector, versiones web): descubrimiento, registro y llaves sin cookies.
    // /oauth/authorize no lo necesita (es una navegación) y el panel sigue con su propia política.
    const CORS_PATHS = ['/.well-known/oauth-', '/oauth/register', '/oauth/token'];
    app.addHook('onRequest', async (req, reply) => {
      if (!CORS_PATHS.some((p) => req.url.startsWith(p))) return;
      reply.header('access-control-allow-origin', '*').header('access-control-allow-methods', 'GET, POST, OPTIONS')
        .header('access-control-allow-headers', 'content-type, authorization, mcp-protocol-version').header('access-control-max-age', '600');
    });
    for (const path of ['/oauth/register', '/oauth/token', '/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server']) {
      app.options(path, async (_req, reply) => reply.code(204).send());
    }
    const off = (reply: FastifyReply) => (config.mcp.enabled ? null : reply.code(404).send({ error: 'No encontrado' }));

    const resourceMeta = async (_req: unknown, reply: FastifyReply) => off(reply) ?? {
      resource: resourceUrl(), authorization_servers: [base()], bearer_methods_supported: ['header'], scopes_supported: [...MCP_AREAS],
      resource_name: 'Riverrun',
    };
    app.get('/.well-known/oauth-protected-resource', resourceMeta);
    app.get('/.well-known/oauth-protected-resource/mcp', resourceMeta);

    const serverMeta = async (_req: unknown, reply: FastifyReply) => off(reply) ?? {
      issuer: base(),
      authorization_endpoint: `${base()}/oauth/authorize`,
      token_endpoint: `${base()}/oauth/token`,
      registration_endpoint: `${base()}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [...MCP_AREAS],
    };
    app.get('/.well-known/oauth-authorization-server', serverMeta);
    app.get('/.well-known/oauth-authorization-server/mcp', serverMeta);

    app.post('/oauth/register', async (req, reply) => {
      if (off(reply)) return reply;
      if (await limited(ipLimitKey('mcp-oauth-register', req.ip), REGISTER_PER_HOUR, 3600_000)) return tokenError(reply, 'invalid_client_metadata', 'Demasiados registros; intenta más tarde.', 429);
      const r = RegisterBody.safeParse(req.body ?? {});
      if (!r.success) return tokenError(reply, 'invalid_client_metadata', 'Faltan datos del asistente.');
      if (!r.data.redirect_uris.every(validRedirect)) return tokenError(reply, 'invalid_redirect_uri', 'Las direcciones de regreso deben ser https (o http a localhost).');
      const clientId = random('rrc_');
      await query(`INSERT INTO mcp_oauth_clients (client_id, name, redirect_uris) VALUES ($1, $2, $3)`, [clientId, r.data.client_name, r.data.redirect_uris]);
      return reply.code(201).header('cache-control', 'no-store').send({
        client_id: clientId, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: r.data.client_name, redirect_uris: r.data.redirect_uris,
        token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      });
    });

    app.get('/oauth/authorize', async (req, reply) => {
      if (off(reply)) return reply;
      const q = (req.query ?? {}) as Record<string, string | undefined>;
      const client = await queryOne<{ client_id: string; redirect_uris: string[] }>(`SELECT client_id, redirect_uris FROM mcp_oauth_clients WHERE client_id = $1`, [String(q.client_id ?? '')]);
      if (!client) return errorPage(reply, 'El asistente no está registrado. Vuelve a conectarlo desde el asistente.');
      const redirect = String(q.redirect_uri ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : ''));
      // Sin una dirección de regreso registrada no se redirige a ningún lado (evita mandar a la persona a un sitio ajeno).
      if (!client.redirect_uris.includes(redirect)) return errorPage(reply, 'La dirección de regreso del asistente no coincide con la que registró.');
      const state = String(q.state ?? '');
      const fail = (error: string, description: string) => reply.redirect(withParams(redirect, { error, error_description: description, state: state.slice(0, STATE_MAX) }));
      if (state.length > STATE_MAX) return fail('invalid_request', 'El parámetro state es demasiado largo');
      if (q.response_type !== 'code') return fail('unsupported_response_type', 'Solo se acepta response_type=code');
      if (q.code_challenge_method !== 'S256' || !/^[\w-]{43,128}$/.test(String(q.code_challenge ?? ''))) return fail('invalid_request', 'Falta PKCE (S256)');
      if (q.resource && String(q.resource).replace(/\/+$/, '') !== resourceUrl()) return fail('invalid_target', 'Este servidor solo autoriza su conexión MCP');
      if (await limited(ipLimitKey('mcp-oauth-authorize', req.ip), REGISTER_PER_HOUR * 3, 3600_000)) return fail('temporarily_unavailable', 'Demasiados intentos');
      const row = await queryOne<{ id: string }>(
        `INSERT INTO mcp_oauth_requests (client_id, redirect_uri, code_challenge, state, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5)) RETURNING id`,
        [client.client_id, redirect, String(q.code_challenge), state, REQUEST_MINUTES],
      );
      return reply.redirect(`${base()}/#/autorizar-ia?req=${row!.id}`);
    });

    app.post('/oauth/token', async (req, reply) => {
      if (off(reply)) return reply;
      if (await limited(ipLimitKey('mcp-oauth-token', req.ip), TOKEN_PER_MINUTE, 60_000)) return tokenError(reply, 'temporarily_unavailable', 'Demasiadas peticiones', 429);
      const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, string>;
      if (b.grant_type === 'authorization_code') return exchangeCode(b, reply);
      if (b.grant_type === 'refresh_token') return refreshTokens(b, reply);
      return tokenError(reply, 'unsupported_grant_type', 'Usa authorization_code o refresh_token');
    });
  });
}

interface PendingRequest { id: string; client_id: string; redirect_uri: string; code_challenge: string; state: string; name: string }

async function pendingRequest(id: string): Promise<PendingRequest> {
  const missing = 'El pedido no existe o ya venció. Vuelve a conectar desde el asistente.';
  if (!UUID.test(id)) throw notFound(missing);
  const r = await queryOne<PendingRequest>(
    `SELECT r.id, r.client_id, r.redirect_uri, r.code_challenge, r.state, c.name FROM mcp_oauth_requests r
       JOIN mcp_oauth_clients c ON c.client_id = r.client_id WHERE r.id = $1 AND r.expires_at > now()`,
    [id],
  );
  if (!r) throw notFound(missing);
  return r;
}

/** Rutas del panel (con sesión de administrador): ver el pedido, aprobarlo o rechazarlo. */
export async function mcpOAuthPanelRoutes(api: FastifyInstance): Promise<void> {
  const admins = { preHandler: requireRole('admin') };
  const AccountQuery = z.object({ account_id: z.string().optional() }).passthrough();

  api.get('/api/mcp-oauth/requests/:id', admins, async (req: any) => {
    const r = await pendingRequest(String(req.params.id));
    const accountId = await targetAccount(req.user, parse(AccountQuery, req.query ?? {}).account_id);
    const account = await queryOne<{ name: string }>(`SELECT name FROM accounts WHERE id = $1`, [accountId]);
    return {
      client_name: r.name, redirect_host: new URL(r.redirect_uri).host, account_id: accountId, account_name: account?.name ?? '',
      areas: MCP_AREAS, autonomy: MCP_AUTONOMY, max_days: MCP_KEY_MAX_DAYS, default_days: MCP_KEY_DEFAULT_DAYS,
    };
  });

  api.post('/api/mcp-oauth/requests/:id/approve', { ...admins, ...stepUp }, async (req: any) => {
    const r = await pendingRequest(String(req.params.id));
    const b = parse(ApproveBody, req.body);
    const accountId = await targetAccount(req.user, b.account_id ?? req.query?.account_id);
    const code = random('rra_');
    // Todo o nada, con el cupo de llaves contado bajo candado de la cuenta (dos aprobaciones a la vez no lo rebasan).
    await withTransaction(async (db) => {
      await db.query(`SELECT pg_advisory_xact_lock(hashtext('mcp_keys:' || $1))`, [accountId]);
      const active = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM mcp_keys WHERE account_id = $1 AND revoked_at IS NULL AND expires_at > now()`, [accountId])).rows[0]?.n ?? 0;
      if (active >= MCP_KEYS_PER_ACCOUNT) throw new HttpError(400, `Máximo ${MCP_KEYS_PER_ACCOUNT} llaves activas: revoca alguna que ya no uses`);
      // El pedido se toma una sola vez (dos pestañas no crean dos conexiones).
      const taken = await db.query(`DELETE FROM mcp_oauth_requests WHERE id = $1 AND expires_at > now() RETURNING id`, [r.id]);
      if (!taken.rowCount) throw notFound('El pedido ya se resolvió');
      const placeholder = newMcpKey(); // no se entrega a nadie: la llave de acceso sale de /oauth/token
      const key = await db.query<{ id: string }>(
        `INSERT INTO mcp_keys (user_id, account_id, name, prefix, key_hash, areas, autonomy, expires_at, oauth_client_id, access_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(days => $8), $9, now()) RETURNING id`,
        [req.user.id, accountId, r.name.slice(0, 80), placeholder.prefix, placeholder.hash, b.areas, b.autonomy, b.days, r.client_id],
      );
      await db.query(
        `INSERT INTO mcp_oauth_codes (code_hash, key_id, client_id, redirect_uri, code_challenge, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(mins => $6))`,
        [hashKey(code), key.rows[0].id, r.client_id, r.redirect_uri, r.code_challenge, CODE_MINUTES],
      );
    });
    await logEvent({ level: 'info', source: 'admin', message: `Asistente de IA conectado: ${r.name} (${b.areas.join(', ')}; ${b.autonomy}; ${b.days} días; regresa a ${new URL(r.redirect_uri).host})`, accountId });
    await recordSecurity({ kind: 'mcp.key_created', accountId, ...actor(req), target: `OAuth ${r.name}`, details: { areas: b.areas, autonomy: b.autonomy, days: b.days, oauth: true, redirect_host: new URL(r.redirect_uri).host } });
    return { redirect: withParams(r.redirect_uri, { code, state: r.state, iss: base() }) };
  });

  api.post('/api/mcp-oauth/requests/:id/deny', admins, async (req: any) => {
    const r = await pendingRequest(String(req.params.id));
    await query(`DELETE FROM mcp_oauth_requests WHERE id = $1`, [r.id]);
    await recordSecurity({ kind: 'mcp.oauth_denied', accountId: req.user.account_id ?? null, ...actor(req), target: r.name, details: { redirect_host: new URL(r.redirect_uri).host } });
    return { redirect: withParams(r.redirect_uri, { error: 'access_denied', error_description: 'La persona no autorizó la conexión', state: r.state }) };
  });
}

/**
 * Borra pedidos y códigos vencidos, revoca conexiones aprobadas cuyo código nunca se canjeó (no cuentan para el cupo)
 * y borra asistentes registrados que nunca se conectaron en 7 días.
 */
export async function pruneMcpOAuth(): Promise<void> {
  await query(`DELETE FROM mcp_oauth_requests WHERE expires_at < now() - interval '1 day'`);
  await query(`UPDATE mcp_keys SET revoked_at = now() WHERE oauth_client_id IS NOT NULL AND refresh_hash IS NULL AND revoked_at IS NULL
                 AND created_at < now() - interval '1 hour'`);
  await query(`DELETE FROM mcp_oauth_codes WHERE expires_at < now() - interval '1 day'`);
  await query(`DELETE FROM mcp_oauth_clients c WHERE last_used_at IS NULL AND created_at < now() - interval '7 days'
                 AND NOT EXISTS (SELECT 1 FROM mcp_keys k WHERE k.oauth_client_id = c.client_id)`);
}
