/**
 * Lo que el equipo le dice al dueño. Para no llenarlo de avisos, lo que espera su aprobación o su lectura (propuestas en
 * el Copiloto, campañas listas, hallazgos) se junta en UN resumen diario que se manda en el turno del Jefe, con enlace al
 * panel. Solo lo urgente (lista cerrada `URGENT` de contracts.ts) le llega en el momento. Nada se aprueba solo: el
 * resumen solo avisa; el dueño aprueba cada cosa en el panel.
 *
 * Sin Jefe encendido (o sin acceso al Equipo) no hay quién mande el resumen: todo le llega en el momento, como antes.
 * Red de seguridad: lo que lleva más de 26 horas esperando sale aunque el Jefe no haya corrido.
 * Todo es por cuenta: cada consulta va por `account_id`.
 */
import { query, queryOne } from '../db.js';
import { logEvent } from '../logs.js';
import { accountOwner } from '../identity/ownership.js';
import { notifyUsers } from '../automation/store.js';
import { teamAccess } from './access.js';
import { CATALOG, isRole, type Role } from './catalog.js';
import { URGENT, type UrgentKind } from './contracts.js';

/** A dónde lleva el resumen: el Equipo, con la tarjeta «Esperan tu aprobación» a la vista. */
export const DIGEST_LINK = '#/equipo?aprobar=1';
/** Un aviso urgente con la misma clave no se repite en estas horas. */
export const URGENT_DEDUPE_HOURS = 20;
/** Lo que lleva más que esto esperando sale aunque el Jefe no haya corrido. */
export const DIGEST_MAX_WAIT_HOURS = 26;
/** Un resumen como mucho en este tiempo (aunque el turno del Jefe se repita o se salte y vuelva a intentar). */
export const DIGEST_EVERY_HOURS = 20;

export type DigestKind = 'aprobacion' | 'campana_lista' | 'hallazgo';

export interface OwnerNote {
  /** Quién lo manda: la clave del agente o 'sistema'. */
  source: Role | 'sistema';
  kind: DigestKind;
  title: string;
  body: string;
  /** Solo para los casos de la lista `URGENT`: le llega en el momento. */
  urgency?: UrgentKind | null;
  /** Clave para no repetir un aviso urgente (p. ej. `sin_presupuesto:campana`). */
  dedupeKey?: string | null;
}

async function notify(accountId: string, title: string, body: string, link: string): Promise<void> {
  const owner = await accountOwner(accountId);
  if (!owner) return;
  await notifyUsers(accountId, [owner.id], { kind: 'alert', title: title.slice(0, 200), body: body.slice(0, 2000), link })
    .catch((e) => logEvent({ level: 'error', source: 'system', message: `Equipo: no se pudo avisar al dueño: ${e?.message ?? e}`, accountId }));
}

/** ¿Hay quién mande el resumen? El Jefe encendido y la cuenta con acceso al Equipo. */
export async function digestActive(accountId: string): Promise<boolean> {
  const jefe = await queryOne(`SELECT 1 FROM team_agents WHERE account_id = $1 AND role = 'jefe' AND enabled`, [accountId]);
  if (!jefe) return false;
  return (await teamAccess(accountId)).allowed;
}

/**
 * Le dice algo al dueño: urgente, en el momento (sin repetir la misma clave en 20 horas); lo demás, al resumen diario si
 * el Jefe está encendido, o en el momento si no.
 */
export async function tellOwner(accountId: string, n: OwnerNote): Promise<'sent' | 'queued' | 'repeated'> {
  const title = n.title.trim().slice(0, 200) || 'Tu equipo';
  const body = n.body.slice(0, 2000);
  if (n.urgency) {
    const key = (n.dedupeKey ?? `${n.urgency}:${n.source}:${title}`).slice(0, 200);
    // Se anota antes de avisar (y solo si no estaba): dos turnos a la vez no mandan el mismo aviso dos veces.
    const row = await queryOne(
      `INSERT INTO team_digest_items (account_id, kind, urgency, source, title, body, link, dedupe_key, sent_at)
       SELECT $1, 'urgente', $2, $3, $4, $5, '#/equipo', $6, now()
        WHERE NOT EXISTS (SELECT 1 FROM team_digest_items WHERE account_id = $1 AND dedupe_key = $6
                           AND created_at > now() - make_interval(hours => $7))
       RETURNING id`,
      [accountId, n.urgency, n.source, title, body, key, URGENT_DEDUPE_HOURS],
    );
    if (!row) return 'repeated';
    await notify(accountId, `Urgente: ${title}`, `${body}\n\n${URGENT[n.urgency]}`, '#/equipo');
    return 'sent';
  }
  if (await digestActive(accountId)) {
    await query(
      `INSERT INTO team_digest_items (account_id, kind, source, title, body, link) VALUES ($1, $2, $3, $4, $5, $6)`,
      [accountId, n.kind, n.source, title, body, DIGEST_LINK],
    );
    return 'queued';
  }
  await notify(accountId, title, body, '#/equipo');
  return 'sent';
}

export interface PendingApproval { role: Role; title: string; thread_id: string; count: number }

/** Propuestas de los agentes que siguen esperando al dueño en el Copiloto (vigentes), por agente. */
export async function pendingApprovals(accountId: string): Promise<PendingApproval[]> {
  const rows = await query<{ role: string; thread_id: string; count: number }>(
    `SELECT a.role, a.thread_id, count(*)::int AS count
       FROM team_agents a
       JOIN copilot_actions ca ON ca.thread_id = a.thread_id AND ca.account_id = a.account_id
      WHERE a.account_id = $1 AND ca.status = 'proposed' AND (ca.expires_at IS NULL OR ca.expires_at > now())
      GROUP BY a.role, a.thread_id ORDER BY count(*) DESC, a.role`,
    [accountId],
  );
  return rows.filter((r) => isRole(r.role)).map((r) => ({ role: r.role as Role, title: CATALOG[r.role as Role].title, thread_id: r.thread_id, count: r.count }));
}

export interface DigestItem { id: string; kind: string; source: string; title: string; body: string; created_at: Date }

/** Lo que espera al resumen (sin mandar), lo más viejo primero. */
export async function queuedItems(accountId: string, limit = 50): Promise<DigestItem[]> {
  return query<DigestItem>(
    `SELECT id::text, kind, source, title, body, created_at FROM team_digest_items
      WHERE account_id = $1 AND sent_at IS NULL AND kind <> 'resumen' ORDER BY created_at, id LIMIT $2`,
    [accountId, limit],
  );
}

const who = (source: string) => (isRole(source) ? CATALOG[source].title : 'Tu equipo');

/** Lo que propuso el Entrenador y espera al dueño en el Equipo (etapa 3): lecciones y subidas de nivel. */
export interface PendingLearning { lessons: number; levels: number }

/** Cuántas lecciones y propuestas de nivel esperan al dueño. */
export async function pendingLearning(accountId: string): Promise<PendingLearning> {
  const r = await queryOne<{ l: number; v: number }>(
    `SELECT (SELECT count(*)::int FROM team_lessons WHERE account_id = $1 AND status = 'propuesta') AS l,
            (SELECT count(*)::int FROM team_level_proposals WHERE account_id = $1 AND status = 'propuesta') AS v`,
    [accountId],
  );
  return { lessons: r?.l ?? 0, levels: r?.v ?? 0 };
}

/** El texto del resumen (puro, para probarlo sin base). */
export function digestText(
  approvals: PendingApproval[], items: Pick<DigestItem, 'kind' | 'source' | 'title'>[], learning: PendingLearning = { lessons: 0, levels: 0 },
): { title: string; body: string; count: number } | null {
  const campaigns = items.filter((i) => i.kind === 'campana_lista');
  const findings = items.filter((i) => i.kind === 'hallazgo');
  const proposals = approvals.reduce((n, a) => n + a.count, 0);
  const count = proposals + campaigns.length + findings.length + learning.lessons + learning.levels;
  if (!count) return null;
  const lines: string[] = [];
  if (proposals) {
    lines.push(`Propuestas que esperan tu aprobación en el Copiloto: ${approvals.map((a) => `${a.title} (${a.count})`).join(', ')}.`);
  }
  if (learning.lessons || learning.levels) {
    lines.push(`El Entrenador propone en el Equipo: ${[
      learning.lessons ? (learning.lessons === 1 ? '1 lección' : `${learning.lessons} lecciones`) : '',
      learning.levels ? `${learning.levels} subida${learning.levels === 1 ? '' : 's'} de nivel` : '',
    ].filter(Boolean).join(' y ')}. No cambia nada hasta que lo apruebes.`);
  }
  if (campaigns.length) lines.push(`Campañas listas para que las revises:\n${campaigns.slice(0, 8).map((c) => `• ${c.title}`).join('\n')}`);
  if (findings.length) lines.push(`Hallazgos del equipo:\n${findings.slice(0, 10).map((f) => `• ${who(f.source)}: ${f.title}`).join('\n')}${findings.length > 10 ? `\n• y ${findings.length - 10} más` : ''}`);
  lines.push('Nada se aprueba solo: entra al Equipo para revisar y aprobar cada cosa.');
  return {
    title: `Resumen del día: ${count} ${count === 1 ? 'cosa espera' : 'cosas esperan'} tu revisión`,
    body: lines.join('\n\n').slice(0, 2000),
    count,
  };
}

/**
 * Manda el resumen del día (uno cada 20 horas como mucho): junta las propuestas vigentes y lo que estaba en cola, en una
 * sola notificación. Lo que estaba en cola se marca como enviado en la misma consulta que lo toma (dos procesos no lo
 * mandan dos veces).
 * Devuelve cuántas cosas llevaba (0 si no había nada que decir).
 */
export async function flushDigest(accountId: string): Promise<number> {
  // Uno al día: se anota antes de juntar (dos procesos a la vez no mandan dos resúmenes).
  const mark = await queryOne<{ id: string }>(
    `INSERT INTO team_digest_items (account_id, kind, source, title, link, sent_at)
     SELECT $1, 'resumen', 'jefe', 'Resumen del día', $2, now()
      WHERE NOT EXISTS (SELECT 1 FROM team_digest_items WHERE account_id = $1 AND kind = 'resumen' AND sent_at > now() - make_interval(hours => $3))
     RETURNING id::text`,
    [accountId, DIGEST_LINK, DIGEST_EVERY_HOURS],
  );
  if (!mark) return 0;
  const items = await query<DigestItem>(
    `UPDATE team_digest_items SET sent_at = now()
      WHERE id IN (SELECT id FROM team_digest_items WHERE account_id = $1 AND sent_at IS NULL AND kind <> 'resumen' ORDER BY created_at, id LIMIT 200 FOR UPDATE SKIP LOCKED)
      RETURNING id::text, kind, source, title, body, created_at`,
    [accountId],
  );
  const [approvals, learning] = await Promise.all([pendingApprovals(accountId), pendingLearning(accountId)]);
  const text = digestText(approvals, items.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()), learning);
  if (!text) {
    // Nada que decir: no cuenta como el resumen del día (la marca se quita para que el siguiente sí salga).
    await query(`DELETE FROM team_digest_items WHERE id = $1 AND account_id = $2`, [mark.id, accountId]);
    return 0;
  }
  await query(`UPDATE team_digest_items SET title = $3, body = $4 WHERE id = $1 AND account_id = $2`, [mark.id, accountId, text.title, text.body]);
  await notify(accountId, text.title, text.body, DIGEST_LINK);
  return text.count;
}

/** Red de seguridad del planificador: cuentas con algo esperando más de 26 horas (el Jefe se apagó o no corrió). */
export async function flushStaleDigests(): Promise<number> {
  const rows = await query<{ account_id: string }>(
    `SELECT DISTINCT account_id FROM team_digest_items WHERE sent_at IS NULL AND created_at < now() - make_interval(hours => $1) LIMIT 100`,
    [DIGEST_MAX_WAIT_HOURS],
  );
  let n = 0;
  for (const r of rows) {
    try {
      if (await flushDigest(r.account_id)) n++;
    } catch (e: any) {
      await logEvent({ level: 'error', source: 'system', message: `Equipo: no se pudo mandar el resumen: ${e?.message ?? e}`, accountId: r.account_id }).catch(() => undefined);
    }
  }
  return n;
}
