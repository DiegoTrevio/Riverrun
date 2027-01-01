import { config } from '../config.js';

/** Llamadas a Graph API para publicar directo en Facebook e Instagram con la app de Meta propia. */

/** Meta rechazó la llamada, o no contestó (`status` 0). */
export class MetaGraphError extends Error {
  constructor(message: string, readonly status: number, readonly code = 0, readonly transient = false) {
    super(message);
  }
  /** Token vencido o retirado: hay que volver a conectar. */
  get authLost() { return this.code === 190; }
  /** No se sabe si Meta hizo lo que se le pidió (sin respuesta o error suyo). */
  get uncertain() { return this.status === 0 || this.status >= 500; }
  /** Pasa solo: se puede intentar otra vez en un momento (1, 2: falla temporal; 4, 17, 32, 613: demasiadas llamadas). */
  get retryable() { return this.uncertain || this.transient || [1, 2, 4, 17, 32, 613].includes(this.code); }
}

const TIMEOUT_MS = 60_000;

/** Al publicar, el token y los textos van en el cuerpo: en la dirección quedarían en registros de paso. */
export async function metaGraph<T = any>(method: 'GET' | 'POST', path: string, params: Record<string, string>): Promise<T> {
  const url = new URL(`${config.metaGraphUrl}/${config.metaPublish.graphVersion}/${path}`);
  const values = new URLSearchParams(params);
  if (method === 'GET') url.search = values.toString();
  let res: Response;
  try {
    res = await fetch(url, { method, signal: AbortSignal.timeout(TIMEOUT_MS), ...(method === 'POST' ? { body: values } : {}) });
  } catch {
    throw new MetaGraphError('Meta no respondió', 0);
  }
  const data: any = await res.json().catch(() => null);
  if (!res.ok || !data || data.error) {
    const e = data?.error ?? {};
    // Una respuesta correcta que no se puede leer deja la misma duda que un error de Meta.
    const status = res.ok && !data ? 502 : res.status;
    throw new MetaGraphError(String(e.error_user_msg || e.message || `error ${res.status}`).slice(0, 300), status, Number(e.code ?? 0), e.is_transient === true);
  }
  return data as T;
}
