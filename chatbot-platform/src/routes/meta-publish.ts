import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import { z } from 'zod';
import { requireRole, targetAccount } from '../access.js';
import { config } from '../config.js';
import { ipLimitKey, limited } from '../identity/rate-limit.js';
import { jpegCopy, mediaByLink } from '../social/media.js';
import {
  applyPublishPicks, finishPublishConnect, META_PUBLISH_COOKIE, META_PUBLISH_SESSION_MINUTES, publishSessionPages, startPublishConnect,
} from '../social/meta-publish-connect.js';
import { parse, sendRanged } from './util.js';

/**
 * Publicar directo en Facebook e Instagram, sin Zernio: conectar las páginas propias. Solo el administrador de la
 * plataforma, porque la app de Meta con acceso estándar solo sirve para quien tiene un rol en ella.
 */
export async function metaPublishRoutes(api: FastifyInstance) {
  const superadmin = { preHandler: requireRole('superadmin') };
  const idParam = (req: any) => parse(z.object({ id: z.string().uuid() }), req.params).id;

  api.post('/api/meta-publish/connect', superadmin, async (req: any, reply) => {
    const accountId = await targetAccount(req.user, req.body?.account_id ?? req.query?.account_id);
    const { url, nonce } = await startPublishConnect(accountId, req.user.id);
    reply.setCookie(META_PUBLISH_COOKIE, nonce, { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, path: '/meta/publish', maxAge: META_PUBLISH_SESSION_MINUTES * 60 });
    return { url };
  });

  api.get('/api/meta-publish/sessions/:id', superadmin, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query?.account_id);
    return { pages: await publishSessionPages(idParam(req), accountId) };
  });

  api.post('/api/meta-publish/sessions/:id/apply', superadmin, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query?.account_id);
    const b = parse(z.object({
      pages: z.array(z.object({ page_id: z.string().min(1).max(60), facebook: z.boolean().default(false), instagram: z.boolean().default(false) })).min(1).max(100),
    }), req.body ?? {});
    return { connected: await applyPublishPicks(idParam(req), accountId, b.pages) };
  });
}

export async function metaPublishPublicRoutes(app: FastifyInstance) {
  /** Regreso de Facebook. La dirección del panel lleva un código, nunca un texto: cualquiera puede armar el enlace. */
  app.get('/meta/publish/callback', async (req: any, reply) => {
    if (await limited(ipLimitKey('meta-publish-callback', req.ip), 60, 60_000)) return reply.code(429).send('Demasiadas visitas; intenta de nuevo en un minuto.');
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const nonce = String(req.cookies?.[META_PUBLISH_COOKIE] ?? '');
    reply.clearCookie(META_PUBLISH_COOKIE, { path: '/meta/publish' });
    const back = (params: string) => reply.redirect(`${config.publicBaseUrl}/#/conexiones?${params}`);
    if (q.error || !q.code || !q.state) return back('directo_error=cancelado');
    const r = await finishPublishConnect(String(q.state), String(q.code), nonce);
    return back('error' in r ? `directo_error=${r.error}` : `directo=${r.sessionId}&account_id=${r.accountId}`);
  });

  /** Foto o video de una publicación, por enlace firmado que vence: Meta lo descarga de aquí para publicarlo. */
  app.get('/social-media/:id', async (req: any, reply) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const file = await mediaByLink(String(req.params.id), String(q.e ?? ''), String(q.f ?? ''), String(q.s ?? ''));
    if (!file || !fs.existsSync(file.path)) return reply.code(404).send();
    // Convertir una foto cuesta: un enlace vigente no sirve para pedirla sin parar.
    if (await limited(`social-media:${file.path}`, 60, 60_000)) return reply.code(429).send();
    reply.header('cache-control', 'private, max-age=3600').header('x-content-type-options', 'nosniff');
    if (q.f === 'jpg') return reply.header('content-type', 'image/jpeg').send(await jpegCopy(file.path));
    reply.header('content-type', file.mime);
    return sendRanged(req, reply, file.path);
  });
}
