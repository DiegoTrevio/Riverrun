import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireRole, targetAccount } from '../access.js';
import { panorama } from '../panorama/panorama.js';
import { parse } from './util.js';

/** Panorama: del inventario a la venta, lo que espera a una persona y lo que no cuadra. Solo dueño y administradores; solo lee. */
export async function panoramaRoutes(api: FastifyInstance) {
  api.get('/api/panorama', { preHandler: requireRole('admin') }, async (req: any) => {
    const q = parse(z.object({ account_id: z.string().uuid().optional() }), req.query);
    return panorama(await targetAccount(req.user, q.account_id), req.user.id);
  });
}
