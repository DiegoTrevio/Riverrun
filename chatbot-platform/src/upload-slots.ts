import { HttpError } from './access.js';

/**
 * Turnos para los archivos grandes: un video se junta entero en memoria antes de mandarlo a la red, así que varios a la
 * vez podrían dejar al servidor sin memoria. Las fotos y los archivos chicos no esperan turno.
 */

const BIG_BYTES = 20 * 1024 * 1024;
const SLOTS = 3;
const WAIT_MS = 60_000;

const busy = new Set<string>();
const waiting: { accountId: string; go: () => void }[] = [];
const free = (accountId: string) => !busy.has(accountId) && busy.size < SLOTS;

function take(accountId: string, waitMs: number): Promise<void> {
  if (free(accountId)) {
    busy.add(accountId);
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const entry = { accountId, go: () => { clearTimeout(timer); resolve(); } };
    const timer = setTimeout(() => {
      waiting.splice(waiting.indexOf(entry), 1);
      reject(new HttpError(503, 'Se están subiendo otros videos en este momento; inténtalo de nuevo en un minuto.'));
    }, waitMs);
    waiting.push(entry);
  });
}

function release(accountId: string) {
  busy.delete(accountId);
  const next = waiting.findIndex((w) => free(w.accountId));
  if (next < 0) return;
  const [entry] = waiting.splice(next, 1);
  busy.add(entry.accountId);
  entry.go();
}

/** Corre `fn` con turno: uno por negocio y pocos en total. Un tamaño desconocido cuenta como grande. */
export async function withUploadSlot<T>(accountId: string, bytes: number, fn: () => Promise<T>, waitMs = WAIT_MS): Promise<T> {
  if (bytes <= BIG_BYTES) return fn();
  await take(accountId, waitMs);
  try {
    return await fn();
  } finally {
    release(accountId);
  }
}
