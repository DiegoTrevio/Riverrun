import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError, requireRole, targetAccount } from '../access.js';
import { adsOverview, disconnectAdConnection, finishAdsConnect, queueAdSync, startAdsConnect } from '../ads/ads.js';
import { ZernioBusyError } from '../channels/zernio-budget.js';
import { ZernioOwnershipError } from '../channels/zernio-connect.js';
import { ZernioError, zernioEnabled } from '../channels/zernio.js';
import { config } from '../config.js';
import { queryOne } from '../db.js';
import { ipLimitKey, limited } from '../identity/rate-limit.js';
import { logEvent } from '../logs.js';
import { assertVerified } from './onboarding.js';
import { parse } from './util.js';

/**
 * Anuncios de todas las redes (Zernio Ads): la pantalla Anuncios, conectar y desconectar el administrador de anuncios de
 * cada red, «Actualizar» y el retorno de la autorización. Solo dueño y administradores.
 */

const zernioOn = () => {
  if (!zernioEnabled()) throw new HttpError(400, 'Las redes sociales no están activadas en esta instalación. Pide al administrador que configure Zernio.');
};

async function viaZernio<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    if (e instanceof ZernioBusyError) throw new HttpError(503, 'Zernio está ocupado en este momento; inténtalo de nuevo en un minuto.');
    if (e instanceof ZernioOwnershipError) throw new HttpError(409, e.message);
    if (e instanceof ZernioError && e.status === 402) throw new HttpError(402, 'La cuenta de Zernio de la plataforma necesita un método de pago para conectar anuncios. Avisa al administrador.');
    if (e instanceof ZernioError) throw new HttpError(502, `Zernio respondió con un error: ${e.message}`);
    throw e;
  }
}

const idParam = (req: any) => parse(z.object({ id: z.string().uuid() }), req.params).id;
/** El negocio pedido (solo el superadmin elige uno; los demás siempre ven el suyo). */
const accountQuery = z.object({ account_id: z.string().uuid().optional() });
const accountOf = (req: any) =>
  targetAccount(req.user, parse(accountQuery, { account_id: req.body?.account_id ?? req.query?.account_id }).account_id);

export async function adsRoutes(api: FastifyInstance) {
  const admins = { preHandler: requireRole('admin') };

  api.get('/api/ads', admins, async (req: any) => adsOverview(await accountOf(req)));

  api.post('/api/ads/connect', admins, async (req: any) => {
    assertVerified(req.user);
    zernioOn();
    const b = parse(z.object({ network: z.string().max(40), account_id: z.string().uuid().optional() }), req.body ?? {});
    const accountId = await accountOf(req);
    if (await limited(`ads-connect:${accountId}`, 10, 60_000)) throw new HttpError(429, 'Espera un minuto antes de volver a conectar.');
    return viaZernio(() => startAdsConnect(accountId, b.network, req.user.id));
  });

  /** «Actualizar»: trae de nuevo las cifras de una red (como máximo unas veces por minuto). */
  api.post('/api/ads/connections/:id/sync', admins, async (req: any) => {
    const accountId = await accountOf(req);
    zernioOn();
    const id = idParam(req);
    const own = await queryOne(`SELECT 1 FROM ad_connections WHERE id = $1 AND account_id = $2`, [id, accountId]);
    if (!own) throw new HttpError(404, 'Conexión de anuncios no encontrada');
    if (await limited(`ads-sync:${id}`, 3, 60_000)) throw new HttpError(429, 'Espera un minuto antes de volver a actualizar.');
    await queueAdSync(accountId, id, 0);
    return { ok: true };
  });

  api.post('/api/ads/connections/:id/disconnect', admins, async (req: any) => {
    const accountId = await accountOf(req);
    zernioOn();
    await disconnectAdConnection(accountId, idParam(req), req.user?.id ?? null);
    return { ok: true };
  });
}

export async function adsPublicRoutes(app: FastifyInstance) {
  /** Zernio vuelve aquí al terminar de autorizar los anuncios de una red (solo desde el panel; un solo uso). */
  app.get('/zernio/ads-return/:state', async (req: any, reply) => {
    if (await limited(ipLimitKey('zernio-ads-return', req.ip), 60, 60_000)) return reply.code(429).send('Demasiadas visitas; intenta de nuevo en un minuto.');
    const { code } = await finishAdsConnect(String(req.params.state), req.query ?? {});
    if (code === 'invalid') {
      await logEvent({ level: 'warn', source: 'channel', message: 'Anuncios: retorno de conexión con estado inválido o ya usado; se rechaza', details: { ip: req.ip } });
      return reply.code(403).send('forbidden');
    }
    return reply.redirect(`${config.publicBaseUrl}/#/anuncios?anuncios=${code}`);
  });
}
