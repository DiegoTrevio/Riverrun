/** Lo que ya se le cotizó al cliente en esta solicitud, para cambiar solo una parte («agrégale decoración»). */
import type { QuoteCatalog } from './agent.js';

/** Cantidades y datos de la cotización ya enviada en esta misma solicitud (los de una solicitud pasada no cuentan). */
export function previousQuote(c: Pick<QuoteCatalog, 'lastSent' | 'requestId'>): { quantities: Record<string, number>; inputs: Record<string, string> } | null {
  const q = c.lastSent;
  if (!q || q.request_id !== c.requestId) return null;
  return {
    quantities: Object.fromEntries((q.lines ?? []).filter((l) => l.code).map((l) => [l.code!.toUpperCase(), l.qty])),
    inputs: Object.fromEntries(Object.entries(q.calculator_inputs ?? {}).map(([k, v]) => [k, String(v)])),
  };
}
