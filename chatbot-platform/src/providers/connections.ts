/** Conexiones de cada negocio con sus proveedores. La llave se guarda cifrada y nunca sale al panel. */
import { query, queryOne } from '../db.js';
import { decryptSecret, encryptSecret } from '../secret.js';
import type { ProviderFunction } from './types.js';

export interface SyncResult {
  listed?: number;
  created?: number;
  updated?: number;
  unchanged?: number;
  deactivated?: number;
  photos?: number;
  skipped?: string[];
  /** Quedaron unidades o fotos por traer: se completan en la siguiente vuelta. */
  pending?: boolean;
  photos_failed?: number;
}

interface ConnectionRow {
  id: string;
  account_id: string;
  function: ProviderFunction;
  provider: string;
  secret: string;
  auto_sync: boolean;
  status: 'pending' | 'ok' | 'error';
  last_error: string;
  last_result: SyncResult;
  last_sync_at: Date | null;
  sync_started_at: Date | null;
  sync_token: string | null;
  created_at: Date;
  updated_at: Date;
}

export type Connection = ConnectionRow;
export type PublicConnection = Omit<ConnectionRow, 'secret' | 'sync_token'> & { secret_hint: string; syncing: boolean };

/**
 * Una sincronización que lleva más de esto sin dar señales (renueva su reserva en cada unidad) se da por caída y otra la
 * puede retomar.
 */
export const SYNC_LEASE_MINUTES = 10;

/** Al leer se descifra la llave; si no se puede (falta su llave de cifrado), queda vacía y la sincronización lo dice. */
const open = (r: ConnectionRow): Connection => ({ ...r, secret: r.secret ? decryptSecret(r.secret) ?? '' : '' });

export function publicConnection(c: Connection): PublicConnection {
  const { secret, sync_token: _token, ...rest } = c;
  const syncing = !!c.sync_started_at && Date.now() - new Date(c.sync_started_at).getTime() < SYNC_LEASE_MINUTES * 60_000;
  return { ...rest, secret_hint: secret.length > 8 ? `…${secret.slice(-4)}` : secret ? '…' : '', syncing };
}

export async function listConnections(accountId: string): Promise<Connection[]> {
  const rows = await query<ConnectionRow>(`SELECT * FROM provider_connections WHERE account_id = $1 ORDER BY provider`, [accountId]);
  return rows.map(open);
}

export async function getConnection(accountId: string, provider: string): Promise<Connection | null> {
  const r = await queryOne<ConnectionRow>(`SELECT * FROM provider_connections WHERE account_id = $1 AND provider = $2`, [accountId, provider]);
  return r ? open(r) : null;
}

/** Guarda la llave (ya probada) y deja la conexión lista para sincronizar. */
export async function saveConnection(accountId: string, fn: ProviderFunction, provider: string, secret: string, autoSync: boolean): Promise<Connection> {
  const r = await queryOne<ConnectionRow>(
    `INSERT INTO provider_connections (account_id, function, provider, secret, auto_sync)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (account_id, provider) DO UPDATE SET secret = EXCLUDED.secret, auto_sync = EXCLUDED.auto_sync,
       status = 'pending', last_error = '', sync_started_at = NULL, sync_token = NULL, updated_at = now()
     RETURNING *`,
    [accountId, fn, provider, encryptSecret(secret), autoSync],
  );
  return open(r!);
}

export async function setAutoSync(accountId: string, provider: string, autoSync: boolean): Promise<Connection | null> {
  const r = await queryOne<ConnectionRow>(
    `UPDATE provider_connections SET auto_sync = $3, updated_at = now() WHERE account_id = $1 AND provider = $2 RETURNING *`,
    [accountId, provider, autoSync],
  );
  return r ? open(r) : null;
}

export async function removeConnection(accountId: string, provider: string): Promise<boolean> {
  const rows = await query(`DELETE FROM provider_connections WHERE account_id = $1 AND provider = $2 RETURNING id`, [accountId, provider]);
  return rows.length > 0;
}

/**
 * Toma la sincronización (una a la vez por conexión, también con varias instancias). null si ya hay otra en curso.
 * La conexión devuelta trae `sync_token`: con él se renueva la reserva y se cierra.
 */
export async function claimSync(id: string): Promise<Connection | null> {
  const r = await queryOne<ConnectionRow>(
    `UPDATE provider_connections SET sync_started_at = now(), sync_token = gen_random_uuid()
      WHERE id = $1 AND (sync_started_at IS NULL OR sync_started_at < now() - make_interval(mins => $2))
      RETURNING *`,
    [id, SYNC_LEASE_MINUTES],
  );
  return r ? open(r) : null;
}

/**
 * Sigue viva: renueva la reserva. false si ya no es suya (se cambió la llave, se desconectó o la tomó otra instancia
 * tras darla por caída): entonces debe detenerse sin escribir nada más.
 */
export async function renewSync(id: string, token: string): Promise<boolean> {
  const rows = await query(`UPDATE provider_connections SET sync_started_at = now() WHERE id = $1 AND sync_token = $2 RETURNING id`, [id, token]);
  return rows.length > 0;
}

/** Cierra la sincronización con su resultado; no hace nada si la reserva ya no es suya. */
export async function finishSync(id: string, token: string, outcome: { ok: true; result: SyncResult } | { ok: false; error: string; result?: SyncResult }): Promise<boolean> {
  const rows = await query(
    `UPDATE provider_connections SET sync_started_at = NULL, sync_token = NULL, last_sync_at = now(), updated_at = now(),
       status = $3, last_error = $4, last_result = $5::jsonb
     WHERE id = $1 AND sync_token = $2 RETURNING id`,
    [id, token, outcome.ok ? 'ok' : 'error', outcome.ok ? '' : outcome.error.slice(0, 500), JSON.stringify(outcome.result ?? {})],
  );
  return rows.length > 0;
}

/** Conexiones con sincronización automática que ya les toca (cada `everyHours`), las más atrasadas primero. */
export async function dueConnections(everyHours: number, limit = 20): Promise<{ id: string }[]> {
  return query<{ id: string }>(
    `SELECT pc.id FROM provider_connections pc JOIN accounts a ON a.id = pc.account_id
      WHERE pc.auto_sync AND a.active AND (pc.last_sync_at IS NULL OR pc.last_sync_at < now() - make_interval(hours => $1))
        AND (pc.sync_started_at IS NULL OR pc.sync_started_at < now() - make_interval(mins => $2))
      ORDER BY pc.last_sync_at NULLS FIRST LIMIT $3`,
    [everyHours, SYNC_LEASE_MINUTES, limit],
  );
}
