/**
 * Llaves de la conexión MCP: una por persona y por cuenta, con las áreas que puede leer y una fecha de vencimiento. En la
 * base solo queda su hash. Cada llave usa una sesión propia del panel (`via = 'mcp'`), así las herramientas llaman las
 * mismas rutas con los mismos permisos que el Copiloto, la persona ve la sesión en Mi perfil y revocar la llave la cierra.
 */
import crypto from 'node:crypto';
import { cookieName, createSession, sessionLimits } from '../auth.js';
import { query, queryOne } from '../db.js';
import * as store from '../store/index.js';
import type { User } from '../types.js';
import type { Area } from '../copilot/registry.js';

/** Igual que las llaves de la API (`routes/integrations.ts`), sin importar esas rutas desde las tareas de fondo. */
export const hashKey = (key: string): string => crypto.createHash('sha256').update(key).digest('hex');

/** Áreas que se pueden dar a una llave (las del Copiloto que tienen herramientas de lectura por MCP). */
export const MCP_AREAS = ['cuenta', 'agente', 'automatizacion', 'contactos', 'conversaciones', 'agenda', 'oportunidades', 'cobros', 'cotizaciones', 'datos', 'inventario', 'contenido', 'publicaciones'] as const satisfies readonly Area[];
export type McpArea = (typeof MCP_AREAS)[number];

/** Cuánto puede hacer una llave: solo consultar, pedir cambios que alguien aprueba, o además aplicar lo reversible. */
export const MCP_AUTONOMY = ['read', 'approve', 'reversible'] as const;
export type McpAutonomy = (typeof MCP_AUTONOMY)[number];

export const MCP_KEY_MAX_DAYS = 90;
export const MCP_KEY_DEFAULT_DAYS = 30;
export const MCP_KEYS_PER_ACCOUNT = 10;
/** Una sesión de MCP dura como mucho esto (o hasta que venza la llave); al acabarse se abre otra. */
const SESSION_MS = 12 * 60 * 60_000;
const KEY_PATTERN = /^rrm_[\w-]{30,}$/;

export interface McpKey {
  id: string;
  user_id: string;
  account_id: string;
  name: string;
  areas: McpArea[];
  expires_at: Date;
  session_id: string | null;
  autonomy: McpAutonomy;
  /** Hilo del Copiloto donde quedan sus cambios y propuestas. */
  thread_id: string | null;
  /** Hasta cuándo cuenta como que leyó texto de clientes. */
  tainted_until: Date | null;
}

/** "rrm_" + 32 caracteres aleatorios. Se muestra una sola vez. */
export function newMcpKey(): { key: string; prefix: string; hash: string } {
  const key = `rrm_${crypto.randomBytes(24).toString('base64url')}`;
  return { key, prefix: key.slice(0, 10), hash: hashKey(key) };
}

/** La llave del encabezado `Authorization: Bearer rrm_…`, o null si no tiene esa forma. */
export function bearerKey(header: unknown): string | null {
  const m = /^Bearer\s+(\S+)$/.exec(String(header ?? ''));
  return m && KEY_PATTERN.test(m[1]) ? m[1] : null;
}

/**
 * La llave y la persona, si todo sigue vigente: llave sin revocar ni vencer, persona activa (y su cuenta activa), la llave
 * es de la cuenta de esa persona (o la persona es superadmin) y la persona sigue siendo administradora. Cualquier otra
 * cosa: null, sin decir cuál falló.
 */
export async function verifyMcpKey(raw: string): Promise<{ key: McpKey; user: User & { password_hash: string } } | null> {
  const key = await queryOne<McpKey>(
    `SELECT k.id, k.user_id, k.account_id, k.name, k.areas, k.expires_at, k.session_id, k.autonomy, k.thread_id, k.tainted_until
       FROM mcp_keys k JOIN accounts a ON a.id = k.account_id
      WHERE k.key_hash = $1 AND k.revoked_at IS NULL AND k.expires_at > now() AND (k.access_expires_at IS NULL OR k.access_expires_at > now()) AND a.active`,
    [hashKey(raw)],
  );
  if (!key) return null;
  const user = await store.getSessionUser(key.user_id);
  if (!user) return null;
  if (user.role !== 'superadmin' && user.account_id !== key.account_id) return null;
  if (user.role !== 'superadmin' && user.role !== 'admin') return null;
  return { key, user };
}

/**
 * Cookie de sesión del panel para las llamadas de esta llave: reusa su sesión si sigue abierta o abre una nueva (y la
 * anota en la llave). Si dos peticiones abren una a la vez, gana la última; la otra se cierra sola al vencer (su cookie
 * nunca sale del proceso) y se cierra también al cerrar todas las sesiones de la persona.
 */
export async function sessionCookieFor(key: McpKey, user: User & { password_hash: string }, ip: string): Promise<string> {
  if (key.session_id) {
    const open = await queryOne<{ expires_at: Date }>(`SELECT expires_at FROM user_sessions WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL AND expires_at > now()`, [key.session_id, user.id]);
    if (open) {
      const state = await store.touchUserSession(key.session_id, user.id, sessionLimits(user.role).idleMs);
      if (state.state === 'ok') return cookieFor(user, key.session_id, new Date(open.expires_at).getTime());
    }
  }
  const expires = new Date(Math.min(Date.now() + SESSION_MS, new Date(key.expires_at).getTime()));
  const session = await store.createUserSession({ userId: user.id, expires, via: 'mcp', userAgent: `MCP: ${key.name}`.slice(0, 300), ip: ip.slice(0, 64) });
  const attached = await query(`UPDATE mcp_keys SET session_id = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING id`, [key.id, session.id]);
  if (!attached.length) {
    // La revocaron mientras tanto: la sesión recién abierta no debe quedar viva.
    await store.revokeUserSessions(user.id, { only: session.id });
    throw new Error('La llave fue revocada');
  }
  return cookieFor(user, session.id, expires.getTime());
}

function cookieFor(user: User & { password_hash: string }, sid: string, exp: number): string {
  return `${cookieName('cp_session')}=${createSession(user.id, user.password_hash, sid, exp)}`;
}

/** Anota el uso (como mucho una vez por minuto) y lo que hizo la herramienta en la bitácora. */
export async function recordMcpCall(key: McpKey, tool: string, ok: boolean, errorCode: string, ms: number): Promise<void> {
  await Promise.all([
    query(`UPDATE mcp_keys SET last_used_at = now() WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`, [key.id]),
    query(`INSERT INTO mcp_activity (key_id, account_id, tool, ok, error_code, ms) VALUES ($1, $2, $3, $4, $5, $6)`, [key.id, key.account_id, tool.slice(0, 80), ok, errorCode.slice(0, 40), Math.round(ms)]),
  ]);
}

/** Revoca la llave y cierra su sesión. Devuelve false si ya estaba revocada. */
export async function revokeMcpKey(id: string): Promise<boolean> {
  const row = await queryOne<{ session_id: string | null; user_id: string }>(`UPDATE mcp_keys SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING session_id, user_id`, [id]);
  if (!row) return false;
  if (row.session_id) await store.revokeUserSessions(row.user_id, { only: row.session_id });
  return true;
}

/** Borra la bitácora de más de 90 días. */
export async function pruneMcpActivity(): Promise<void> {
  await query(`DELETE FROM mcp_activity WHERE created_at < now() - interval '90 days'`);
}

/** Minutos que una llave cuenta como contaminada después de leer texto escrito por clientes. */
export const MCP_TAINT_MINUTES = 30;

/** La llave leyó texto de clientes: por un rato, sus cambios se tratan como en el Copiloto tras leer mensajes. */
export async function markKeyTainted(keyId: string): Promise<void> {
  await query(`UPDATE mcp_keys SET tainted_until = now() + make_interval(mins => $2) WHERE id = $1`, [keyId, MCP_TAINT_MINUTES]);
}
