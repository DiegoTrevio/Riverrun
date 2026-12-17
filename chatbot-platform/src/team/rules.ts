/**
 * Los agentes de reglas (Vendedor, Seguimiento, Auditor) no usan IA ni mandan nada a clientes: revisan cifras de la
 * cuenta con reglas fijas, toman de su bandeja las tareas de su contrato y mandan tareas y hallazgos. El trabajo de fondo
 * ya lo hace el motor que existe (el agente que contesta, los recordatorios de cobro, el revisor de campañas cada hora).
 *
 * - Vendedor (cada hora): anota cada venta con su anuncio de origen (src/team/sales.ts) y le pasa al Auditor las que
 *   vinieron de un anuncio (`venta`); le pasa a Seguimiento los interesados que no cerraron (`interesado_sin_cierre`);
 *   avisa de chats que esperan a una persona.
 * - Seguimiento (cada día): recibe los interesados (los anota al momento) y en su revisión diaria los junta en un hallazgo
 *   con los cobros vencidos y las oportunidades detenidas.
 * - Auditor (cada hora): mide cada venta contra la decisión del revisor de campañas que estaba vigente para su anuncio;
 *   avisa en el momento si el revisor pausó (o no pudo pausar) una campaña por gastar de más, y si hay un problema de pago
 *   o de precio (src/team/price-alerts.ts); una vez al día manda
 *   `resultados_anuncios` a Campaña, Probador, Estratega y Entrenador; avisa de decisiones que esperan a una persona; y
 *   anota y mide las decisiones del equipo (src/team/measure.ts).
 *
 * Solo le mandan tareas a agentes encendidos (una tarea a uno apagado caducaría y le llegaría al dueño como falla).
 * Todo es de la cuenta: cada consulta va por `account_id`.
 */
import { query, queryOne } from '../db.js';
import { CATALOG, type Role } from './catalog.js';
import { tellOwner } from './digest.js';
import { measurePass } from './measure.js';
import { priceAlertPass } from './price-alerts.js';
import { recordSales, staleLeads, SALES_LOOKBACK_DAYS, type SaleRow } from './sales.js';
import * as ts from './store.js';

export interface Finding { titulo: string; hallazgo: string; evidencia: string[]; sugerencia?: string }
export interface RuleTurn { summary: string; taskIds: string[] }

/** Tareas de su bandeja que un agente de reglas procesa por turno. */
export const RULE_INBOX_PER_RUN = 30;
/** Cada cuánto manda el Auditor los resultados de anuncios. */
export const RESULTS_EVERY_HOURS = 20;
/** A quién le llegan los resultados de anuncios (los que están encendidos). */
export const RESULTS_TO: Role[] = ['campana', 'probador', 'estratega', 'entrenador'];

const money = (cents: number, currency: string) => `${(cents / 100).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
const amount = (v: number | string, currency: string) => `${Number(v).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${currency ? ` ${currency}` : ''}`;

/** Los hallazgos de horario de cada agente de reglas (lo que ya existía; Seguimiento suma sus interesados). */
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

const enabled = async (accountId: string, role: Role) => (await ts.getAgent(accountId, role)).enabled;
const isLimit = (e: unknown) => e instanceof ts.TaskError && e.code === 'limite';

/** Manda el hallazgo al Jefe (si está encendido) o al dueño; el mismo hallazgo no se repite en 20 horas. */
export async function sendFinding(accountId: string, role: Role, finding: Finding, out: RuleTurn): Promise<string> {
  const payload = { hallazgo: finding.hallazgo, evidencia: finding.evidencia.slice(0, 8), ...(finding.sugerencia ? { sugerencia: finding.sugerencia } : {}) };
  const repeated = await queryOne(
    `SELECT 1 FROM team_tasks WHERE account_id = $1 AND from_agent = $2 AND kind = 'hallazgo' AND payload = $3::jsonb AND created_at > now() - interval '20 hours'`,
    [accountId, role, JSON.stringify(payload)],
  );
  if (repeated) return `Sin cambios desde el último aviso: ${finding.titulo}.`;
  const jefe = await enabled(accountId, 'jefe');
  try {
    const task = await ts.sendTask({ accountId, from: role, to: jefe ? 'jefe' : 'owner', kind: 'hallazgo', title: finding.titulo, payload });
    out.taskIds.push(task.id);
  } catch (e) {
    if (isLimit(e)) return `${finding.titulo} (queda para el siguiente turno: llegué al tope de tareas).`;
    throw e;
  }
  return `${finding.titulo} (avisé a ${jefe ? 'Jefe' : 'el dueño'}).`;
}

/** Toma de la bandeja las tareas de su contrato (las más antiguas primero). */
async function claimAll(accountId: string, role: Role): Promise<ts.TaskRow[]> {
  const out: ts.TaskRow[] = [];
  for (let i = 0; i < RULE_INBOX_PER_RUN; i++) {
    const t = await ts.claimTask(accountId, role);
    if (!t) break;
    out.push(t);
  }
  return out;
}

/** Una tarea con un tipo que este agente no procesa (p. ej. de antes de un cambio): se cierra explicando por qué. */
async function rejectUnknown(task: ts.TaskRow, role: Role): Promise<boolean> {
  if (CATALOG[role].accepts.includes(task.kind)) return false;
  await ts.failTask(task, `${CATALOG[role].title} no procesa tareas de tipo «${task.kind}».`);
  return true;
}

// --- Vendedor ----------------------------------------------------------------------------------------------------------

async function vendedorTurn(accountId: string, timezone: string, out: RuleTurn): Promise<string[]> {
  const notes: string[] = [];
  const me = await ts.getAgent(accountId, 'vendedor');
  // Ventas desde que lo encendieron (y a lo más 7 días atrás): no anota de golpe todo el historial.
  const floor = Date.now() - SALES_LOOKBACK_DAYS * 86400_000;
  const since = new Date(Math.max(floor, me.enabled_at ? new Date(me.enabled_at).getTime() : floor));
  const sales = await recordSales(accountId, since);
  const fromAds = sales.filter((s) => s.platform_ad_id);
  let passed = 0;
  if (fromAds.length && await enabled(accountId, 'auditor')) {
    for (const s of fromAds) {
      const task = await sendSale(accountId, s);
      if (task) { out.taskIds.push(task); passed++; }
    }
  }
  if (sales.length) {
    notes.push(`Anoté ${sales.length} venta${sales.length === 1 ? '' : 's'}: ${fromAds.length} vino${fromAds.length === 1 ? '' : 'ieron'} de un anuncio${passed ? ` (${passed} pasada${passed === 1 ? '' : 's'} al Auditor)` : ''}.`);
  }

  if (await enabled(accountId, 'seguimiento')) {
    const leads = await staleLeads(accountId);
    let sent = 0;
    for (const l of leads) {
      try {
        const task = await ts.sendTask({
          accountId, from: 'vendedor', to: 'seguimiento', kind: 'interesado_sin_cierre',
          title: `Interesado sin cierre: tarjeta #${l.card_id} (${l.stage})`.slice(0, 200),
          payload: {
            conversacion_id: l.conversation_id, tarjeta_id: l.card_id, etapa: l.stage, dias_sin_movimiento: Math.min(365, l.days),
            ...(Number(l.value) > 0 ? { valor: Number(l.value), moneda: l.currency } : {}), anuncio_id: l.platform_ad_id,
          },
        });
        out.taskIds.push(task.id);
        sent++;
      } catch (e) {
        // El tope de tareas por hora o de bandeja: los demás, en el siguiente turno.
        if (isLimit(e)) break;
        throw e;
      }
    }
    if (sent) notes.push(`Pasé ${sent} interesado${sent === 1 ? '' : 's'} sin cierre a Seguimiento.`);
  }

  const finding = await ruleFindings(accountId, 'vendedor', timezone);
  if (finding) notes.push(await sendFinding(accountId, 'vendedor', finding, out));
  return notes;
}

/** Le pasa la venta al Auditor y la deja ligada a su tarea. */
async function sendSale(accountId: string, s: SaleRow): Promise<string | null> {
  try {
    const task = await ts.sendTask({
      accountId, from: 'vendedor', to: 'auditor', kind: 'venta',
      title: `Venta de ${amount(s.value, s.currency)} desde «${s.ad_name || s.platform_ad_id}»`.slice(0, 200),
      payload: {
        venta_id: s.id, conversacion_id: s.conversation_id, tarjeta_id: s.card_id, valor: Number(s.value), moneda: s.currency,
        ganada_en: new Date(s.won_at).toISOString(), anuncio_id: s.platform_ad_id, borrador_id: s.draft_id, anuncio: s.ad_name || null,
      },
    });
    await query(`UPDATE team_sales SET task_id = $3 WHERE id = $1 AND account_id = $2`, [s.id, accountId, task.id]);
    return task.id;
  } catch (e) {
    if (isLimit(e)) return null;
    throw e;
  }
}

// --- Seguimiento -------------------------------------------------------------------------------------------------------

async function seguimientoTurn(accountId: string, timezone: string, scheduled: boolean, runId: string | null, out: RuleTurn): Promise<string[]> {
  const notes: string[] = [];
  // Lo que llega se anota al momento (la tarea queda entregada) y se junta en la revisión diaria.
  const inbox = await claimAll(accountId, 'seguimiento');
  let kept = 0;
  for (const t of inbox) {
    if (await rejectUnknown(t, 'seguimiento')) continue;
    await ts.deliverTask(t, { resumen: 'Anotado: va en mi revisión diaria para el Jefe (o el dueño).' });
    kept++;
  }
  if (kept) notes.push(`Anoté ${kept} interesado${kept === 1 ? '' : 's'} sin cierre para mi revisión diaria.`);
  if (!scheduled) return notes;

  const last = await ts.lastScheduledRun(accountId, 'seguimiento', runId);
  const since = new Date(Math.max(Date.now() - 48 * 3600_000, last ? new Date(last).getTime() : 0));
  const leads = await query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM team_tasks WHERE account_id = $1 AND to_agent = 'seguimiento' AND kind = 'interesado_sin_cierre' AND status = 'done'
        AND finished_at >= $2 ORDER BY finished_at LIMIT 20`,
    [accountId, since],
  );
  const base = await ruleFindings(accountId, 'seguimiento', timezone);
  if (!base && !leads.length) return notes;
  // Sin nombres ni teléfonos: la tarjeta, su columna, los días y el valor bastan para encontrarla en el embudo.
  const leadLines = leads.map(({ payload: p }) => {
    const value = typeof p.valor === 'number' ? `, ${amount(p.valor, String(p.moneda ?? ''))}` : '';
    return `Tarjeta #${p.tarjeta_id} en «${p.etapa}», ${p.dias_sin_movimiento} días sin moverse${value}${p.anuncio_id ? ' (vino de un anuncio)' : ''}`;
  });
  const finding: Finding = base
    ? { ...base, evidencia: [...base.evidencia, ...(leadLines.length ? [`Interesados sin cierre: ${leadLines.length}`] : []), ...leadLines].slice(0, 8) }
    : {
      titulo: `${leads.length} interesado${leads.length === 1 ? '' : 's'} sin cierre`,
      hallazgo: 'Clientes que avanzaron en el embudo o pidieron cotización y dejaron de contestar sin comprar.',
      evidencia: leadLines.slice(0, 8),
      sugerencia: 'Revísalos en el embudo; un mensaje a un cliente sale solo si tú lo apruebas (y nunca a quien pidió que no le escribieran).',
    };
  notes.push(await sendFinding(accountId, 'seguimiento', finding, out));
  return notes;
}

// --- Auditor -----------------------------------------------------------------------------------------------------------

async function auditorTurn(accountId: string, timezone: string, scheduled: boolean, runId: string | null, out: RuleTurn): Promise<string[]> {
  const notes: string[] = [];
  const inbox = await claimAll(accountId, 'auditor');
  let measured = 0;
  for (const t of inbox) {
    if (await rejectUnknown(t, 'auditor')) continue;
    await ts.deliverTask(t, await measureSale(accountId, t));
    measured++;
  }
  if (measured) notes.push(`Medí ${measured} venta${measured === 1 ? '' : 's'} contra las decisiones del revisor de campañas.`);
  if (!scheduled) return notes;

  const me = await ts.getAgent(accountId, 'auditor');
  const last = await ts.lastScheduledRun(accountId, 'auditor', runId);
  // Pausas desde su último turno de horario (o desde que lo encendieron), a lo más 24 horas atrás.
  const since = new Date(Math.max(Date.now() - 24 * 3600_000, last ? new Date(last).getTime() : 0, me.enabled_at ? new Date(me.enabled_at).getTime() : 0));
  const paused = await query<{ id: string; name: string; action: string; reason: string }>(
    `SELECT j.id::text, d.name, j.action, j.reason FROM ad_judgments j JOIN ad_whatsapp_drafts d ON d.id = j.draft_id AND d.account_id = j.account_id
      WHERE j.account_id = $1 AND j.action IN ('paused', 'pause_failed') AND j.decided_at >= $2 ORDER BY j.decided_at LIMIT 10`,
    [accountId, since],
  );
  for (const p of paused) {
    // Urgente (lista cerrada URGENT): le llega en el momento. Solo avisa: reanudar o subir presupuesto lo decide el dueño.
    const r = await tellOwner(accountId, {
      source: 'auditor', kind: 'hallazgo', urgency: 'campana_pausada', dedupeKey: `campana_pausada:${p.id}`,
      title: p.action === 'paused' ? `Se pausó la campaña «${p.name}» por gastar de más` : `No se pudo pausar la campaña «${p.name}»`,
      body: `${p.reason}\n\n${p.action === 'paused' ? 'El revisor de campañas la pausó: ya no gasta. Reanudarla la decides tú en Anuncios.' : 'Sigue gastando: revísala ya en Anuncios.'}`,
    });
    if (r === 'sent') notes.push(`Avisé al dueño: ${p.action === 'paused' ? 'campaña pausada' : 'pausa fallida'} («${p.name}»).`);
  }
  // Aviso de pago o precio (urgente): anuncios con un precio que ya cambió en el inventario y chats donde un cliente
  // dice que su pago no pasó o que le dieron otro precio (src/team/price-alerts.ts). Solo avisa al dueño.
  notes.push(...await priceAlertPass(accountId, since));

  const results = await sendResults(accountId, out);
  if (results) notes.push(results);
  // Medir (etapa 2): anota las decisiones del equipo y mide las que ya cumplieron su ventana (src/team/measure.ts).
  const pass = await measurePass(accountId);
  if (pass.measured) notes.push(`Medí ${pass.measured} decisión${pass.measured === 1 ? '' : 'es'} del equipo.`);
  const finding = await ruleFindings(accountId, 'auditor', timezone);
  if (finding) notes.push(await sendFinding(accountId, 'auditor', finding, out));
  return notes;
}

/** La venta contra la decisión del revisor que estaba vigente para su anuncio cuando se ganó. */
async function measureSale(accountId: string, task: ts.TaskRow): Promise<{ registrada: boolean; resumen: string }> {
  const p = task.payload as { venta_id: string; borrador_id: string | null; ganada_en: string; anuncio: string | null };
  const sale = await queryOne<{ id: string }>(`SELECT id FROM team_sales WHERE id = $1 AND account_id = $2`, [p.venta_id, accountId]);
  if (!sale) return { registrada: false, resumen: 'La venta ya no está registrada (se borró la tarjeta o la conversación).' };
  const judgment = p.borrador_id ? await queryOne<{ id: string; verdict: string; rule: string }>(
    `SELECT id::text, verdict, rule FROM ad_judgments WHERE account_id = $1 AND draft_id = $2 AND decided_at <= $3
      ORDER BY decided_at DESC, id DESC LIMIT 1`,
    [accountId, p.borrador_id, p.ganada_en],
  ) : null;
  await query(`UPDATE team_sales SET judgment_id = $3, measured_at = now() WHERE id = $1 AND account_id = $2`, [sale.id, accountId, judgment?.id ?? null]);
  const ad = p.anuncio ? `«${p.anuncio}»` : 'el anuncio';
  return {
    registrada: true,
    resumen: judgment
      ? `Venta contada para ${ad}. Cuando se ganó, el revisor decía «${judgment.verdict}» (regla ${judgment.rule}).`
      : `Venta contada para ${ad}. El revisor de campañas todavía no había decidido sobre ese anuncio.`,
  };
}

/** Una vez al día (si hubo decisiones): las decisiones del revisor con sus cifras, a los que las usan y están encendidos. */
async function sendResults(accountId: string, out: RuleTurn): Promise<string | null> {
  const recent = await queryOne(
    `SELECT 1 FROM team_tasks WHERE account_id = $1 AND from_agent = 'auditor' AND kind = 'resultados_anuncios' AND created_at > now() - make_interval(hours => $2)`,
    [accountId, RESULTS_EVERY_HOURS],
  );
  if (recent) return null;
  const rows = await query<{ draft_id: string; name: string; verdict: string; rule: string; metrics: Record<string, unknown> }>(
    `SELECT * FROM (
       SELECT DISTINCT ON (j.draft_id) j.draft_id, d.name, j.verdict, j.rule, j.metrics, j.decided_at
         FROM ad_judgments j JOIN ad_whatsapp_drafts d ON d.id = j.draft_id AND d.account_id = j.account_id
        WHERE j.account_id = $1 AND j.decided_at > now() - interval '24 hours'
        ORDER BY j.draft_id, j.decided_at DESC, j.id DESC
     ) x ORDER BY decided_at DESC LIMIT 20`,
    [accountId],
  );
  if (!rows.length) return null;
  const targets: Role[] = [];
  for (const r of RESULTS_TO) if (await enabled(accountId, r)) targets.push(r);
  if (!targets.length) return null;
  const sold = (await queryOne<{ n: number }>(
    `SELECT count(*)::int AS n FROM team_sales WHERE account_id = $1 AND draft_id IS NOT NULL AND won_at > now() - interval '24 hours'`,
    [accountId],
  ))?.n ?? 0;
  const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.min(n, 100_000_000) : 0; };
  const nullable = (v: unknown) => (v === null || v === undefined ? null : num(v));
  const payload = {
    periodo: 'Últimas 24 horas',
    decisiones: rows.map((r) => ({
      anuncio: (r.name || 'Anuncio sin nombre').slice(0, 200), borrador_id: r.draft_id, veredicto: r.verdict, regla: r.rule.slice(0, 40),
      gasto: num(r.metrics?.spend), chats: Math.trunc(num(r.metrics?.chats)), ventas: Math.trunc(num(r.metrics?.sales)),
      costo_por_chat: nullable(r.metrics?.cost_per_chat), costo_por_venta: nullable(r.metrics?.cost_per_sale),
      moneda: String(r.metrics?.currency ?? '').slice(0, 3),
    })),
    ventas_registradas: sold,
  };
  const title = `Resultados de anuncios: ${rows.length} anuncio${rows.length === 1 ? '' : 's'}, ${sold} venta${sold === 1 ? '' : 's'}`;
  const sentTo: Role[] = [];
  for (const to of targets) {
    try {
      const task = await ts.sendTask({ accountId, from: 'auditor', to, kind: 'resultados_anuncios', title, payload });
      out.taskIds.push(task.id);
      sentTo.push(to);
    } catch (e) {
      if (isLimit(e)) continue;
      throw e;
    }
  }
  return sentTo.length ? `Mandé los resultados de ${rows.length} anuncio${rows.length === 1 ? '' : 's'} a ${sentTo.map((t) => CATALOG[t].title).join(', ')}.` : null;
}

/**
 * Un turno de un agente de reglas. `tarea`: solo procesa su bandeja. `horario` y `manual`: su bandeja y su revisión.
 * El Vendedor no tiene bandeja: siempre hace su revisión. `runId`: el turno en curso (no cuenta como «el anterior»).
 */
export async function ruleTurn(o: { accountId: string; role: Role; trigger: 'horario' | 'tarea' | 'manual'; timezone: string; runId?: string | null }): Promise<RuleTurn> {
  const out: RuleTurn = { summary: '', taskIds: [] };
  const scheduled = o.trigger !== 'tarea';
  let notes: string[] = [];
  if (o.role === 'vendedor') notes = await vendedorTurn(o.accountId, o.timezone, out);
  else if (o.role === 'seguimiento') notes = await seguimientoTurn(o.accountId, o.timezone, scheduled, o.runId ?? null, out);
  else if (o.role === 'auditor') notes = await auditorTurn(o.accountId, o.timezone, scheduled, o.runId ?? null, out);
  out.summary = (notes.join(' ') || 'Sin novedades.').slice(0, 1000);
  return out;
}
