/**
 * Cómo se muestran las piezas de Publicidad: nombre legible, enfoque de cada versión y los textos que van con el
 * anuncio (los escribe el motor en `meta.copy`, ver docs/motor-creativo.md). Sin DOM, para poder probarlo.
 */

/** Enfoque de venta de cada versión (ANGLES en motor-creativo/vidios/ad_copy.py; una prueba lo revisa). */
export const ANGLES = { beneficio: 'Beneficio', problema: 'Problema que resuelve', uso: 'Momento de uso', emocion: 'Emoción', confianza: 'Confianza' };

/** Nombre de cada formato de anuncio (plantillas de Publicidad en motor-creativo/config/designs). */
export const AD_FORMATS = {
  'meta-feed': 'Facebook e Instagram · feed 4:5', 'meta-cuadrado': 'Facebook e Instagram · cuadrado', 'meta-historia': 'Facebook e Instagram · historia o reel',
  tiktok: 'TikTok · vertical', 'google-horizontal': 'Google · horizontal', 'google-cuadrado': 'Google · cuadrado', 'video-anuncio-9x16': 'Video de anuncio vertical',
};
const NETWORKS = { meta: 'Facebook e Instagram', tiktok: 'TikTok', google: 'Google' };

/** Campos del motor → cómo se llaman en el administrador de anuncios de cada red. */
const TEXT_FIELDS = [
  ['texto_principal', 'Texto principal'], ['encabezado', 'Título'], ['descripcion', 'Descripción'], ['texto', 'Texto del anuncio'],
  ['titulo_largo', 'Título largo'], ['titulo_1', 'Título 1'], ['titulo_2', 'Título 2'], ['titulo_3', 'Título 3'], ['titulo_4', 'Título 4'], ['titulo_5', 'Título 5'],
  ['descripcion_1', 'Descripción 1'], ['descripcion_2', 'Descripción 2'], ['nombre_negocio', 'Nombre del negocio'],
];

/** Los textos de un anuncio, en el orden en que los pide la red: [{ label, text }]. */
export const adTexts = (copy = {}) => TEXT_FIELDS.filter(([key]) => typeof copy[key] === 'string' && copy[key].trim()).map(([key, label]) => ({ label, text: copy[key].trim() }));

/** Todos los textos en un bloque para pegar. */
export const adTextBlock = (texts) => texts.map((t) => `${t.label}: ${t.text}`).join('\n');

/** Nombre de una pieza de Publicidad, o '' si no es de un formato conocido. */
export function adName(asset) {
  const n = asset.meta?.copy?.concepto;
  return AD_FORMATS[asset.format] || (n ? `Concepto ${n}` : '');
}

/** Nombre de los archivos para descargar de un paquete de anuncios (ZIP con todo, CSV con los textos). */
export function adFileName(asset) {
  const network = NETWORKS[asset.platform];
  if (!network) return '';
  return asset.kind === 'zip' ? `Todos los anuncios de ${network} (ZIP)` : asset.kind === 'csv' ? `Textos de ${network} (hoja de cálculo)` : '';
}
