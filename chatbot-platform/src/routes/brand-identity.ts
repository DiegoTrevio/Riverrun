/**
 * Identidad del negocio (Ajustes → Identidad y el asistente para crear el agente): logo, colores, tono y contacto. No
 * pide el complemento de Contenido ni el motor: toda empresa tiene su identidad.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError, notFound, requireRole, targetAccount } from '../access.js';
import { assertUploadAllowed } from '../billing/limits.js';
import { identityLogo, saveIdentity, saveIdentityLogo } from '../brand-identity.js';
import { BrandProfile, clearLogo, getBrand, publicBrand, type BrandRow } from '../creative/brand.js';
import { LOGO_MAX_BYTES, removeRel } from '../creative/files.js';
import { limited } from '../identity/rate-limit.js';
import { logEvent } from '../logs.js';
import { parse } from './util.js';

const view = (b: BrandRow) => {
  const { profile, confirmed, has_logo, updated_at, pending } = publicBrand(b);
  return { profile, confirmed, has_logo, updated_at, pending };
};

export async function brandIdentityRoutes(api: FastifyInstance) {
  const admins = { preHandler: requireRole('admin') };
  const accountOf = (req: any) => targetAccount(req.user, req.query?.account_id);

  api.get('/api/brand-identity', admins, async (req: any) => view(await getBrand(await accountOf(req))));

  /** Guarda lo revisado: cada campo enviado queda confirmado y se aplica al chat web y a las cotizaciones. */
  api.put('/api/brand-identity', admins, async (req: any) => {
    const accountId = await accountOf(req);
    const b = parse(z.object({ profile: BrandProfile }), req.body);
    const { brand, applied } = await saveIdentity(accountId, b.profile);
    await logEvent({ level: 'info', source: 'admin', message: 'Identidad del negocio guardada', accountId, details: applied });
    return { ...view(brand), applied };
  });

  api.post('/api/brand-identity/logo', admins, async (req: any) => {
    const accountId = await accountOf(req);
    if (await limited(`brand-logo:${accountId}`, 30, 3_600_000)) throw new HttpError(429, 'Cambiaste el logo muchas veces en la última hora; espera un rato.');
    if (!req.isMultipart?.()) throw new HttpError(400, 'Elige un archivo');
    const file = await req.file({ limits: { fileSize: LOGO_MAX_BYTES, files: 1 } });
    if (!file) throw new HttpError(400, 'Elige un archivo');
    const buffer: Buffer = await file.toBuffer().catch(() => { throw new HttpError(400, 'El logo supera 5 MB'); });
    await assertUploadAllowed(accountId, buffer.length);
    return view(await saveIdentityLogo(accountId, buffer));
  });

  api.delete('/api/brand-identity/logo', admins, async (req: any) => {
    const { brand, previous } = await clearLogo(await accountOf(req));
    if (previous) await removeRel(previous);
    return view(brand);
  });

  api.get('/api/brand-identity/logo', admins, async (req: any, reply) => {
    const logo = await identityLogo(await accountOf(req));
    if (!logo) throw notFound('No hay logo');
    return reply.header('content-type', logo.mime).header('x-content-type-options', 'nosniff').header('cache-control', 'private, no-cache')
      .header('content-security-policy', "default-src 'none'; sandbox").send(logo.data);
  });
}
