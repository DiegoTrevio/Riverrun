/**
 * Los agentes de reglas (Vendedor, Seguimiento, Auditor) no usan IA: revisan cifras de la cuenta con reglas fijas y,
 * si algo pide atención, lo mandan como hallazgo al Jefe (si está encendido) o al dueño. El trabajo de fondo ya lo hace
 * el motor que existe (el agente que contesta, los recordatorios de cobro, el revisor de campañas cada hora).
 */
import { query, queryOne } from '../db.js';
import type { Role } from './catalog.js';

export interface Finding { titulo: string; hallazgo: string; evidencia: string[]; sugerencia?: string }

const money = (cents: number, currency: string) => `${(cents / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;

export async function ruleFindings(accountId: string, role: Role, timezone: string): Promise<Finding | null> {
  if (role === 'vendedor') {
    const r = await queryOne<{ n: number; oldest: Date | null }>(
      `SELECT count(*)::int AS n, min(status_changed_at) AS oldest FROM conversations
        WHERE account_id = $1 AND status = 'human' AND status_changed_at < now() - interval '2 hours'`,
      [accountId],
    );
    if (!r?.n) return null;
    const hours = r.oldest ? Math.floor((Date.now() - new Date(r.oldest).getTime()) / 3600_000) : 2;
    return {
      titulo: `${r.n} chat${r.n === 1 ? '' : 's'} esperan a una persona`,
      hallazgo: `${r.n} conversación${r.n === 1 ? '' : 'es'} pasaron a una persona y siguen sin atender (la más antigua, hace ${hours} h).`,
      evidencia: [`Conversaciones en «persona» por más de 2 horas: ${r.n}`],
      sugerencia: 'Atiéndelas en Conversaciones: contestar en menos de una hora multiplica la probabilidad de vender.',
    };
  }
  if (role === 'seguimiento') {
    const [due, stale] = await Promise.all([
      query<{ currency: string; n: number; cents: string }>(
        `SELECT currency, count(*)::int AS n, sum(amount_cents)::text AS cents FROM receivables
          WHERE account_id = $1 AND status = 'pending' AND due_date < (now() AT TIME ZONE $2)::date GROUP BY currency ORDER BY currency`,
        [accountId, timezone],
      ),
      queryOne<{ n: number }>(
        `SELECT count(*)::int AS n FROM pipeline_cards WHERE account_id = $1 AND closed_at IS NULL AND stage_entered_at < now() - interval '7 days'`,
        [accountId],
      ),
    ]);
    const evidencia = [
      ...due.map((d) => `Cobros vencidos sin pagar (${d.currency}): ${d.n}, por ${money(Number(d.cents), d.currency)}`),
      ...(stale?.n ? [`Oportunidades abiertas sin moverse en 7 días: ${stale.n}`] : []),
    ];
    if (!evidencia.length) return null;
    return {
      titulo: 'Ventas por recuperar',
      hallazgo: 'Hay cobros vencidos u oportunidades detenidas que se pueden recuperar.',
      evidencia,
      sugerencia: 'Revisa Cobros y el embudo; los recordatorios a clientes salen solo con tus reglas aprobadas.',
    };
  }
  if (role === 'auditor') {
    const rows = await query<{ verdict: string; action: string; n: number }>(
      `SELECT verdict, action, count(*)::int AS n FROM ad_judgments
        WHERE account_id = $1 AND decided_at > now() - interval '24 hours'
          AND (action IN ('suggested', 'pause_failed') OR verdict = 'revisar') GROUP BY verdict, action ORDER BY verdict, action`,
      [accountId],
    );
    if (!rows.length) return null;
    const label: Record<string, string> = { pausar: 'pausar', escalar: 'subir presupuesto', revisar: 'revisar', vigilar: 'vigilar', seguir: 'seguir', esperar: 'esperar' };
    return {
      titulo: 'Decisiones de anuncios que esperan a una persona',
      hallazgo: 'El revisor de campañas dejó decisiones en las últimas 24 horas que necesitan una persona.',
      evidencia: rows.map((r) => `${label[r.verdict] ?? r.verdict}${r.action === 'pause_failed' ? ' (la pausa falló)' : r.action === 'suggested' ? ' (sugerido)' : ''}: ${r.n}`),
      sugerencia: 'Revísalas en Anuncios: subir presupuesto y reanudar siempre los decides tú.',
    };
  }
  return null;
}
