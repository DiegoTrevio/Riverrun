/**
 * Cliente Streamable HTTP (JSON-RPC 2.0) para el servidor oficial de Meta Ads MCP (https://mcp.facebook.com/ads).
 *
 * Implementa:
 * - Negociación `initialize` + `notifications/initialized` y manejo transparente de `Mcp-Session-Id`.
 * - Descubrimiento paginado de herramientas (`tools/list` con `nextCursor`).
 * - Ejecución de herramientas (`tools/call`) aceptando respuestas `application/json` y `text/event-stream` (SSE).
 * - Renovación automática de sesión cuando Meta responde que `Mcp-Session-Id` venció o es desconocido.
 * - Traducción clara de errores frecuentes de Meta (token vencido, falta `ads_mcp_management`, límite 613, reglas).
 */
import crypto from 'node:crypto';
import { config } from '../config.js';

const PROTOCOL_VERSION = '2025-11-25';
const MAX_PAGES = 10;
const MAX_TEXT_CHARS = 50_000;

export interface RemoteMcpTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    title?: string;
  };
}

export interface RemoteMcpCallResult {
  isError: boolean;
  text: string;
  structured?: unknown;
  raw: unknown;
}

export type MetaMcpErrorCode = 'auth' | 'permission' | 'rate_limit' | 'rule_blocked' | 'session_expired' | 'invalid_url' | 'timeout' | 'protocol' | 'upstream';

export class MetaMcpError extends Error {
  constructor(public code: MetaMcpErrorCode, message: string, public status = 502) {
    super(message);
    this.name = 'MetaMcpError';
  }
}

/** Caché en memoria de sesiones `Mcp-Session-Id` y `protocolVersion` negociado por `(url + hash del token)`. */
interface CachedSession { id: string | null; protocolVersion: string; usedAt: number }
const sessionCache = new Map<string, CachedSession>();
const SESSION_TTL_MS = 20 * 60_000;

function cacheKey(url: string, token: string): string {
  return crypto.createHash('sha256').update(`${url}\0${token}`).digest('hex');
}

function getCachedSession(url: string, token: string): CachedSession | null {
  const key = cacheKey(url, token);
  const entry = sessionCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.usedAt > SESSION_TTL_MS) {
    sessionCache.delete(key);
    return null;
  }
  entry.usedAt = Date.now();
  return entry;
}

function setCachedSession(url: string, token: string, id: string | null, protocolVersion: string) {
  const key = cacheKey(url, token);
  if (sessionCache.size > 500) {
    const oldest = [...sessionCache.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt).slice(0, 100);
    for (const [k] of oldest) sessionCache.delete(k);
  }
  sessionCache.set(key, { id, protocolVersion, usedAt: Date.now() });
}

export function clearMetaMcpSession(url: string, token: string) {
  sessionCache.delete(cacheKey(url, token));
}

/** Servidores Meta Ads MCP permitidos además de `META_ADS_MCP_URL`: solo el oficial de Meta. */
const ALLOWED_META_MCP_HOSTS = new Set(['mcp.facebook.com']);

/**
 * Valida la URL del servidor Meta Ads MCP.
 * Solo acepta el servidor oficial de Meta (`https://mcp.facebook.com/...`) o exactamente la URL configurada por quien
 * instala en `META_ADS_MCP_URL` (útil para pruebas locales). Un negocio no puede apuntar a otro servidor: el token de Meta
 * viaja en cada llamada y una URL libre permitiría llevárselo o alcanzar servicios internos.
 */
export function normalizeMetaMcpUrl(raw?: string): string {
  const value = String(raw || config.metaAdsMcp.defaultUrl || 'https://mcp.facebook.com/ads').trim().replace(/\/+$/, '');
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new MetaMcpError('invalid_url', 'La dirección del servidor Meta Ads MCP no es una URL válida.', 400);
  }
  if (u.username || u.password) throw new MetaMcpError('invalid_url', 'La dirección del servidor MCP no debe llevar credenciales en la URL.', 400);
  const configured = config.metaAdsMcp.defaultUrl.replace(/\/+$/, '');
  if (value === configured) return value;
  if (u.protocol !== 'https:' || u.port || !ALLOWED_META_MCP_HOSTS.has(u.hostname.toLowerCase())) {
    throw new MetaMcpError('invalid_url', 'Solo se puede usar el servidor oficial de Meta Ads MCP (https://mcp.facebook.com/ads).', 400);
  }
  return value;
}

/** Extrae el último mensaje JSON-RPC válido desde un cuerpo `text/event-stream` (SSE) o JSON plano. */
export function parseMcpResponseBody(contentType: string, bodyText: string, expectedId?: number): any {
  const trimmed = bodyText.trim();
  if (!trimmed) return null;
  if (!/text\/event-stream/i.test(contentType)) {
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new MetaMcpError('protocol', 'El servidor Meta Ads MCP devolvió una respuesta que no es JSON válido.');
    }
  }
  const messages: any[] = [];
  let dataLines: string[] = [];
  const flush = () => {
    if (!dataLines.length) return;
    const raw = dataLines.join('\n').trim();
    dataLines = [];
    if (!raw || raw === '[DONE]') return;
    try { messages.push(JSON.parse(raw)); } catch { /* ignorar eventos SSE que no son JSON */ }
  };
  for (const line of trimmed.split(/\r?\n/)) {
    if (line === '') { flush(); continue; }
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  flush();
  if (!messages.length) throw new MetaMcpError('protocol', 'El servidor Meta Ads MCP devolvió un flujo SSE vacío.');
  if (expectedId !== undefined) {
    const exact = messages.find((m) => m && typeof m === 'object' && m.id === expectedId);
    if (exact) return exact;
  }
  return messages[messages.length - 1];
}

function classifyHttpOrRpcError(status: number, message: string): MetaMcpError {
  const low = message.toLowerCase();
  if (low.includes('mcp-session-id') && (low.includes('unknown') || low.includes('expired') || low.includes('invalid'))) {
    return new MetaMcpError('session_expired', 'La sesión con Meta Ads MCP venció.', 410);
  }
  if (status === 401 || low.includes('expired') && low.includes('token') || low.includes('oauthexception') || low.includes('invalid oauth') || low.includes('authentication required')) {
    return new MetaMcpError('auth', 'El token de Meta venció o fue revocado. Vuelve a conectar Meta Ads MCP en Anuncios.', 401);
  }
  if (status === 403 || low.includes('ads_mcp_management') || low.includes('insufficient permission') || low.includes('does not have permission') || low.includes('not allowed')) {
    return new MetaMcpError('permission', `Meta rechazó el permiso para esta acción (${message.slice(0, 220)}). Revisa que la conexión tenga ads_mcp_management y los permisos necesarios.`, 403);
  }
  if (status === 429 || low.includes('rate limit') || /\b613\b/.test(low) || low.includes('too many calls')) {
    return new MetaMcpError('rate_limit', 'Meta limitó temporalmente las peticiones de esta cuenta publicitaria (código 613). Espera unos minutos y reintenta.', 429);
  }
  if (low.includes('mcp server rule') || low.includes('blocked by rule') || low.includes('denied by rule') || low.includes('business portfolio rule')) {
    return new MetaMcpError('rule_blocked', `Una regla de Meta Business Suite bloqueó esta acción en el servidor MCP de Meta (${message.slice(0, 220)}).`, 403);
  }
  return new MetaMcpError('upstream', `Meta Ads MCP respondió con error: ${message.slice(0, 300)}`, status >= 400 && status < 600 ? status : 502);
}

let rpcSeq = 1;

async function postJsonRpc(o: {
  url: string; token: string; sessionId?: string | null; protocolVersion?: string; method: string; params?: Record<string, unknown>; notification?: boolean; timeoutMs?: number;
}): Promise<{ data: any; sessionId: string | null; status: number }> {
  const id = o.notification ? undefined : rpcSeq++;
  const payload = o.notification
    ? { jsonrpc: '2.0', method: o.method, ...(o.params ? { params: o.params } : {}) }
    : { jsonrpc: '2.0', id, method: o.method, ...(o.params ? { params: o.params } : {}) };
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${o.token}`,
    'mcp-protocol-version': o.protocolVersion || PROTOCOL_VERSION,
  };
  if (o.sessionId) headers['mcp-session-id'] = o.sessionId;

  let res: Response;
  try {
    res = await fetch(o.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      // Sin redirecciones: el token de Meta no debe seguir a otro servidor.
      redirect: 'error',
      signal: AbortSignal.timeout(o.timeoutMs ?? config.metaAdsMcp.timeoutMs),
    });
  } catch (e: any) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
      throw new MetaMcpError('timeout', 'Meta Ads MCP tardó demasiado en responder. Inténtalo de nuevo.', 504);
    }
    throw new MetaMcpError('upstream', `No se pudo conectar con Meta Ads MCP: ${String(e?.message ?? e).slice(0, 200)}`, 502);
  }

  const nextSession = res.headers.get('mcp-session-id') || o.sessionId || null;
  const text = await res.text();
  if (o.notification && (res.status === 202 || res.status === 204 || res.ok)) {
    return { data: null, sessionId: nextSession, status: res.status };
  }
  if (!res.ok) {
    let errMsg = text.slice(0, 300) || `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(text);
      errMsg = parsed?.error?.message || parsed?.message || errMsg;
    } catch { /* texto plano */ }
    if ((res.status === 404 || res.status === 410) && o.sessionId) {
      throw new MetaMcpError('session_expired', 'La sesión con Meta Ads MCP venció.', 410);
    }
    throw classifyHttpOrRpcError(res.status, errMsg);
  }
  if (res.status === 202 || res.status === 204) return { data: null, sessionId: nextSession, status: res.status };

  const parsed = parseMcpResponseBody(res.headers.get('content-type') || '', text, id);
  if (parsed?.error) {
    throw classifyHttpOrRpcError(res.status, String(parsed.error?.message ?? JSON.stringify(parsed.error)));
  }
  return { data: parsed?.result ?? parsed, sessionId: nextSession, status: res.status };
}

/** Inicializa una sesión MCP nueva contra el servidor remoto y guarda el `Mcp-Session-Id` y `protocolVersion` negociado. */
async function ensureSession(url: string, token: string, forceNew = false): Promise<CachedSession> {
  if (!forceNew) {
    const cached = getCachedSession(url, token);
    if (cached) return cached;
  } else {
    clearMetaMcpSession(url, token);
  }
  const init = await postJsonRpc({
    url,
    token,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'riverrun', version: '1.0.0' },
    },
  });
  const sid = init.sessionId;
  const negotiated = typeof init.data?.protocolVersion === 'string' && init.data.protocolVersion.trim()
    ? init.data.protocolVersion.trim()
    : PROTOCOL_VERSION;
  setCachedSession(url, token, sid, negotiated);
  // Notificación estándar del protocolo MCP (algunos servidores responden 202 o 200; un error no crítico no corta).
  await postJsonRpc({ url, token, sessionId: sid, protocolVersion: negotiated, method: 'notifications/initialized', notification: true }).catch(() => undefined);
  return { id: sid, protocolVersion: negotiated, usedAt: Date.now() };
}

async function withSession<T>(url: string, token: string, fn: (sess: CachedSession) => Promise<T>): Promise<T> {
  const sess = await ensureSession(url, token, false);
  try {
    return await fn(sess);
  } catch (e) {
    if (e instanceof MetaMcpError && e.code === 'session_expired') {
      const fresh = await ensureSession(url, token, true);
      return await fn(fresh);
    }
    throw e;
  }
}

/** Descubre todas las herramientas publicadas por el servidor Meta Ads MCP (siguiendo `nextCursor`). */
export async function fetchMetaMcpTools(rawUrl: string, token: string): Promise<RemoteMcpTool[]> {
  const url = normalizeMetaMcpUrl(rawUrl);
  return withSession(url, token, async (sess) => {
    const out: RemoteMcpTool[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await postJsonRpc({ url, token, sessionId: sess.id, protocolVersion: sess.protocolVersion, method: 'tools/list', params: cursor ? { cursor } : {} });
      const items = Array.isArray(r.data?.tools) ? r.data.tools : [];
      for (const t of items) {
        const name = String(t?.name ?? '').trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        out.push({
          name,
          ...(t?.title ? { title: String(t.title) } : {}),
          description: String(t?.description ?? ''),
          inputSchema: (t?.inputSchema && typeof t.inputSchema === 'object') ? t.inputSchema : { type: 'object', properties: {} },
          ...(t?.annotations && typeof t.annotations === 'object' ? { annotations: t.annotations } : {}),
        });
      }
      cursor = typeof r.data?.nextCursor === 'string' && r.data.nextCursor ? r.data.nextCursor : undefined;
      if (!cursor) break;
    }
    return out;
  });
}

/** Ejecuta una herramienta en el servidor Meta Ads MCP y normaliza su contenido de texto y JSON estructurado. */
export async function invokeMetaMcpTool(rawUrl: string, token: string, name: string, args: Record<string, unknown> = {}): Promise<RemoteMcpCallResult> {
  const url = normalizeMetaMcpUrl(rawUrl);
  return withSession(url, token, async (sess) => {
    const r = await postJsonRpc({ url, token, sessionId: sess.id, protocolVersion: sess.protocolVersion, method: 'tools/call', params: { name, arguments: args } });
    const result = r.data ?? {};
    const blocks = Array.isArray(result.content) ? result.content : [];
    const parts: string[] = [];
    for (const b of blocks) {
      if (b?.type === 'text' && typeof b.text === 'string') parts.push(b.text);
      else if (b != null) parts.push(JSON.stringify(b));
    }
    let text = parts.join('\n').trim();
    if (!text && result.structuredContent !== undefined) text = JSON.stringify(result.structuredContent);
    if (text.length > MAX_TEXT_CHARS) text = `${text.slice(0, MAX_TEXT_CHARS)}\n…[recortado]`;
    let structured: unknown = result.structuredContent;
    if (structured === undefined && text && (text.startsWith('{') || text.startsWith('['))) {
      try { structured = JSON.parse(text); } catch { /* texto libre */ }
    }
    const isError = Boolean(result.isError);
    return { isError, text, ...(structured !== undefined ? { structured } : {}), raw: result };
  });
}
