import { assertFaithful } from '../creative/fidelity.js';
import type { FastifyInstance } from 'fastify';
import { assertUploadAllowed } from '../billing/limits.js';
import { ipLimitKey, limited } from '../identity/rate-limit.js';
import { z } from 'zod';
import { HttpError, requireRole, targetAccount } from '../access.js';
import fs from 'node:fs';
import { attachmentAbsolutePath } from '../attachments.js';
import { ZernioBusyError } from '../channels/zernio-budget.js';
import { ZernioError, zernioEnabled } from '../channels/zernio.js';
import { queryOne } from '../db.js';
import {
  cancelPublication, createPublication, deletePublication, getPublication, ListFilterSchema, listPublications, retryPublication, updatePublication,
} from '../social/posts.js';
import { assertMediaSize, identifyMedia, mediaFile, MEDIA_VIDEO_MAX_BYTES, mediaOfAsset, uploadPostMedia } from '../social/media.js';
import { withUploadSlot } from '../upload-slots.js';
import type { User } from '../types.js';
import { parse, sendRanged } from './util.js';

/** Publicaciones en las redes (Zernio): solo el administrador del negocio publica a su nombre. */

const idParam = (req: any) => parse(z.object({ id: z.string().uuid() }), req.params).id;

/** Negocio de la publicación: el del usuario o, para el administrador de la plataforma, el de la fila. */
async function accountFor(user: User, id: string): Promise<string> {
  if (user.role !== 'superadmin') {
    if (!user.account_id) throw new HttpError(403, 'Tu usuario no tiene un perfil asignado');
    return user.account_id;
  }
  const row = await queryOne<{ account_id: string }>(`SELECT account_id FROM social_publications WHERE id = $1`, [id]);
  if (!row) throw new HttpError(404, 'Publicación no encontrada');
  return row.account_id;
}

const on = () => {
  if (!zernioEnabled()) throw new HttpError(400, 'Las redes sociales no están activadas en esta instalación.');
};

export async function socialPostRoutes(api: FastifyInstance) {
  const admins = { preHandler: requireRole('admin') };

  api.get('/api/social-publications', admins, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query?.account_id);
    return listPublications(accountId, parse(ListFilterSchema, { month: req.query?.month }));
  });

  api.get('/api/social-publications/:id', admins, async (req: any) => {
    const id = idParam(req);
    return getPublication(await accountFor(req.user, id), id);
  });

  api.post('/api/social-publications', admins, async (req: any) => {
    on();
    const { account_id, ...body } = req.body ?? {};
    return createPublication(await targetAccount(req.user, account_id ?? req.query?.account_id), req.user.id, body);
  });

  api.put('/api/social-publications/:id', admins, async (req: any) => {
    on();
    const id = idParam(req);
    const { account_id: _ignored, ...body } = req.body ?? {};
    return updatePublication(await accountFor(req.user, id), req.user.id, id, body);
  });

  api.post('/api/social-publications/:id/cancel', admins, async (req: any) => {
    const id = idParam(req);
    return cancelPublication(await accountFor(req.user, id), id);
  });

  api.post('/api/social-publications/:id/retry', admins, async (req: any) => {
    on();
    const id = idParam(req);
    return retryPublication(await accountFor(req.user, id), id);
  });

  api.delete('/api/social-publications/:id', admins, async (req: any) => {
    const id = idParam(req);
    return deletePublication(await accountFor(req.user, id), id);
  });

  /**
   * Una pieza que hizo el motor creativo (Contenido o Publicidad) como foto o video de una publicación: la misma revisión
   * y subida a Zernio que un archivo subido a mano, sin tener que descargarla y volver a subirla.
   */
  api.post('/api/social-media/from-asset', admins, async (req: any) => {
    on();
    const accountId = await targetAccount(req.user, req.query?.account_id ?? req.body?.account_id);
    const { asset_id } = parse(z.object({ asset_id: z.string().uuid() }), req.body ?? {});
    if (await limited(`social-media:${accountId}`, 60, 60 * 60_000)) throw new HttpError(429, 'Subiste muchos archivos en la última hora; espera un poco.');
    const asset = await queryOne<{ file_path: string; kind: string; format: string; meta: unknown }>(
      `SELECT file_path, kind, format, meta FROM creative_assets WHERE id = $1 AND account_id = $2`, [asset_id, accountId],
    );
    if (!asset) throw new HttpError(404, 'Pieza no encontrada');
    if (asset.kind !== 'image' && asset.kind !== 'video') throw new HttpError(400, 'Solo se publican fotos o videos');
    assertFaithful(asset.meta);
    const abs = attachmentAbsolutePath(asset.file_path);
    const size = await fs.promises.stat(abs).then((st) => st.size).catch(() => -1);
    if (size < 0) throw new HttpError(404, 'El archivo de esa pieza ya no está guardado');
    assertMediaSize(asset.kind, size);
    await assertUploadAllowed(accountId, 0);
    const used = await mediaOfAsset(accountId, asset_id);
    if (used) return { ...used, asset_id };
    try {
      const media = await withUploadSlot(accountId, size, async () =>
        uploadPostMedia(accountId, await fs.promises.readFile(abs), asset.file_path.split('/').pop() || `pieza.${asset.format || 'jpg'}`, { asset: { id: asset_id, file: abs } }));
      return { ...media, asset_id };
    } catch (e) {
      if (e instanceof ZernioBusyError) throw new HttpError(503, 'La conexión con las redes está ocupada en este momento; inténtalo de nuevo en un minuto.');
      if (e instanceof ZernioError || /subir el archivo/.test(String((e as Error)?.message))) throw new HttpError(502, 'No se pudo subir el archivo a la red; inténtalo de nuevo.');
      throw e;
    }
  });

  /** La copia guardada de una foto o un video, para verla cuando la dirección de la red ya venció. */
  api.get('/api/social-media/preview', admins, async (req: any, reply) => {
    const accountId = await targetAccount(req.user, req.query?.account_id);
    const { url } = parse(z.object({ url: z.string().url().max(2000) }), { url: req.query?.url });
    const file = await mediaFile(accountId, url);
    const stat = file ? await fs.promises.stat(file.path).catch(() => null) : null;
    if (!file || !stat) throw new HttpError(404, 'Ese archivo ya no está guardado');
    reply.header('content-type', file.mime).header('cache-control', 'private, max-age=3600').header('x-content-type-options', 'nosniff');
    return sendRanged(req, reply, file.path);
  });

  /** Foto o video para una publicación: se revisa su tipo real y se sube a Zernio. */
  api.post('/api/social-media', admins, async (req: any) => {
    on();
    const accountId = await targetAccount(req.user, req.query?.account_id);
    if (!req.isMultipart?.()) throw new HttpError(400, 'Sube un archivo');
    // Cada archivo ocupa lugar en el límite compartido de Zernio: un tope por negocio.
    if (await limited(`social-media:${accountId}`, 60, 60 * 60_000)) throw new HttpError(429, 'Subiste muchos archivos en la última hora; espera un poco.');
    return withUploadSlot(accountId, Number(req.headers['content-length']), async () => {
      let file: { buffer: Buffer; name: string } | null = null;
      for await (const part of req.parts({ limits: { fileSize: MEDIA_VIDEO_MAX_BYTES } })) {
        if (part.type !== 'file') continue;
        const buffer: Buffer = await part.toBuffer();
        if (part.file.truncated) throw new HttpError(400, `El archivo supera ${Math.round(MEDIA_VIDEO_MAX_BYTES / 1024 / 1024)} MB`);
        file = { buffer, name: String(part.filename ?? 'archivo') };
      }
      if (!file) throw new HttpError(400, 'Sube un archivo');
      // Primero se revisa el archivo; se guarda una copia, así que cuenta para el almacenamiento (IN-19).
      assertMediaSize(identifyMedia(file.buffer, file.name).kind, file.buffer.length);
      await assertUploadAllowed(accountId, file.buffer.length);
      try {
        return await uploadPostMedia(accountId, file.buffer, file.name);
      } catch (e) {
        if (e instanceof ZernioBusyError) throw new HttpError(503, 'La conexión con las redes está ocupada en este momento; inténtalo de nuevo en un minuto.');
        if (e instanceof ZernioError || /subir el archivo/.test(String((e as Error)?.message))) throw new HttpError(502, 'No se pudo subir el archivo a la red; inténtalo de nuevo.');
        throw e;
      }
    });
  });
}
