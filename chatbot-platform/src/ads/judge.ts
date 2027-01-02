import { query, queryOne, exclusively } from '../db.js';
import { logEvent } from '../logs.js';
import { AD_WINDOW_DAYS } from './ads.js';
import { setDraftRunning } from './whatsapp.js';

/**
 * Revisor de campañas: cada hora mira cada anuncio a WhatsApp publicado y decide si sigue, se vigila, se espera, se pausa
 * o merece más presupuesto, con reglas fijas y explicables (las mismas que usaría un trafficker con las metas del negocio):
 *
 *   T = cuánto está dispuesto a pagar el negocio por un chat; S = por una venta.
 *   Tolerancia: 1.5× la meta antes de pausar. Para sugerir más presupuesto: 0.7× la meta con al menos 10 chats.
 *
 * Las cifras de gasto e impresiones son las de Meta (últimos 30 días, traídas cada hora); los chats son conversaciones que
 * llegaron tocando ESE anuncio (ad_referrals) y las ventas, tarjetas de esas conversaciones que llegaron a una columna
 * «ganado» del embudo.
 *
 * Lo que puede hacer solo: pausar, y solo si el negocio enciende «pausa automática» (apagada por omisión). Nunca reanuda
 * una campaña ni sube un presupuesto: eso gasta dinero y lo decide una persona.
 */

export const VERDICTS = ['esperar', 'seguir', 'vigilar', 'pausar', 'escalar', 'revisar'] as const;
export type Verdict = (typeof VERDICTS)[number];

/** Veces la meta que se tolera antes de pausar. */
export const TOLERANCE = 1.5;
/** Por debajo de esta fracción de la meta (y con suficientes chats) se sugiere más presupuesto. */
export const SCALE_AT = 0.7;
/** Chats mínimos para sugerir más presupuesto (con menos, un costo bajo puede ser suerte). */
export const SCALE_MIN_CHATS = 10;
/** Cuánto más presupuesto se sugiere. */
export const SCALE_STEP = 0.2;
/** Cifras más viejas que esto no sirven para decidir. */
export const STALE_HOURS = 3;
/** Un juicio igual al anterior se vuelve a anotar después de este tiempo (queda constancia de que se siguió revisando). */
const REPEAT_HOURS = 24;
const EVERY_MS = 3600_000;

export interface JudgeSettings {
  enabled: boolean;
  auto_pause: boolean;
  target_cost_per_chat: number | null;
  target_cost_per_sale: number | null;
  min_days: number;
  min_impressions: number;
}

export const DEFAULT_SETTINGS: JudgeSettings = {
  enabled: true, auto_pause: false, target_cost_per_chat: null, target_cost_per_sale: null, min_days: 3, min_impressions: 1000,
};

export interface AdMetrics {
  /** La conexión de anuncios de Meta está activa (sin error ni por reconectar). */
  connection_active: boolean;
  /** Horas desde la última vez que se trajeron las cifras (null: nunca). */
  sync_age_hours: number | null;
  /** La campaña ya aparece en las cifras traídas de Meta. */
  has_campaign: boolean;
  /** Meta rechazó la campaña o alguno de sus anuncios. */
  rejected: boolean;
  spend: number;
  impressions: number;
  clicks: number;
  currency: string;
  /** Días desde que se publicó. */
  days: number;
  chats: number;
  sales: number;
  /** Presupuesto diario del anuncio (para la sugerencia de escalar); null: Meta no lo da. */
  daily_budget: number | null;
}

export interface Judgment {
  verdict: Verdict;
  rule: string;
  reason: string;
  /** Solo con «escalar»: el presupuesto diario sugerido (lo aprueba una persona). */
  suggested_budget?: number;
}

const nf = new Intl.NumberFormat('es-MX', { maximumFractionDigits: 2 });
const intf = new Intl.NumberFormat('es-MX', { maximumFractionDigits: 0 });
const round2 = (n: number) => Math.round(n * 100) / 100;
const fmtMoney = (n: number, currency: string) => `$${nf.format(round2(n))}${currency ? ` ${currency}` : ''}`;
const plural = (n: number, one: string, many: string) => `${intf.format(n)} ${n === 1 ? one : many}`;
const clipReason = (s: string) => (s.length > 600 ? `${s.slice(0, 597)}…` : s);

/**
 * La decisión para un anuncio, con la regla que la tomó y su porqué con las cifras. Pura: mismas cifras y metas, misma
 * decisión. Las reglas van en orden y gana la primera que aplica.
 */
export function judge(m: AdMetrics, s: JudgeSettings): Judgment {
  const out = (verdict: Verdict, rule: string, reason: string, extra: Partial<Judgment> = {}): Judgment => ({ verdict, rule, reason: clipReason(reason), ...extra });
  const money = (n: number) => fmtMoney(n, m.currency);
  const spend = Math.max(0, Number(m.spend) || 0);
  const chats = Math.max(0, Math.trunc(Number(m.chats) || 0));
  const sales = Math.max(0, Math.trunc(Number(m.sales) || 0));
  const impressions = Math.max(0, Math.trunc(Number(m.impressions) || 0));
  const T = s.target_cost_per_chat && s.target_cost_per_chat > 0 ? s.target_cost_per_chat : null;
  const S = s.target_cost_per_sale && s.target_cost_per_sale > 0 ? s.target_cost_per_sale : null;

  // 1. Sin cifras frescas no se decide nada (pausar con datos viejos podría cortar una campaña que ya mejoró).
  if (!m.connection_active) return out('esperar', 'datos_viejos', 'La conexión de anuncios de Meta tiene un problema; hasta reconectarla no hay cifras confiables y no se decide nada.');
  if (m.sync_age_hours === null || m.sync_age_hours > STALE_HOURS) {
    const when = m.sync_age_hours === null ? 'todavía no se han traído' : `se trajeron hace ${plural(Math.floor(m.sync_age_hours), 'hora', 'horas')}`;
    return out('esperar', 'datos_viejos', `Las cifras de Meta ${when} (se necesitan de las últimas ${STALE_HOURS} horas); no se decide nada con datos viejos.`);
  }
  if (!m.has_campaign) return out('esperar', 'datos_viejos', 'La campaña todavía no aparece en las cifras de Meta; se revisa en la próxima actualización.');

  // 2. Sin meta de costo por chat no hay contra qué comparar.
  if (!T) return out('esperar', 'sin_meta', `Falta la meta de costo por chat: escribe cuánto estás dispuesto a pagar por cada chat y el revisor empieza a decidir. Lleva ${money(spend)} gastados y ${plural(chats, 'chat', 'chats')}.`);

  // 3. Meta la rechazó: lo arregla una persona en Meta.
  if (m.rejected) return out('revisar', 'rechazado', `Meta rechazó la campaña o alguno de sus anuncios. Revísala en Meta Business: mientras siga rechazada no se muestra bien. Lleva ${money(spend)} gastados y ${plural(chats, 'chat', 'chats')}.`);

  // 4. Gastó tres veces lo que vale un chat y no trajo ninguno: no es mala suerte.
  if (chats === 0 && spend >= 3 * T) {
    return out('pausar', 'sin_chats', `Lleva ${money(spend)} gastados y ningún chat. Con tu meta de ${money(T)} por chat, ya debería haber traído alrededor de ${intf.format(Math.floor(spend / T))}. Conviene pausarla y cambiar la foto, el texto o el público.`);
  }

  // 5. Meta está aprendiendo los primeros días: los costos de arranque engañan.
  if (m.days < s.min_days && spend < 3 * T) {
    return out('esperar', 'aprendizaje', `Lleva ${plural(Math.floor(m.days), 'día', 'días')} publicada (se esperan ${plural(s.min_days, 'día', 'días')} mientras Meta aprende a quién mostrarla). Por ahora: ${money(spend)} gastados y ${plural(chats, 'chat', 'chats')}.`);
  }

  // 6. Muy poco gasto o muy pocas impresiones para sacar conclusiones.
  if (spend < 2 * T || impressions < s.min_impressions) {
    const why = spend < 2 * T ? `lleva ${money(spend)} gastados y para juzgar se necesitan al menos ${money(2 * T)} (dos chats a tu meta)` : `lleva ${intf.format(impressions)} impresiones y se necesitan al menos ${intf.format(s.min_impressions)}`;
    return out('esperar', 'pocos_datos', `Todavía hay pocos datos: ${why}. Van ${plural(chats, 'chat', 'chats')}.`);
  }

  const cpc = chats > 0 ? spend / chats : Infinity;
  const cpcText = chats > 0 ? `${money(cpc)} por chat (${plural(chats, 'chat', 'chats')} con ${money(spend)})` : `ningún chat con ${money(spend)}`;

  // 7. Cada chat cuesta mucho más que la meta (con 0 chats decide la regla 4, al llegar a 3 veces la meta).
  if (chats > 0 && cpc > TOLERANCE * T) {
    return out('pausar', 'chat_caro', `Cada chat cuesta ${money(cpc)} (${plural(chats, 'chat', 'chats')} con ${money(spend)}); tu meta es ${money(T)} y se tolera hasta ${money(TOLERANCE * T)}. Conviene pausarla y probar otra versión del anuncio.`);
  }

  // 8. Ventas: trae chats pero no venden, o cada venta cuesta demasiado.
  if (S) {
    if (sales === 0 && spend >= 3 * S) {
      return out('pausar', 'sin_ventas', `Lleva ${money(spend)} gastados y ${plural(chats, 'chat', 'chats')}, pero ninguna venta. Con tu meta de ${money(S)} por venta ya debería haber cerrado alguna. Revisa qué preguntan esos chats antes de seguir pagando por ellos.`);
    }
    if (sales > 0 && spend / sales > TOLERANCE * S) {
      return out('pausar', 'venta_cara', `Cada venta cuesta ${money(spend / sales)} (${plural(sales, 'venta', 'ventas')} con ${money(spend)}); tu meta es ${money(S)} y se tolera hasta ${money(TOLERANCE * S)}. Conviene pausarla.`);
    }
  }

  // 9. Más caro que la meta, dentro de la tolerancia (o gastando sin chats todavía): se vigila.
  if (cpc > T) {
    const tail = chats === 0 ? ` Si llega a ${money(3 * T)} sin chats, se pausa.` : ` Si pasa de ${money(TOLERANCE * T)} por chat, se pausa.`;
    return out('vigilar', 'vigilar', `Va ${cpcText}; tu meta es ${money(T)} por chat.${tail}`);
  }
  if (S && sales > 0 && spend / sales > S) {
    return out('vigilar', 'vigilar', `Los chats están en meta (${money(cpc)} por chat), pero cada venta cuesta ${money(spend / sales)} y tu meta es ${money(S)}. Si pasa de ${money(TOLERANCE * S)} por venta, se pausa.`);
  }

  // 10. Muy por debajo de la meta y con suficientes chats: sugerir más presupuesto (lo aprueba una persona).
  const salesOk = !S || (sales > 0 && spend / sales <= S);
  if (cpc <= SCALE_AT * T && chats >= SCALE_MIN_CHATS && salesOk) {
    const budget = Number(m.daily_budget) || 0;
    const suggested = budget > 0 ? round2(budget * (1 + SCALE_STEP)) : undefined;
    const change = suggested ? ` Sugerencia: subir el presupuesto diario ${Math.round(SCALE_STEP * 100)} % (de ${money(budget)} a ${money(suggested)}).` : ` Sugerencia: subir el presupuesto ${Math.round(SCALE_STEP * 100)} %.`;
    return out('escalar', 'escalar', `Funciona muy bien: ${money(cpc)} por chat (${plural(chats, 'chat', 'chats')} con ${money(spend)}), por debajo de tu meta de ${money(T)}.${change} El revisor nunca sube el presupuesto solo: lo decides tú.`,
      suggested ? { suggested_budget: suggested } : {});
  }

  // 11. Dentro de la meta.
  const salesText = S ? (sales > 0 ? ` y ${money(spend / sales)} por venta (${plural(sales, 'venta', 'ventas')})` : ', todavía sin ventas') : '';
  return out('seguir', 'seguir', `Va bien: ${money(cpc)} por chat${salesText}; tu meta es ${money(T)} por chat. Sigue corriendo.`);
}

/* ------------------------------ Metas del negocio ------------------------------ */

export async function judgeSettings(accountId: string): Promise<JudgeSettings & { updated_at: string | null }> {
  const r = await queryOne<any>(
    `SELECT enabled, auto_pause, target_cost_per_chat, target_cost_per_sale, min_days, min_impressions, updated_at FROM ad_judge_settings WHERE account_id = $1`, [accountId]);
  if (!r) return { ...DEFAULT_SETTINGS, updated_at: null };
  return {
    enabled: r.enabled, auto_pause: r.auto_pause,
    target_cost_per_chat: r.target_cost_per_chat == null ? null : Number(r.target_cost_per_chat),
    target_cost_per_sale: r.target_cost_per_sale == null ? null : Number(r.target_cost_per_sale),
    min_days: r.min_days, min_impressions: r.min_impressions, updated_at: r.updated_at,
  };
}

export async function saveJudgeSettings(accountId: string, userId: string | null, patch: Partial<JudgeSettings>) {
  const current = await judgeSettings(accountId);
  const next: JudgeSettings = {
    enabled: patch.enabled ?? current.enabled,
    auto_pause: patch.auto_pause ?? current.auto_pause,
    target_cost_per_chat: patch.target_cost_per_chat !== undefined ? patch.target_cost_per_chat : current.target_cost_per_chat,
    target_cost_per_sale: patch.target_cost_per_sale !== undefined ? patch.target_cost_per_sale : current.target_cost_per_sale,
    min_days: patch.min_days ?? current.min_days,
    min_impressions: patch.min_impressions ?? current.min_impressions,
  };
  await query(
    `INSERT INTO ad_judge_settings (account_id, enabled, auto_pause, target_cost_per_chat, target_cost_per_sale, min_days, min_impressions, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (account_id) DO UPDATE SET enabled = $2, auto_pause = $3, target_cost_per_chat = $4, target_cost_per_sale = $5, min_days = $6,
       min_impressions = $7, updated_by = $8, updated_at = now()`,
    [accountId, next.enabled, next.auto_pause, next.target_cost_per_chat, next.target_cost_per_sale, next.min_days, next.min_impressions, userId]);
  if (next.auto_pause !== current.auto_pause || next.enabled !== current.enabled) {
    await logEvent({ level: 'info', source: 'admin', message: `Revisor de campañas: ${next.enabled ? 'encendido' : 'apagado'}, pausa automática ${next.auto_pause ? 'encendida' : 'apagada'}`, accountId });
  }
  return judgeSettings(accountId);
}

/* ------------------------------ Resultados por anuncio ------------------------------ */

export interface AdResult {
  draft_id: string;
  name: string;
  status: string;
  /** Ya pasó su fecha final: no hay nada que decidir. */
  ended: boolean;
  currency: string;
  /** null: Meta no da un presupuesto diario para la campaña. */
  daily_budget: number | null;
  launched_at: string | null;
  metrics: AdMetrics;
  /** Suma del valor de las ventas (solo las de embudos en la moneda del anuncio). */
  sales_value: number;
  /** Ventas en un embudo con otra moneda (se cuentan, pero su valor no se suma). */
  sales_other_currency: number;
}

/** El chat llegó por alguno de los anuncios de la campaña (los de Meta Ads MCP pueden tener varios). */
const FROM_DRAFT = `r.account_id = d.account_id AND ((d.platform_ad_id <> '' AND r.platform_ad_id = d.platform_ad_id) OR r.platform_ad_id = ANY(d.platform_ad_ids))`;

const REJECTED = /rejected|disapproved/i;

/**
 * Cifras de cada anuncio que abre un chat, publicado o pausado: gasto e impresiones de Meta, chats que trajo y ventas de esos
 * chats (los 100 más recientes, o los de `only`). Chats y ventas cuentan desde que se publicó y dentro de la misma ventana de días que el gasto de Meta.
 */
export async function adResults(accountId: string, only: string[] | null = null): Promise<AdResult[]> {
  const rows = await query<any>(
    `SELECT d.id, d.name, d.status, d.daily_budget, d.currency, d.launched_at, d.platform_ad_id,
            -- Terminó en su fecha final (un día de margen por la hora de la cuenta publicitaria).
            coalesce(d.ends_on < current_date - 1, false) AS ended,
            k.status AS conn_status, k.alerts,
            EXTRACT(EPOCH FROM (now() - k.synced_at)) / 3600 AS sync_age_hours,
            EXTRACT(EPOCH FROM (now() - d.launched_at)) / 86400 AS days,
            c.platform_id AS campaign_id, c.name AS campaign_name, c.status AS campaign_status, c.review_status, c.currency AS campaign_currency, c.metrics
       FROM ad_whatsapp_drafts d
       JOIN ad_connections k ON k.id = d.connection_id AND k.account_id = d.account_id
       LEFT JOIN ad_campaigns c ON c.connection_id = d.connection_id AND c.account_id = d.account_id AND c.platform_id = d.platform_campaign_id AND d.platform_campaign_id <> ''
      -- Los que llevan a una página web no traen chats: medirlos por costo por chat los mandaría a pausar.
      WHERE d.account_id = $1 AND d.status IN ('launched', 'paused') AND d.destination <> 'web' AND ($2::text[] IS NULL OR d.id::text = ANY($2))
      ORDER BY d.launched_at DESC NULLS LAST, d.id
      LIMIT 100`, [accountId, only]);
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  // Chats: conversaciones distintas que llegaron por el anuncio después de publicarlo (y dentro de la ventana de cifras).
  const chats = await query<{ draft_id: string; chats: number }>(
    `SELECT d.id AS draft_id, count(DISTINCT r.conversation_id)::int AS chats
       FROM ad_whatsapp_drafts d
       JOIN ad_referrals r ON ${FROM_DRAFT}
      WHERE d.account_id = $1 AND d.id = ANY($2::uuid[]) AND d.launched_at IS NOT NULL
        AND r.last_at >= greatest(d.launched_at, now() - make_interval(days => $3))
      GROUP BY d.id`, [accountId, ids, AD_WINDOW_DAYS]);
  // Ventas: tarjetas de esas conversaciones que entraron a una columna «ganado» después de que el anuncio trajo el chat.
  // Cada tarjeta cuenta una vez, aunque el cliente haya tocado dos anuncios de la misma campaña.
  const sales = await query<{ draft_id: string; sales: number; value: string; other: number }>(
    `SELECT w.draft_id, count(*)::int AS sales, coalesce(sum(w.value) FILTER (WHERE w.same), 0) AS value, count(*) FILTER (WHERE NOT w.same)::int AS other
       FROM (
         SELECT DISTINCT d.id AS draft_id, pc.id, pc.value, upper(p.currency) = upper(d.currency) AS same
           FROM ad_whatsapp_drafts d
           JOIN ad_referrals r ON ${FROM_DRAFT}
           JOIN pipeline_cards pc ON pc.conversation_id = r.conversation_id AND pc.account_id = d.account_id AND pc.stage_entered_at >= r.first_at
           JOIN pipelines p ON p.id = pc.pipeline_id AND p.account_id = d.account_id
          WHERE d.account_id = $1 AND d.id = ANY($2::uuid[]) AND d.launched_at IS NOT NULL
            AND r.last_at >= greatest(d.launched_at, now() - make_interval(days => $3))
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p.stages) = 'array' THEN p.stages ELSE '[]'::jsonb END) s
                         WHERE s->>'id' = pc.stage_id AND s->>'kind' = 'won')
       ) w GROUP BY w.draft_id`, [accountId, ids, AD_WINDOW_DAYS]);
  const chatsBy = new Map(chats.map((c) => [c.draft_id, c.chats]));
  const salesBy = new Map(sales.map((s) => [s.draft_id, s]));
  return rows.map((r) => {
    const m = r.metrics ?? {};
    const alerts: any[] = Array.isArray(r.alerts) ? r.alerts : [];
    const rejected = REJECTED.test(String(r.campaign_status ?? '')) || REJECTED.test(String(r.review_status ?? ''))
      || alerts.some((a) => a?.kind === 'ad_rejected' && a?.name && (a.name === r.campaign_name || a.name === r.name));
    const s = salesBy.get(r.id);
    const currency = String(r.currency || r.campaign_currency || '');
    return {
      draft_id: r.id, name: r.name, status: r.status, ended: r.ended, currency, daily_budget: Number(r.daily_budget) || null, launched_at: r.launched_at,
      metrics: {
        connection_active: r.conn_status === 'active',
        sync_age_hours: r.sync_age_hours == null ? null : Number(r.sync_age_hours),
        has_campaign: !!r.campaign_id,
        rejected,
        spend: Number(m.spend) || 0,
        impressions: Number(m.impressions) || 0,
        clicks: Number(m.clicks) || 0,
        currency,
        days: r.days == null ? 0 : Math.max(0, Number(r.days)),
        chats: chatsBy.get(r.id) ?? 0,
        sales: s?.sales ?? 0,
        daily_budget: Number(r.daily_budget) || null,
      },
      sales_value: s ? Number(s.value) || 0 : 0,
      sales_other_currency: s?.other ?? 0,
    };
  });
}

/** Lo que ve el negocio de cada anuncio: cifras, costos y la decisión que tomaría el revisor ahora. */
const publicResult = (r: AdResult, settings: JudgeSettings) => {
  const j = judge(r.metrics, settings);
  const m = r.metrics;
  return {
    draft_id: r.draft_id, name: r.name, status: r.status, currency: r.currency, daily_budget: r.daily_budget, launched_at: r.launched_at,
    days: Math.floor(m.days), spend: round2(m.spend), impressions: m.impressions, clicks: m.clicks, chats: m.chats,
    cost_per_chat: m.chats > 0 ? round2(m.spend / m.chats) : null,
    sales: m.sales, sales_value: round2(r.sales_value), sales_other_currency: r.sales_other_currency,
    cost_per_sale: m.sales > 0 ? round2(m.spend / m.sales) : null,
    verdict: j.verdict, rule: j.rule, reason: j.reason, suggested_budget: j.suggested_budget ?? null,
  };
};

/** La pantalla del revisor: metas, cada anuncio con su decisión actual y lo que ha decidido (las últimas 50). */
export async function judgeOverview(accountId: string) {
  const settings = await judgeSettings(accountId);
  const results = await adResults(accountId);
  const history = await query<any>(
    `SELECT j.id, j.draft_id, d.name, j.verdict, j.rule, j.reason, j.action, j.action_error, j.metrics, j.decided_at
       FROM ad_judgments j JOIN ad_whatsapp_drafts d ON d.id = j.draft_id AND d.account_id = j.account_id
      WHERE j.account_id = $1 ORDER BY j.decided_at DESC, j.id DESC LIMIT 50`, [accountId]);
  return {
    settings,
    rules: { tolerance: TOLERANCE, scale_at: SCALE_AT, scale_min_chats: SCALE_MIN_CHATS, scale_step: SCALE_STEP, stale_hours: STALE_HOURS },
    results: results.filter((r) => !r.ended).map((r) => publicResult(r, settings)),
    judgments: history.map((j) => ({ ...j, id: String(j.id) })),
  };
}

/* ------------------------------ Revisar ------------------------------ */

export interface JudgeRun { ran: boolean; judged: number; recorded: number; paused: number; pause_failed: number; suggested: number }

/**
 * Revisa los anuncios publicados (no los pausados) del negocio. Anota una decisión cuando cambia (veredicto o regla) o
 * cuando la última tiene más de 24 horas. Con «pausar» y la pausa automática encendida, pausa la campaña en Meta; con
 * «escalar», deja la sugerencia. Una sola revisión por negocio a la vez.
 */
export async function runJudge(accountId: string): Promise<JudgeRun> {
  const empty: JudgeRun = { ran: false, judged: 0, recorded: 0, paused: 0, pause_failed: 0, suggested: 0 };
  const settings = await judgeSettings(accountId);
  if (!settings.enabled) return empty;
  const res = await exclusively(`ad-judge:${accountId}`, async () => {
    const out: JudgeRun = { ...empty, ran: true };
    const snapshot = {
      target_cost_per_chat: settings.target_cost_per_chat, target_cost_per_sale: settings.target_cost_per_sale,
      min_days: settings.min_days, min_impressions: settings.min_impressions, auto_pause: settings.auto_pause,
    };
    for (const r of await adResults(accountId)) {
      if (r.status !== 'launched' || r.ended) continue;
      out.judged++;
      const j = judge(r.metrics, settings);
      const last = await queryOne<{ verdict: string; rule: string; old: boolean }>(
        `SELECT verdict, rule, decided_at < now() - make_interval(hours => $3) AS old FROM ad_judgments
          WHERE draft_id = $1 AND account_id = $2 ORDER BY decided_at DESC, id DESC LIMIT 1`, [r.draft_id, accountId, REPEAT_HOURS]);
      const changed = !last || last.verdict !== j.verdict || last.rule !== j.rule || last.old;
      let action: 'none' | 'paused' | 'pause_failed' | 'suggested' = j.verdict === 'escalar' ? 'suggested' : 'none';
      let actionError = '';
      if (j.verdict === 'pausar' && settings.auto_pause) {
        try {
          // Solo pausa (deja de gastar). El revisor nunca reanuda ni sube presupuestos.
          await setDraftRunning(accountId, r.draft_id, false);
          action = 'paused';
          out.paused++;
          await logEvent({ level: 'warn', source: 'admin', message: `Revisor de campañas: pausó «${r.name}» (${j.rule})`, accountId, details: { draft: r.draft_id, reason: j.reason } });
        } catch (e: any) {
          action = 'pause_failed';
          actionError = [...String(e?.message ?? e)].slice(0, 500).join('');
          out.pause_failed++;
          await logEvent({ level: 'warn', source: 'admin', message: `Revisor de campañas: no pudo pausar «${r.name}»: ${actionError}`, accountId, details: { draft: r.draft_id } });
        }
      }
      // Una pausa hecha siempre queda anotada; un intento fallido igual al anterior no llena el historial cada hora.
      if (!changed && action !== 'paused') continue;
      const m = r.metrics;
      const metrics = {
        spend: round2(m.spend), impressions: m.impressions, clicks: m.clicks, chats: m.chats, sales: m.sales, sales_value: round2(r.sales_value),
        cost_per_chat: m.chats > 0 ? round2(m.spend / m.chats) : null, cost_per_sale: m.sales > 0 ? round2(m.spend / m.sales) : null,
        days: Math.floor(m.days), currency: m.currency, daily_budget: r.daily_budget,
        sync_age_hours: m.sync_age_hours == null ? null : round2(m.sync_age_hours),
        ...(j.suggested_budget ? { suggested_budget: j.suggested_budget } : {}),
      };
      await query(
        `INSERT INTO ad_judgments (account_id, draft_id, verdict, rule, reason, metrics, settings, action, action_error) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [accountId, r.draft_id, j.verdict, j.rule, j.reason, JSON.stringify(metrics), JSON.stringify(snapshot), action, actionError]);
      out.recorded++;
      if (action === 'suggested') out.suggested++;
    }
    return out;
  });
  return res.ran ? res.value : empty;
}

/** Cada hora: revisa los negocios activos con anuncios a WhatsApp publicados. */
export async function runDueJudges(): Promise<number> {
  const rows = await query<{ account_id: string }>(
    `SELECT DISTINCT d.account_id FROM ad_whatsapp_drafts d JOIN accounts a ON a.id = d.account_id
      LEFT JOIN ad_judge_settings s ON s.account_id = d.account_id
      WHERE a.active AND d.status = 'launched' AND coalesce(s.enabled, true)`);
  let n = 0;
  for (const r of rows) {
    try {
      if ((await runJudge(r.account_id)).ran) n++;
    } catch (e: any) {
      await logEvent({ level: 'warn', source: 'channel', message: `Revisor de campañas: ${e?.message ?? e}`, accountId: r.account_id }).catch(() => undefined);
    }
  }
  return n;
}

/** Arranca el revisor (unos minutos después de la sincronización de anuncios, y luego cada hora). */
export function startAdJudge(intervalMs = EVERY_MS) {
  const run = () => void runDueJudges().catch((e) => logEvent({ level: 'warn', source: 'channel', message: `Revisor de campañas: ${e?.message ?? e}` }));
  const first = setTimeout(run, 10 * 60_000);
  first.unref();
  const every = setInterval(run, intervalMs);
  every.unref();
  return () => { clearTimeout(first); clearInterval(every); };
}
