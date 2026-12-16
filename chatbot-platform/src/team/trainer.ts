/**
 * Lo que hace el Entrenador en su turno diario con reglas fijas, antes de usar su IA (así pasa aunque hoy no tenga
 * presupuesto): anota y mide las decisiones del equipo, guarda la calificación del día de cada agente, deja pendientes
 * las pruebas de los agentes cuya ficha cambió y le lleva al Jefe (o al dueño, si el Jefe está apagado) un hallazgo
 * con lo notable: un agente que bajó más de 15 puntos o una prueba que falló.
 *
 * No cambia nada de ningún agente (ni lecciones ni niveles: eso llega en la etapa 3). Todo es de la cuenta.
 */
import { query } from '../db.js';
import { CATALOG } from './catalog.js';
import { requestChangedFichas, type EvalRow } from './evals.js';
import { DROP_POINTS, measurePass, saveScores, scoreDrops } from './measure.js';
import { sendFinding, type RuleTurn } from './rules.js';

/** Anotar, medir y guardar la calificación del día. Devuelve una línea para el historial del turno. */
export async function trainerPass(accountId: string, now: Date, timezone: string): Promise<string> {
  const { recorded, measured } = await measurePass(accountId, now);
  const scores = await saveScores(accountId, now, timezone);
  const rated = [...scores.values()].filter((s) => s.enough).length;
  const asked = await requestChangedFichas(accountId);
  return [
    `Anoté ${recorded} decisión${recorded === 1 ? '' : 'es'} y medí ${measured}.`,
    `${rated} agente${rated === 1 ? '' : 's'} con calificación.`,
    asked ? `Dejé pendientes las pruebas de ${asked} agente${asked === 1 ? '' : 's'} (cambió su ficha).` : '',
  ].filter(Boolean).join(' ');
}

const pct = (n: number) => `${Math.round(n * 10) / 10} %`;

/**
 * El hallazgo del Entrenador: caídas de más de DROP_POINTS puntos (contra la foto anterior) y pruebas que fallaron o
 * no se pudieron correr y todavía no avisó. Cada prueba se avisa una sola vez. Devuelve una línea (vacía si no hubo nada).
 */
export async function trainerFindings(accountId: string, now: Date, timezone: string): Promise<string> {
  const [drops, evals] = await Promise.all([
    scoreDrops(accountId, now, timezone),
    query<EvalRow>(
      `SELECT * FROM team_evals WHERE account_id = $1 AND status IN ('failed', 'error') AND reported_at IS NULL ORDER BY finished_at LIMIT 8`,
      [accountId],
    ),
  ]);
  if (!drops.length && !evals.length) return '';
  const evidencia = [
    ...drops.map((d) => `${CATALOG[d.role].title}: bajó de ${pct(d.antes)} a ${pct(d.ahora)} de aciertos en 30 días`),
    ...evals.filter((e) => e.role in CATALOG).map((e) => e.status === 'failed'
      ? `${CATALOG[e.role as keyof typeof CATALOG].title}: pasó ${e.passed} de ${e.total} pruebas (${e.reason === 'modelo' ? 'tras cambiarle el modelo' : e.reason === 'ficha' ? 'tras cambiar su ficha' : 'a pedido'})`
      : `${CATALOG[e.role as keyof typeof CATALOG].title}: sus pruebas no se pudieron correr`),
  ].slice(0, 8);
  const out: RuleTurn = { summary: '', taskIds: [] };
  const titulo = drops.length && evals.length ? 'Calificaciones y pruebas del equipo'
    : drops.length ? `Bajó la calificación de ${drops.length === 1 ? CATALOG[drops[0].role].title : `${drops.length} agentes`}`
      : 'Pruebas de agentes que fallaron';
  const note = await sendFinding(accountId, 'entrenador', {
    titulo,
    hallazgo: drops.length
      ? `Uno o más agentes bajaron más de ${DROP_POINTS} puntos de aciertos contra su calificación anterior.`
      : 'Las pruebas fijas de uno o más agentes fallaron: revisa su modelo o su ficha antes de dejarlos trabajar igual.',
    evidencia,
    sugerencia: 'Revisa sus decisiones en el Equipo (Ver decisiones). Las calificaciones no cambian lo que el agente puede hacer.',
  }, out);
  // La prueba queda avisada si el hallazgo salió (o ya había salido igual); si se topó con el límite, se avisa mañana.
  if (out.taskIds.length || /^Sin cambios/.test(note)) {
    if (evals.length) await query(`UPDATE team_evals SET reported_at = now() WHERE account_id = $1 AND id = ANY($2::uuid[])`, [accountId, evals.map((e) => e.id)]);
  }
  return note;
}
