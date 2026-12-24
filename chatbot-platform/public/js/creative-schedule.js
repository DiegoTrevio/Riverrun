/** Reglas de «Tus piezas» (filtros, estados y enlaces para programar). Sin DOM, para probarlas con node:test. */

/** Estado de la publicación donde va una pieza: color, palabra y si todavía se puede abrir para cambiarla. */
const POST = {
  borrador: ['', 'Borrador', true], programada: ['', 'Programada', true], enviando: ['orange', 'Enviando…', false], publicando: ['orange', 'Publicando…', false],
  publicada: ['green', 'Publicada', false], parcial: ['orange', 'Salió en algunas redes', false], fallida: ['red', 'No salió', false],
};
export function postLabel(status) {
  const [color, label, editable] = POST[status] || ['', status, false];
  return { color, label, editable };
}

const PENDING = ['programada', 'enviando', 'publicando'];
const PUBLISHED = ['publicada', 'parcial'];
const some = (asset, statuses) => (asset.posts || []).some((p) => statuses.includes(p.status));

export const LIBRARY_FILTERS = [['todas', 'Todas'], ['sin', 'Sin programar'], ['programadas', 'Programadas'], ['publicadas', 'Publicadas']];

/** «Sin programar» son las que nadie programó ni publicó: un borrador o un envío que falló todavía esperan fecha. */
export function matchesFilter(asset, filter) {
  if (filter === 'programadas') return some(asset, PENDING);
  if (filter === 'publicadas') return some(asset, PUBLISHED);
  if (filter === 'sin') return !some(asset, [...PENDING, ...PUBLISHED]);
  return true;
}

/** Abre «Nueva publicación» con la pieza puesta; `schedule` deja elegido «Programar» y `from` es a dónde se regresa. */
export function composeLink(assetId, { from, schedule = false } = {}) {
  return `#/publicaciones/nueva?${new URLSearchParams({ pieza: assetId, ...(schedule ? { programar: '1' } : {}), ...(from ? { desde: from } : {}) })}`;
}

const ORIGIN = /^(contenido|publicidad)(\/[0-9a-f-]{36})?$/;
/** De dónde se vino a programar: `{ href, label }`, o null si la dirección no es de Contenido ni de Publicidad. */
export function originOf(value) {
  const m = ORIGIN.exec(value || '');
  return m ? { href: `#/${m[0]}`, label: m[1] === 'contenido' ? '← Contenido' : '← Publicidad' } : null;
}
