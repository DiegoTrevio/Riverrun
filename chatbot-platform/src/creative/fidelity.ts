/**
 * Que ninguna campaña salga con una imagen que no es el producto del negocio. El motor dice en `meta.copy.revision` de
 * cada pieza (contrato en docs/motor-creativo.md) si el producto es el de la foto o lo redibujó la IA, y qué encontró al
 * compararla. Una pieza reprobada, o redibujada sin que nadie la comparara, no se publica ni se anuncia hasta que una
 * persona la compara con su foto y lo confirma (`meta.fidelidad`). Lo que sube el negocio no pasa por aquí.
 */
import { HttpError, notFound } from '../access.js';
import { queryOne } from '../db.js';
import { logEvent } from '../logs.js';

export interface FidelityHold { reason: 'reprobada' | 'sin_revisar'; problems: string[] }
interface Meta { copy?: unknown; fidelidad?: unknown }

const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** Por qué la pieza espera a una persona, o null si ya se puede usar. */
export function fidelityHold(meta: unknown): FidelityHold | null {
  const m = record(meta) as Meta | null;
  const rev = record(record(m?.copy)?.revision);
  if (!rev || record(m?.fidelidad)?.confirmada_en) return null;
  const problems = (Array.isArray(rev.problemas) ? rev.problemas : []).map(String).filter(Boolean).slice(0, 6);
  if (rev.ok === false) return { reason: 'reprobada', problems };
  if (rev.producto === 'redibujado' && rev.revisada === false) return { reason: 'sin_revisar', problems: [] };
  return null;
}

const MESSAGE: Record<FidelityHold['reason'], string> = {
  reprobada: 'Esta pieza no pasó la revisión. Compárala con tu foto en Contenido o Publicidad y confírmala ahí, o usa otra.',
  sin_revisar: 'La IA redibujó tu producto en esta pieza y nadie la ha comparado con tu foto. Compárala en Contenido o Publicidad y confírmala ahí antes de usarla.',
};

/** Lo llaman todos los caminos que sacan una pieza de Riverrun: publicaciones, anuncios de WhatsApp y Meta Ads. */
export function assertFaithful(meta: unknown): void {
  const hold = fidelityHold(meta);
  if (hold) throw new HttpError(409, MESSAGE[hold.reason], undefined, { code: 'piece_not_confirmed' });
}

/** Una persona comparó la pieza con su foto y dice que sí es su producto: desde ahí se puede usar. */
export async function confirmFaithful(accountId: string, assetId: string, userId: string): Promise<{ job_id: string | null }> {
  const row = await queryOne<{ job_id: string | null }>(
    `UPDATE creative_assets SET meta = jsonb_set(meta, '{fidelidad}', jsonb_build_object('confirmada_en', now(), 'usuario_id', $3::text))
      WHERE id = $1 AND account_id = $2 RETURNING job_id`, [assetId, accountId, userId]);
  if (!row) throw notFound('Pieza no encontrada');
  await logEvent({ level: 'info', source: 'admin', message: 'Contenido: una persona confirmó que la pieza es fiel al producto', accountId, details: { asset_id: assetId, user_id: userId } });
  return row;
}
