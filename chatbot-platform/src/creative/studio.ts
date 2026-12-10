/**
 * Estudio de imagen del módulo Contenido (motor: vidios/studio.py, contrato en docs/motor-creativo.md):
 * - Ideas: el trabajo `ideas` deja un json con conceptos; aquí se guardan en `creative_ideas` para que el negocio
 *   guarde o descarte cada una, y una idea se usa como pedido de un trabajo `variaciones` (`idea_id`).
 * - Clonar estilo: la imagen de referencia se pasa directo al motor (no se guarda en Riverrun ni cuenta como foto
 *   del producto); el negocio recibe el nombre que le dio el motor para pedir el trabajo `clonar`.
 * Variaciones, traducir y editar no necesitan nada propio aquí: son trabajos normales del motor.
 */
import fs from 'node:fs/promises';
import { z } from 'zod';
import { HttpError, notFound } from '../access.js';
import { attachmentAbsolutePath } from '../attachments.js';
import { query, queryOne } from '../db.js';
import { logEvent } from '../logs.js';
import { identifyPhoto, PHOTO_MAX_BYTES } from './files.js';
import * as motor from './motor-client.js';
import { getProduct, syncProduct } from './service.js';

export const IDEA_STATUSES = ['new', 'saved', 'discarded'] as const;
export const STYLE_REFERENCE_MAX_BYTES = PHOTO_MAX_BYTES;

/** Lo que el motor escribe en `output/estudio/ideas-<trabajo>.json`; se valida (dato externo) y se recorta a los topes. */
const MotorIdea = z.object({
  titulo: z.string().trim().min(1).max(200),
  angulo: z.string().trim().max(1000).default(''),
  pedido: z.string().trim().min(1).max(1500),
  texto: z.object({ title: z.string().max(200), subtitle: z.string().max(200), cta: z.string().max(80) }).partial().default({}),
});
const MotorIdeas = z.object({ ideas: z.array(z.unknown()).max(20) });

interface IdeaRow { id: string; product_id: string | null; job_id: string; position: number; title: string; angle: string; brief: string; copy: Record<string, string>; status: string; created_at: Date; updated_at: Date }
export const publicIdea = (i: IdeaRow) => ({ id: i.id, product_id: i.product_id, job_id: i.job_id, title: i.title, angle: i.angle, brief: i.brief, copy: i.copy, status: i.status, created_at: i.created_at });

/** Trabajo `ideas` terminado: cada idea válida se guarda «nueva». Una idea mal formada se omite, no tumba las demás. */
export async function applyIdeaOutputs(job: { id: string; account_id: string; product_id: string | null }): Promise<number> {
  const assets = await query<{ file_path: string; motor_path: string }>(`SELECT file_path, motor_path FROM creative_assets WHERE job_id = $1 AND kind = 'json' AND motor_path LIKE 'output/estudio/ideas-%'`, [job.id]);
  let saved = 0;
  for (const a of assets) {
    let list: unknown[];
    try {
      list = MotorIdeas.parse(JSON.parse(await fs.readFile(attachmentAbsolutePath(a.file_path), 'utf8'))).ideas;
    } catch {
      await logEvent({ level: 'warn', source: 'system', message: 'Contenido: no se pudieron leer las ideas que trajo el motor', accountId: job.account_id, details: { creative_job_id: job.id, path: a.motor_path } });
      continue;
    }
    for (const [position, raw] of list.entries()) {
      const r = MotorIdea.safeParse(raw);
      if (!r.success) continue;
      const i = r.data;
      const copy = Object.fromEntries(Object.entries(i.texto).filter(([, v]) => typeof v === 'string' && v.trim()));
      const row = await queryOne(
        `INSERT INTO creative_ideas (account_id, product_id, job_id, position, title, angle, brief, copy) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (job_id, position) DO NOTHING RETURNING id`,
        [job.account_id, job.product_id, job.id, position, i.titulo.slice(0, 80), i.angulo.slice(0, 300), i.pedido, JSON.stringify(copy)],
      );
      if (row) saved += 1;
    }
  }
  if (!saved) await logEvent({ level: 'warn', source: 'system', message: 'Contenido: el trabajo de ideas terminó sin ideas útiles', accountId: job.account_id, details: { creative_job_id: job.id } });
  return saved;
}

export async function listIdeas(accountId: string, o: { product_id?: string; status?: string } = {}): Promise<IdeaRow[]> {
  return query<IdeaRow>(
    `SELECT * FROM creative_ideas WHERE account_id = $1 AND ($2::uuid IS NULL OR product_id = $2) AND ($3::text IS NULL OR status = $3)
     ORDER BY created_at DESC, position LIMIT 200`,
    [accountId, o.product_id ?? null, o.status ?? null],
  );
}

/** Guardar, descartar o volver a «nueva» una idea (el gesto de deslizar). */
export async function setIdeaStatus(accountId: string, id: string, status: (typeof IDEA_STATUSES)[number]): Promise<IdeaRow> {
  const row = await queryOne<IdeaRow>(`UPDATE creative_ideas SET status = $3, updated_at = now() WHERE id = $1 AND account_id = $2 RETURNING *`, [id, accountId, status]);
  if (!row) throw notFound('Idea no encontrada');
  return row;
}

/** El pedido de una idea de la cuenta y del producto, para usarlo en un trabajo; descartada = 400. */
export async function ideaBrief(accountId: string, productId: string, id: string): Promise<string> {
  const row = await queryOne<IdeaRow>(`SELECT * FROM creative_ideas WHERE id = $1 AND account_id = $2`, [id, accountId]);
  if (!row || row.product_id !== productId) throw notFound('Idea no encontrada');
  if (row.status === 'discarded') throw new HttpError(400, 'Esa idea está descartada; guárdala primero si quieres usarla.', undefined, { code: 'idea_discarded' });
  return row.brief;
}

/** Imagen de referencia para clonar su estilo: se revisa que sea una imagen completa y se pasa al motor. */
export async function uploadStyleReference(accountId: string, productId: string, buffer: Buffer): Promise<{ name: string }> {
  if (buffer.length > STYLE_REFERENCE_MAX_BYTES) throw new HttpError(400, 'La imagen supera 15 MB');
  const type = identifyPhoto(buffer, false);
  if (!type) throw new HttpError(400, 'Formato no válido o imagen dañada: usa una imagen JPG, PNG o WEBP completa');
  await syncProduct(await getProduct(accountId, productId));
  const r = await motor.uploadStyleReference(accountId, productId, { buffer, filename: `referencia${type.ext}`, mime: type.mime });
  return { name: r.name };
}
