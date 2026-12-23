import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRole, targetAccount } from '../access.js';
import { ACTIVITY_TYPES, listActivity } from '../activity/activity.js';
import { parse } from './util.js';

/**
 * Actividad del negocio: lo que pasó y lo que está en curso (anuncios, publicaciones, contenido, campañas, ventas, inventario, el Equipo y la IA), con
 * filtros por tipo, red y persona. Solo dueño y administradores (muestra lo que hace todo el equipo).
 */

const activityQuery = z.object({
  account_id: z.string().uuid().optional(),
  type: z.enum(ACTIVITY_TYPES).optional(),
  network: z.string().regex(/^[a-z_]{1,20}$/).optional(),
  user: z.string().uuid().optional(),
  before: z.string().datetime({ offset: true }).optional(),
  key: z.string().regex(/^[a-z]:[0-9a-f-]{1,40}$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export async function activityRoutes(api: FastifyInstance) {
  api.get('/api/activity', { preHandler: requireRole('admin') }, async (req: any) => {
    const q = parse(activityQuery, req.query);
    const accountId = await targetAccount(req.user, q.account_id);
    return listActivity(accountId, { type: q.type, network: q.network, user: q.user, before: q.before ? new Date(q.before) : undefined, afterKey: q.key, limit: q.limit });
  });
}
