/** Versión de la API de Meta (Graph y anuncios) que se usa si nadie dice otra. */
export const CURRENT_GRAPH_VERSION = 'v27.0';
/** Meta retira la v21.0 el 21 de enero de 2027 y la v22.0 en mayo; para anuncios ya no acepta ni la v24.0. */
const OLDEST_MAJOR = 25;

/**
 * La versión pedida si sigue viva; si no, la vigente. Los canales conectados hace meses y algunos `.env` guardan `v21.0`:
 * sin esto dejarían de mandar mensajes el día que Meta la apague.
 */
export function usableGraphVersion(wanted: unknown): string {
  const m = /^v?(\d{1,3})\.(\d{1,2})$/.exec(String(wanted ?? '').trim());
  return m && Number(m[1]) >= OLDEST_MAJOR ? `v${m[1]}.${m[2]}` : CURRENT_GRAPH_VERSION;
}
