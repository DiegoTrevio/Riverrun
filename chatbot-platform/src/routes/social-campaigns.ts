import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError, requireRole, targetAccount } from '../access.js';
import { assertAiAllowed } from '../ai/gate.js';
import type { AiProvider } from '../ai/provider.js';
import { zernioEnabled } from '../channels/zernio.js';
import { queryOne } from '../db.js';
import { limited } from '../identity/rate-limit.js';
import { ApprovedSchema, CampaignInputSchema, confirmFacts, createCampaign, deleteCampaign, getCampaign, listCampaigns, scheduleCampaign, stopCampaign } from '../social/campaigns.js';
import { campaignSetup, recentAds } from '../social/campaign-setup.js';
import type { User } from '../types.js';
import { parse } from './util.js';

/** Campañas de redes (varias publicaciones con un mismo objetivo): solo el administrador del negocio. */

const Id = z.object({ id: z.string().uuid() });
const CAMPAIGNS_PER_HOUR = 20;

/** Negocio de la campaña: el del usuario o, para el administrador de la plataforma, el de la fila. */
async function accountFor(user: User, id: string): Promise<string> {
  if (user.role !== 'superadmin') {
    if (!user.account_id) throw new HttpError(403, 'Tu usuario no tiene un perfil asignado');
    return user.account_id;
  }
  const row = await queryOne<{ account_id: string }>(`SELECT account_id FROM social_campaigns WHERE id = $1`, [id]);
  if (!row) throw new HttpError(404, 'Campaña no encontrada');
  return row.account_id;
}

const on = () => {
  if (!zernioEnabled()) throw new HttpError(400, 'Las redes sociales no están activadas en esta instalación.');
};

export async function socialCampaignRoutes(api: FastifyInstance, ai: AiProvider) {
  const admins = { preHandler: requireRole('admin') };

  api.get('/api/social-campaigns', admins, async (req: any) => listCampaigns(await targetAccount(req.user, req.query?.account_id)));

  /** Pantalla «Campañas»: qué está listo para publicar y para anunciarse, y los últimos anuncios. */
  api.get('/api/campaign-setup', admins, async (req: any) => {
    const accountId = await targetAccount(req.user, parse(z.object({ account_id: z.string().uuid().optional() }), req.query ?? {}).account_id);
    const [setup, ads] = await Promise.all([campaignSetup(accountId), recentAds(accountId)]);
    return { ...setup, ads };
  });

  api.post('/api/social-campaigns', admins, async (req: any) => {
    on();
    const { account_id, ...body } = req.body ?? {};
    const accountId = await targetAccount(req.user, account_id ?? req.query?.account_id);
    const input = parse(CampaignInputSchema, body);
    await assertAiAllowed(accountId);
    if (await limited(`social-campaign:${accountId}`, CAMPAIGNS_PER_HOUR, 60 * 60_000)) throw new HttpError(429, 'Pediste muchas campañas en la última hora; espera un poco.');
    return createCampaign(ai, accountId, req.user.id, input);
  });

  api.get('/api/social-campaigns/:id', admins, async (req: any) => {
    const { id } = parse(Id, req.params);
    return getCampaign(await accountFor(req.user, id), id);
  });

  api.post('/api/social-campaigns/:id/schedule', admins, async (req: any) => {
    on();
    const { id } = parse(Id, req.params);
    // Sin la lista se programan todas las que estén listas.
    const { posts } = parse(z.object({ posts: z.array(ApprovedSchema).min(1).max(50).optional() }), req.body ?? {});
    return scheduleCampaign(await accountFor(req.user, id), req.user.id, id, posts);
  });

  api.post('/api/social-campaigns/:id/stop', admins, async (req: any) => {
    on();
    const { id } = parse(Id, req.params);
    return stopCampaign(await accountFor(req.user, id), id);
  });

  api.post('/api/social-campaigns/:id/posts/:post_id/confirm', admins, async (req: any) => {
    const { id, post_id } = parse(Id.extend({ post_id: z.string().uuid() }), req.params);
    const { version } = parse(z.object({ version: z.number().int().optional() }), req.body ?? {});
    return confirmFacts(await accountFor(req.user, id), req.user.id, id, post_id, version);
  });

  api.delete('/api/social-campaigns/:id', admins, async (req: any) => {
    const { id } = parse(Id, req.params);
    return deleteCampaign(await accountFor(req.user, id), id);
  });
}
