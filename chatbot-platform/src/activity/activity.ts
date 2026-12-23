/**
 * Actividad del negocio (A4): en una sola línea de tiempo lo que pasó y lo que está en curso en anuncios, publicaciones,
 * trabajos de contenido, campañas de mensajes o correo, ventas ganadas, cambios del inventario, lo que hizo la IA (Copiloto
 * o un asistente externo) y lo que se pasan los agentes del Equipo, con quién lo hizo: una persona del equipo, la IA, la red o el sistema.
 *
 * Solo lee tablas que ya existen; no guarda nada propio salvo la historia de anuncios (ad_events). Los textos los arma el
 * panel con los datos de cada evento (así se traducen), y aquí no viajan ids de Zernio ni de las redes.
 */
import { query } from '../db.js';
import { adNetworkOf, AD_NETWORKS } from '../ads/ads.js';
import { networkOf } from '../channels/zernio.js';
import { WON_STAGE_SQL } from '../panorama/issues.js';
import { CATALOG, isRole } from '../team/catalog.js';

export const ACTIVITY_TYPES = ['anuncios', 'publicaciones', 'contenido', 'campanas', 'ventas', 'inventario', 'equipo', 'ia'] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];
export type ActorKind = 'persona' | 'ia' | 'red' | 'sistema';

export interface ActivityItem {
  /** Para ordenar y paginar: el tipo de fuente y el id de la fila (los de este negocio; nunca ids de Zernio). */
  key: string;
  at: string;
  type: ActivityType;
  kind: string;
  actor: { kind: ActorKind; name: string };
  user_id: string | null;
  name: string;
  networks: string[];
  data: Record<string, unknown>;
  link: string;
}

export interface ActivityFilter { type?: ActivityType; network?: string; user?: string; before?: Date; afterKey?: string; limit?: number }
type LoadFilter = ActivityFilter & { limit: number };

/** Mayor que cualquier id (texto) de una fila: «todas las de ese milisegundo». */
const ALL_IDS = '~';
/**
 * Hasta qué id (como texto) entran las filas del mismo milisegundo que el cursor, para una fuente con este prefijo de
 * llave. Las llaves se ordenan como texto (prefijo y luego id), igual que lo hace el panel al juntar las fuentes.
 */
function idBound(prefix: string, f: ActivityFilter): string {
  if (!f.afterKey) return ALL_IDS;
  const [kp, kid] = [f.afterKey.slice(0, 1), f.afterKey.slice(2)];
  return prefix < kp ? ALL_IDS : prefix > kp ? '' : kid;
}


/** Lo que se lee hacia atrás como máximo. */
const WINDOW_DAYS = 90;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
/** Una publicación programada cuenta como «en curso» si sale en los próximos días. */
const UPCOMING_DAYS = 7;
/** Una sincronización de anuncios que empezó hace más que esto ya no cuenta como «en curso». */
const SYNC_STALE_MINUTES = 10;
const NOW_LIMIT = 20;

type Row = Record<string, any>;
const iso = (v: unknown) => (v instanceof Date ? v : new Date(String(v))).toISOString();
const SYSTEM = { kind: 'sistema', name: '' } as const;
const byPerson = (id: unknown, name: unknown): ActivityItem['actor'] => (id ? { kind: 'persona', name: String(name ?? '') } : SYSTEM);
/** El agente del Equipo que hizo o recibió la tarea, con su nombre. */
const agentName = (role: string) => (isRole(role) ? CATALOG[role].title : '');
const aiActor = (origin: unknown): ActivityItem['actor'] => ({ kind: 'ia', name: origin === 'mcp' ? 'external' : 'copilot' });

/** Etiqueta de una red para el filtro: las de anuncios (Meta, Google…) y las de publicaciones (Instagram, TikTok…). */
const networkLabel = (id: string) => adNetworkOf(id)?.label ?? networkOf(id)?.label ?? id;

/** Trabajos que viven en Publicidad (el resto, en Contenido). */
const ADVERTISING_KINDS = new Set(['anuncios', 'video_anuncio', 'anuncios_graficos', 'conceptos']);

function firstLine(text: unknown) {
  const line = String(text ?? '').split('\n').find((l) => l.trim()) ?? '';
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}
function campaignStats(stats: unknown) {
  const s = (stats ?? {}) as Record<string, unknown>;
  const n = (k: string) => (Number.isFinite(Number(s[k])) ? Number(s[k]) : 0);
  return { sent: n('sent'), failed: n('failed'), pending: n('pending') };
}

/* ------------------------------ Filas → eventos ------------------------------ */

const jobItem = (j: Row): ActivityItem => ({
  key: `j:${j.id}`, at: iso(j.at), type: 'contenido', kind: j.status, actor: byPerson(j.created_by, j.user_name), user_id: j.created_by, name: j.title ?? '',
  networks: [], data: { job: j.job, progress: Math.round(Number(j.progress) * 100) }, link: ADVERTISING_KINDS.has(j.job) ? '#/publicidad' : '#/contenido',
});
const publicationItem = (p: Row): ActivityItem => ({
  key: `p:${p.id}`, at: iso(p.at), type: 'publicaciones', kind: p.status, actor: byPerson(p.created_by, p.user_name), user_id: p.created_by, name: firstLine(p.text),
  networks: p.networks ?? [], data: { scheduled_for: p.scheduled_for ? iso(p.scheduled_for) : null, failed: Number(p.failed ?? 0) }, link: `#/publicaciones/${p.id}`,
});
const campaignItem = (c: Row): ActivityItem => ({
  key: `c:${c.id}`, at: iso(c.at), type: 'campanas', kind: c.status, actor: SYSTEM, user_id: null, name: c.name, networks: [],
  data: { channel: c.channel === 'email' ? 'email' : 'mensajes', scheduled_at: c.scheduled_at ? iso(c.scheduled_at) : null, ...campaignStats(c.stats) },
  link: `#/automation/campaigns/${c.id}`,
});
const aiItem = (a: Row): ActivityItem => ({
  key: `i:${a.id}`, at: iso(a.at), type: 'ia', kind: a.status, actor: aiActor(a.origin), user_id: a.user_id, name: a.title, networks: [], data: { for: a.user_name ?? '' }, link: '',
});

const taskItem = (t: Row): ActivityItem => ({
  key: `t:${t.id}`, at: iso(t.at), type: 'equipo', kind: t.status, actor: { kind: 'ia', name: 'team' }, user_id: null, name: t.title, networks: [],
  data: { agent: agentName(t.to_agent), from: agentName(t.from_agent) }, link: '#/equipo',
});

/* ------------------------------ Fuentes (historia) ------------------------------ */

async function adEvents(accountId: string, f: LoadFilter, before: Date): Promise<ActivityItem[]> {
  const r = await query<Row>(
    `SELECT e.id, e.created_at, e.kind, e.network, e.name, e.before, e.after, e.currency, e.user_id, u.name AS user_name
       FROM ad_events e LEFT JOIN users u ON u.id = e.user_id
      WHERE e.account_id = $1 AND e.created_at < $2::timestamptz + interval '1 millisecond' AND (date_trunc('milliseconds', e.created_at) < $2::timestamptz OR lpad(e.id::text, 15, '0') < $7) AND e.created_at > now() - make_interval(days => $3)
        AND ($4::text IS NULL OR e.network = $4) AND ($5::uuid IS NULL OR e.user_id = $5)
      ORDER BY date_trunc('milliseconds', e.created_at) DESC, e.id DESC LIMIT $6`,
    [accountId, before, WINDOW_DAYS, f.network ?? null, f.user ?? null, f.limit, idBound('a', f)]);
  return r.map((e) => ({
    key: `a:${String(e.id).padStart(15, '0')}`, at: iso(e.created_at), type: 'anuncios', kind: e.kind,
    // Conectar y desconectar los hace una persona; los cambios de campañas los trae la sincronización desde la red.
    actor: e.user_id ? byPerson(e.user_id, e.user_name) : e.kind === 'connected' || e.kind === 'disconnected' ? SYSTEM : { kind: 'red', name: networkLabel(e.network) },
    user_id: e.user_id, name: e.name, networks: [e.network], data: { before: e.before, after: e.after, currency: e.currency }, link: '#/anuncios',
  }));
}

/** El gasto de cada día en anuncios, por moneda y sin convertir (lo hace la red, no una persona). */
async function adSpendDays(accountId: string, f: LoadFilter, before: Date): Promise<ActivityItem[]> {
  if (f.user) return [];
  const r = await query<Row>(
    `SELECT to_char(d.day, 'YYYY-MM-DD') AS day, d.currency, sum(d.spend)::float AS spend, array_agg(DISTINCT c.network) AS networks
       FROM ad_daily d JOIN ad_connections c ON c.id = d.connection_id
      WHERE d.account_id = $1 AND d.spend > 0 AND d.day > (now() AT TIME ZONE 'UTC')::date - $2::int AND ($3::text IS NULL OR c.network = $3)
      GROUP BY d.day, d.currency ORDER BY d.day DESC`,
    [accountId, WINDOW_DAYS, f.network ?? null]);
  const days = new Map<string, ActivityItem>();
  for (const row of r) {
    // Un día cuenta al cerrar (UTC), o ahora si es hoy.
    const at = new Date(Math.min(Date.parse(`${row.day}T23:59:59Z`), Date.now()));
    if (at > before) continue;
    const prev = days.get(row.day);
    const spend = [...((prev?.data.spend as { currency: string; amount: number }[]) ?? []), { currency: row.currency, amount: Math.round(row.spend * 100) / 100 }];
    days.set(row.day, {
      key: `s:${row.day}`, at: at.toISOString(), type: 'anuncios', kind: 'spend', actor: { kind: 'red', name: '' }, user_id: null, name: '',
      networks: [...new Set([...(prev?.networks ?? []), ...(row.networks ?? [])])], data: { day: row.day, spend }, link: '#/anuncios',
    });
    if (days.size > f.limit) break;
  }
  return [...days.values()];
}

async function publications(accountId: string, f: LoadFilter, before: Date): Promise<ActivityItem[]> {
  const r = await query<Row>(
    `SELECT p.id, p.status, p.text, p.scheduled_for, p.created_by, u.name AS user_name, COALESCE(p.published_at, p.updated_at) AS at,
            COALESCE((SELECT array_agg(DISTINCT t.platform) FROM social_publication_targets t WHERE t.publication_id = p.id), '{}') AS networks,
            (SELECT count(*)::int FROM social_publication_targets t WHERE t.publication_id = p.id AND t.status = 'fallida') AS failed
       FROM social_publications p LEFT JOIN users u ON u.id = p.created_by
      WHERE p.account_id = $1 AND COALESCE(p.published_at, p.updated_at) < $2::timestamptz + interval '1 millisecond' AND (date_trunc('milliseconds', COALESCE(p.published_at, p.updated_at)) < $2::timestamptz OR p.id::text < $7) AND COALESCE(p.published_at, p.updated_at) > now() - make_interval(days => $3)
        AND ($4::text IS NULL OR EXISTS (SELECT 1 FROM social_publication_targets t WHERE t.publication_id = p.id AND t.platform = $4))
        AND ($5::uuid IS NULL OR p.created_by = $5)
      ORDER BY date_trunc('milliseconds', COALESCE(p.published_at, p.updated_at)) DESC, p.id DESC LIMIT $6`,
    [accountId, before, WINDOW_DAYS, f.network ?? null, f.user ?? null, f.limit, idBound('p', f)]);
  return r.map(publicationItem);
}

async function contentJobs(accountId: string, f: LoadFilter, before: Date): Promise<ActivityItem[]> {
  if (f.network) return [];
  const r = await query<Row>(
    `SELECT j.id, j.kind AS job, j.status, j.progress, j.created_by, u.name AS user_name, p.title, COALESCE(j.finished_at, j.started_at, j.created_at) AS at
       FROM creative_jobs j LEFT JOIN users u ON u.id = j.created_by LEFT JOIN creative_products p ON p.id = j.product_id
      WHERE j.account_id = $1 AND COALESCE(j.finished_at, j.started_at, j.created_at) < $2::timestamptz + interval '1 millisecond' AND (date_trunc('milliseconds', COALESCE(j.finished_at, j.started_at, j.created_at)) < $2::timestamptz OR j.id::text < $6)
        AND COALESCE(j.finished_at, j.started_at, j.created_at) > now() - make_interval(days => $3) AND ($4::uuid IS NULL OR j.created_by = $4)
      ORDER BY date_trunc('milliseconds', COALESCE(j.finished_at, j.started_at, j.created_at)) DESC, j.id DESC LIMIT $5`,
    [accountId, before, WINDOW_DAYS, f.user ?? null, f.limit, idBound('j', f)]);
  return r.map(jobItem);
}

async function messageCampaigns(accountId: string, f: LoadFilter, before: Date): Promise<ActivityItem[]> {
  if (f.network || f.user) return [];
  const r = await query<Row>(
    `SELECT c.id, c.name, c.status, c.scheduled_at, c.updated_at AS at, c.stats, ch.type AS channel
       FROM campaigns c JOIN channels ch ON ch.id = c.channel_id
      WHERE c.account_id = $1 AND c.status <> 'draft' AND c.updated_at < $2::timestamptz + interval '1 millisecond' AND (date_trunc('milliseconds', c.updated_at) < $2::timestamptz OR c.id::text < $5) AND c.updated_at > now() - make_interval(days => $3)
      ORDER BY date_trunc('milliseconds', c.updated_at) DESC, c.id DESC LIMIT $4`,
    [accountId, before, WINDOW_DAYS, f.limit, idBound('c', f)]);
  return r.map(campaignItem);
}

async function aiActions(accountId: string, f: LoadFilter, before: Date): Promise<ActivityItem[]> {
  if (f.network) return [];
  const r = await query<Row>(
    `SELECT a.id, a.status, a.title, a.user_id, u.name AS user_name, t.origin, COALESCE(a.executed_at, a.updated_at) AS at
       FROM copilot_actions a JOIN copilot_turns t ON t.id = a.turn_id LEFT JOIN users u ON u.id = a.user_id
      WHERE a.account_id = $1 AND a.risk <> 'read' AND a.status IN ('done', 'failed', 'undone', 'declined', 'unknown')
        AND COALESCE(a.executed_at, a.updated_at) < $2::timestamptz + interval '1 millisecond' AND (date_trunc('milliseconds', COALESCE(a.executed_at, a.updated_at)) < $2::timestamptz OR a.id::text < $6) AND COALESCE(a.executed_at, a.updated_at) > now() - make_interval(days => $3)
        AND ($4::uuid IS NULL OR a.user_id = $4)
      ORDER BY date_trunc('milliseconds', COALESCE(a.executed_at, a.updated_at)) DESC, a.id DESC LIMIT $5`,
    [accountId, before, WINDOW_DAYS, f.user ?? null, f.limit, idBound('i', f)]);
  return r.map(aiItem);
}

/** Ventas ganadas: tarjetas de Oportunidades en una columna «ganado», y si el chat lo trajo un anuncio. */
async function wonSales(accountId: string, f: LoadFilter, before: Date): Promise<ActivityItem[]> {
  if (f.network || f.user) return [];
  const r = await query<Row>(
    `SELECT lpad(pc.id::text, 15, '0') AS id, pc.pipeline_id, coalesce(nullif(ct.name, ''), nullif(ct.push_name, ''), '') AS contact, pc.value, upper(coalesce(p.currency, '')) AS currency, pc.stage_entered_at AS at,
            EXISTS (SELECT 1 FROM ad_referrals r WHERE r.account_id = $1 AND r.conversation_id = pc.conversation_id AND r.first_at <= pc.stage_entered_at) AS from_ad
       FROM pipeline_cards pc JOIN pipelines p ON p.id = pc.pipeline_id AND p.account_id = pc.account_id
       JOIN conversations c ON c.id = pc.conversation_id AND c.account_id = pc.account_id JOIN contacts ct ON ct.id = c.contact_id
      WHERE pc.account_id = $1 AND ${WON_STAGE_SQL}
        AND pc.stage_entered_at < $2::timestamptz + interval '1 millisecond' AND (date_trunc('milliseconds', pc.stage_entered_at) < $2::timestamptz OR lpad(pc.id::text, 15, '0') < $5)
        AND pc.stage_entered_at > now() - make_interval(days => $3)
      ORDER BY date_trunc('milliseconds', pc.stage_entered_at) DESC, pc.id DESC LIMIT $4`,
    [accountId, before, WINDOW_DAYS, f.limit, idBound('v', f)]);
  return r.map((s) => ({
    key: `v:${s.id}`, at: iso(s.at), type: 'ventas', kind: 'ganada', actor: SYSTEM, user_id: null, name: s.contact, networks: [],
    data: { amount: Number(s.value) || 0, currency: s.currency, from_ad: !!s.from_ad }, link: `#/pipeline/${s.pipeline_id}`,
  }));
}

/** Unidades del inventario que cambiaron de estado (el último cambio de cada una). */
async function inventoryChanges(accountId: string, f: LoadFilter, before: Date): Promise<ActivityItem[]> {
  if (f.network || f.user) return [];
  const r = await query<Row>(
    `SELECT id, name, status, status_changed_at AS at FROM price_items
      WHERE account_id = $1 AND status_changed_at < $2::timestamptz + interval '1 millisecond' AND (date_trunc('milliseconds', status_changed_at) < $2::timestamptz OR id::text < $5)
        AND status_changed_at > now() - make_interval(days => $3)
      ORDER BY date_trunc('milliseconds', status_changed_at) DESC, id DESC LIMIT $4`,
    [accountId, before, WINDOW_DAYS, f.limit, idBound('u', f)]);
  return r.map((i) => ({ key: `u:${i.id}`, at: iso(i.at), type: 'inventario', kind: i.status, actor: SYSTEM, user_id: null, name: i.name, networks: [], data: {}, link: '#/cotizaciones/precios' }));
}

/** Tareas del Equipo de agentes que terminaron (bien o mal), con quién la pidió y quién la hizo. */
async function teamTasks(accountId: string, f: LoadFilter, before: Date): Promise<ActivityItem[]> {
  if (f.network || f.user) return [];
  const r = await query<Row>(
    `SELECT id, title, status, from_agent, to_agent, finished_at AS at FROM team_tasks
      WHERE account_id = $1 AND status IN ('done', 'failed')
        AND finished_at < $2::timestamptz + interval '1 millisecond' AND (date_trunc('milliseconds', finished_at) < $2::timestamptz OR id::text < $5)
        AND finished_at > now() - make_interval(days => $3)
      ORDER BY date_trunc('milliseconds', finished_at) DESC, id DESC LIMIT $4`,
    [accountId, before, WINDOW_DAYS, f.limit, idBound('t', f)]);
  return r.map(taskItem);
}

const SOURCES: Record<ActivityType, ((accountId: string, f: LoadFilter, before: Date) => Promise<ActivityItem[]>)[]> = {
  anuncios: [adEvents, adSpendDays],
  publicaciones: [publications],
  contenido: [contentJobs],
  campanas: [messageCampaigns],
  ventas: [wonSales],
  inventario: [inventoryChanges],
  equipo: [teamTasks],
  ia: [aiActions],
};

/* ------------------------------ En curso ahora ------------------------------ */

async function inProgress(accountId: string): Promise<ActivityItem[]> {
  const [jobs, pubs, camps, syncs, proposals, tasks] = await Promise.all([
    query<Row>(`SELECT j.id, j.kind AS job, j.status, j.progress, j.created_by, u.name AS user_name, p.title, COALESCE(j.started_at, j.created_at) AS at
                  FROM creative_jobs j LEFT JOIN users u ON u.id = j.created_by LEFT JOIN creative_products p ON p.id = j.product_id
                 WHERE j.account_id = $1 AND j.status IN ('queued', 'running') ORDER BY at DESC LIMIT $2`, [accountId, NOW_LIMIT]),
    query<Row>(`SELECT p.id, p.status, p.text, p.scheduled_for, p.created_by, u.name AS user_name, COALESCE(p.scheduled_for, p.updated_at) AS at,
                       COALESCE((SELECT array_agg(DISTINCT t.platform) FROM social_publication_targets t WHERE t.publication_id = p.id), '{}') AS networks
                  FROM social_publications p LEFT JOIN users u ON u.id = p.created_by
                 WHERE p.account_id = $1 AND (p.status IN ('enviando', 'publicando') OR (p.status = 'programada' AND p.scheduled_for < now() + make_interval(days => $2)))
                 ORDER BY at LIMIT $3`, [accountId, UPCOMING_DAYS, NOW_LIMIT]),
    query<Row>(`SELECT c.id, c.name, c.status, c.scheduled_at, COALESCE(c.scheduled_at, c.updated_at) AS at, c.stats, ch.type AS channel
                  FROM campaigns c JOIN channels ch ON ch.id = c.channel_id
                 WHERE c.account_id = $1 AND c.status IN ('sending', 'scheduled') ORDER BY at LIMIT $2`, [accountId, NOW_LIMIT]),
    query<Row>(`SELECT id, network, display_name, username, sync_started_at FROM ad_connections
                 WHERE account_id = $1 AND sync_started_at > now() - make_interval(mins => $2) LIMIT $3`, [accountId, SYNC_STALE_MINUTES, NOW_LIMIT]),
    query<Row>(`SELECT a.id, a.title, a.user_id, a.status, u.name AS user_name, t.origin, a.created_at AS at
                  FROM copilot_actions a JOIN copilot_turns t ON t.id = a.turn_id LEFT JOIN users u ON u.id = a.user_id
                 WHERE a.account_id = $1 AND a.risk <> 'read' AND (a.status = 'executing' OR (a.status = 'proposed' AND (a.expires_at IS NULL OR a.expires_at > now())))
                 ORDER BY a.created_at DESC LIMIT $2`, [accountId, NOW_LIMIT]),
    query<Row>(`SELECT id, title, status, from_agent, to_agent, updated_at AS at FROM team_tasks
                 WHERE account_id = $1 AND status = 'claimed' AND lease_until > now() ORDER BY updated_at DESC LIMIT $2`, [accountId, NOW_LIMIT]),
  ]);
  return [
    ...proposals.map(aiItem),
    ...tasks.map(taskItem),
    ...jobs.map(jobItem),
    ...pubs.map(publicationItem),
    ...camps.map(campaignItem),
    ...syncs.map((s): ActivityItem => ({ key: `y:${s.id}`, at: iso(s.sync_started_at), type: 'anuncios', kind: 'syncing', actor: SYSTEM, user_id: null, name: s.display_name || s.username, networks: [s.network], data: {}, link: '#/anuncios' })),
  ];
}

const matches = (i: ActivityItem, f: ActivityFilter) =>
  (!f.type || i.type === f.type) && (!f.network || i.networks.includes(f.network)) && (!f.user || i.user_id === f.user);

async function teamOf(accountId: string) {
  const r = await query<Row>(`SELECT id, name FROM users WHERE account_id = $1 AND active ORDER BY name LIMIT 200`, [accountId]);
  return r.map((u) => ({ id: u.id as string, name: u.name as string }));
}

/** Redes con algo que mostrar: las de anuncios (conectadas o con historia) y las de publicaciones. */
async function networksOf(accountId: string) {
  const r = await query<{ id: string }>(
    `SELECT network AS id FROM ad_connections WHERE account_id = $1
     UNION SELECT network FROM ad_events WHERE account_id = $1
     UNION SELECT platform FROM social_publication_targets WHERE account_id = $1 AND created_at > now() - make_interval(days => $2)`, [accountId, WINDOW_DAYS]);
  const order = new Map(AD_NETWORKS.map((n, i) => [n.id, i]));
  return r.map((n) => ({ id: n.id, label: networkLabel(n.id) }))
    .sort((a, b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99) || a.label.localeCompare(b.label, 'es'));
}

/* ------------------------------ Lo que pide el panel ------------------------------ */

/**
 * Una página de la línea de tiempo (lo más nuevo primero). La primera página trae además «En curso ahora», el equipo y
 * las redes para los filtros; las siguientes se piden con `before` = `next_before` de la anterior.
 */
export async function listActivity(accountId: string, filter: ActivityFilter = {}) {
  const limit = Math.min(Math.max(filter.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
  const before = filter.before ?? new Date(Date.now() + 1000);
  // Cada fuente trae hasta `limit + 1`: al juntarlas y ordenar, sobra al menos uno si hay más hacia atrás.
  const f: LoadFilter = { ...filter, limit: limit + 1 };
  const loaders = filter.type ? SOURCES[filter.type] : Object.values(SOURCES).flat();
  const newestFirst = (a: ActivityItem, b: ActivityItem) => b.at.localeCompare(a.at) || b.key.localeCompare(a.key);
  // Después del cursor: lo de su mismo milisegundo solo si su llave va después (no se repite ni se salta nada).
  const cursorAt = filter.before?.toISOString();
  const afterCursor = (i: ActivityItem) => !cursorAt || i.at < cursorAt || (i.at === cursorAt && !!filter.afterKey && i.key < filter.afterKey);
  const all = (await Promise.all(loaders.map((load) => load(accountId, f, before)))).flat().filter(afterCursor).sort(newestFirst);
  const items = all.slice(0, limit);
  const last = items[items.length - 1];
  const page = { items, next_before: all.length > limit ? last.at : null, next_key: all.length > limit ? last.key : null };
  if (filter.before) return page;
  const [now, people, networks] = await Promise.all([inProgress(accountId), teamOf(accountId), networksOf(accountId)]);
  return { ...page, now: now.filter((i) => matches(i, filter)), people, networks };
}
