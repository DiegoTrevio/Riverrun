/**
 * Ajustes → Integraciones → Asistentes de IA (MCP): crear, ver y revocar las llaves con las que Grok Bot u otro asistente
 * se conecta a Riverrun, y ver qué herramientas usó. Solo administradores; crear y revocar piden el código reciente.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError, requireRole, scopeAccount, targetAccount } from '../access.js';
import { stepUp } from '../identity/step-up.js';
import { query, queryOne } from '../db.js';
import { logEvent } from '../logs.js';
import { actor, recordSecurity } from '../security-log.js';
import { parse } from '../routes/util.js';
import { config } from '../config.js';
import { MCP_AREAS, MCP_AUTONOMY, MCP_KEY_DEFAULT_DAYS, MCP_KEY_MAX_DAYS, MCP_KEYS_PER_ACCOUNT, newMcpKey, revokeMcpKey } from './keys.js';

const KeyBody = z.object({
  name: z.string().trim().min(1).max(80),
  areas: z.array(z.enum(MCP_AREAS)).min(1).max(MCP_AREAS.length).transform((a) => [...new Set(a)]),
  days: z.number().int().min(1).max(MCP_KEY_MAX_DAYS).default(MCP_KEY_DEFAULT_DAYS),
  autonomy: z.enum(MCP_AUTONOMY).default('read'),
});

export async function mcpKeyRoutes(api: FastifyInstance): Promise<void> {
  const admins = { preHandler: requireRole('admin') };

  api.get('/api/mcp-keys', admins, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query.account_id);
    const keys = await query(
      `SELECT k.id, k.name, k.prefix, k.areas, k.autonomy, k.expires_at, k.created_at, k.last_used_at, k.revoked_at, u.name AS user_name,
              (k.revoked_at IS NULL AND k.expires_at > now()) AS active
         FROM mcp_keys k JOIN users u ON u.id = k.user_id
        WHERE k.account_id = $1 ORDER BY k.created_at DESC LIMIT 50`,
      [accountId],
    );
    return { enabled: config.mcp.enabled, url: `${config.publicBaseUrl}/mcp`, areas: MCP_AREAS, autonomy: MCP_AUTONOMY, max_days: MCP_KEY_MAX_DAYS, keys };
  });

  api.post('/api/mcp-keys', { ...admins, ...stepUp }, async (req: any) => {
    const accountId = await targetAccount(req.user, req.body?.account_id ?? req.query.account_id);
    const b = parse(KeyBody, req.body);
    const active = (await queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM mcp_keys WHERE account_id = $1 AND revoked_at IS NULL AND expires_at > now()`, [accountId]))?.n ?? 0;
    if (active >= MCP_KEYS_PER_ACCOUNT) throw new HttpError(400, `Máximo ${MCP_KEYS_PER_ACCOUNT} llaves activas: revoca alguna que ya no uses`);
    const k = newMcpKey();
    const row = await queryOne<{ id: string; expires_at: Date }>(
      `INSERT INTO mcp_keys (user_id, account_id, name, prefix, key_hash, areas, autonomy, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(days => $8)) RETURNING id, expires_at`,
      [req.user.id, accountId, b.name, k.prefix, k.hash, b.areas, b.autonomy, b.days],
    );
    await logEvent({ level: 'info', source: 'admin', message: `Llave de asistente de IA creada: ${b.name} (${b.areas.join(', ')}; ${b.autonomy}; ${b.days} días)`, accountId });
    await recordSecurity({ kind: 'mcp.key_created', accountId, ...actor(req), target: `${k.prefix} ${b.name}`, details: { areas: b.areas, autonomy: b.autonomy, days: b.days } });
    // La llave completa solo se devuelve aquí.
    return { id: row!.id, name: b.name, areas: b.areas, autonomy: b.autonomy, prefix: k.prefix, expires_at: row!.expires_at, key: k.key, url: `${config.publicBaseUrl}/mcp` };
  });

  api.delete('/api/mcp-keys/:id', { ...admins, ...stepUp }, async (req: any) => {
    const id = String(req.params.id);
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new HttpError(404, 'No encontrado');
    const k = await queryOne<{ id: string; account_id: string; name: string }>(`SELECT id, account_id, name FROM mcp_keys WHERE id = $1`, [id]);
    const only = k ? scopeAccount(req.user, k.account_id) : null;
    if (!k || (only && only !== k.account_id)) throw new HttpError(404, 'No encontrado');
    await revokeMcpKey(k.id);
    await logEvent({ level: 'info', source: 'admin', message: `Llave de asistente de IA revocada: ${k.name}`, accountId: k.account_id });
    await recordSecurity({ kind: 'mcp.key_revoked', accountId: k.account_id, ...actor(req), target: k.name });
    return { ok: true };
  });

  // Qué herramientas usaron las llaves de la cuenta (las 100 más recientes).
  api.get('/api/mcp-activity', admins, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query.account_id);
    return query(
      `SELECT a.tool, a.ok, a.error_code, a.ms, a.created_at, k.name AS key_name
         FROM mcp_activity a JOIN mcp_keys k ON k.id = a.key_id
        WHERE a.account_id = $1 ORDER BY a.created_at DESC LIMIT 100`,
      [accountId],
    );
  });
}
