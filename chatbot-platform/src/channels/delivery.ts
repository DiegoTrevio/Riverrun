/** Qué se sabe de un envío que falló: si no salió, se puede repetir sin duplicarlo; si no se sabe, no. */

/** Errores de conexión en los que la petición no llegó a salir: repetirla no duplica nada. */
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

/** El envío se descartó antes de pedirlo a la red (falta configuración, el archivo no se pudo subir…): seguro no llegó. */
export class NotSentError extends Error {
  override name = 'NotSentError';
}

/** ¿La petición ni siquiera se pudo conectar? */
export function neverConnected(e: unknown): boolean {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  return NOT_CONNECTED.has(String(err?.cause?.code ?? err?.code ?? ''));
}

/**
 * Rechazo pasajero: la red pide esperar (429, o el 131056 de WhatsApp por muchos mensajes seguidos a la misma persona) o
 * no hubo conexión. El mensaje no salió y más tarde puede salir.
 */
export function isTemporaryRejection(e: unknown): boolean {
  return neverConnected(e) || /(?:HTTP|→)\s*429\b|\b131056\b/.test(String((e as Error | undefined)?.message ?? ''));
}

/** `fetch` de un envío: se repite una vez solo si no se pudo conectar. */
export async function fetchSend(url: string, init: () => RequestInit): Promise<Response> {
  try {
    return await fetch(url, init());
  } catch (e) {
    if (!neverConnected(e)) throw e;
    await new Promise((r) => setTimeout(r, 1000));
    return fetch(url, init());
  }
}

/** Largo máximo de un texto en una red, en caracteres o en bytes UTF-8. */
export interface TextLimit {
  max: number;
  unit: 'chars' | 'bytes';
}

/** Divide un texto que no cabe: por renglones, luego por palabras y, si una palabra no cabe, por caracteres completos. */
export function splitText(text: string, limit: TextLimit): string[] {
  const size = (s: string) => (limit.unit === 'bytes' ? Buffer.byteLength(s) : s.length);
  if (size(text) <= limit.max) return [text];
  const fits = (s: string) => size(s.trim()) <= limit.max;
  const pieces = text.split(/(?<=\n)/)
    .flatMap((line) => (fits(line) ? [line] : line.split(/(?<=\s)/)))
    .flatMap((word) => (fits(word) ? [word] : [...word]));
  const out: string[] = [];
  let current = '';
  for (const piece of pieces) {
    if (fits(current + piece)) { current += piece; continue; }
    if (current.trim()) out.push(current.trim());
    current = piece;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}
