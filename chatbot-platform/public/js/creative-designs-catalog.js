/**
 * Las bases de «Pedir un diseño»: qué plantilla del motor usa cada una (motor-creativo/config/designs), qué textos lleva y
 * cuáles no pueden faltar. Los textos salen tal cual; el precio es siempre el del producto. Sin DOM, para probarlo.
 */

const FEED = '4:5 (publicación)';
const STORY = '9:16 (historia)';

/** Textos de un diseño: los topes son los de `DesignTexts` en src/creative/jobs.ts (una prueba lo revisa). */
export const FIELDS = {
  titulo: { label: 'Título', max: 90, placeholder: 'Ej.: Ya llegó lo nuevo', missing: 'Escribe el título.' },
  subtitulo: { label: 'Texto', max: 200, placeholder: 'Una frase corta que lo explique' },
  boton: { label: 'Texto del botón', max: 40, placeholder: 'Ej.: Escríbenos por WhatsApp' },
  etiqueta: { label: 'Etiqueta', max: 30 },
  descuento: { label: 'Descuento', max: 12, placeholder: 'Ej.: 20% o 2x1', help: 'Vacío = se calcula con el precio y el «Precio antes» del producto.' },
  vigencia: { label: 'Válido hasta', max: 40, placeholder: 'Ej.: el 31 de enero' },
  modelo: { label: 'Modelo o versión', max: 40 },
  pie: { label: 'Texto de abajo', max: 90, placeholder: 'Ej.: tu dirección u horario' },
  legal: { label: 'Letra pequeña', max: 180, placeholder: 'Ej.: Sujeto a aprobación de crédito' },
  credito_etiqueta: { label: 'Qué es el dato', max: 20, placeholder: 'Ej.: Enganche' },
  credito_valor: { label: 'Dato del financiamiento', max: 12, placeholder: 'Ej.: 10%', help: 'Sale después de la palabra «desde».', missing: 'Escribe el dato del financiamiento.' },
  credito_plazo: { label: 'Plazo', max: 20, placeholder: 'Ej.: 48 meses', help: 'Sale después de la palabra «hasta».' },
  datos: { label: 'Datos', type: 'datos', maxRows: 6, missing: 'Escribe al menos un dato con su valor.' },
  beneficios: { label: 'Beneficios', type: 'beneficios', rows: 2, missing: 'Escribe el título de los dos beneficios.' },
};

/**
 * `labels` y `hints` cambian el nombre o el ejemplo de un campo en esa base; `missing` dice cómo pedir lo que falta;
 * `rows` son los datos sugeridos; `price: 'needed'` = sin precio en el producto no se puede.
 */
export const BASES = [
  { key: 'producto', label: 'Tu producto', use: 'Para mostrar un producto con su precio.', product: true, price: 'optional',
    formats: [['post-feed', FEED], ['historia', STORY], ['banner', 'Horizontal (banner)']], fields: ['titulo', 'subtitulo', 'boton'], required: ['titulo'] },
  { key: 'oferta', label: 'Oferta', use: 'Para un descuento real, con el precio de antes y el de ahora.', product: true, price: 'needed',
    formats: [['oferta', FEED], ['oferta-historia', STORY]], fields: ['titulo', 'descuento', 'vigencia', 'boton', 'etiqueta'], required: ['titulo'],
    hints: { titulo: 'Ej.: Solo este fin de semana', etiqueta: 'OFERTA' } },
  { key: 'novedad', label: 'Novedad', use: 'Para anunciar que llegó algo nuevo.', product: true, price: 'optional',
    formats: [['novedad', FEED], ['novedad-historia', STORY]], fields: ['titulo', 'subtitulo', 'boton', 'etiqueta'], required: ['titulo'], hints: { etiqueta: 'NUEVO' } },
  { key: 'carrusel', label: 'Carrusel', use: 'Cuatro láminas: portada, dos beneficios y cierre.', product: true, price: 'optional',
    formats: [['carrusel', '4 láminas de 4:5']], fields: ['titulo', 'subtitulo', 'beneficios', 'boton'], required: ['titulo', 'beneficios'] },
  { key: 'financiamiento', label: 'Financiamiento', use: 'Para enganche, mensualidades o plazos.', product: true, price: 'hidden',
    formats: [['financiamiento', FEED]], fields: ['titulo', 'modelo', 'credito_etiqueta', 'credito_valor', 'credito_plazo', 'legal'], required: ['titulo', 'credito_valor'],
    hints: { titulo: 'Ej.: Estrénala hoy' } },
  { key: 'ficha-tecnica', label: 'Ficha técnica', use: 'Para explicar las características de un producto.', product: true, price: 'hidden',
    formats: [['ficha-tecnica', FEED]], fields: ['titulo', 'datos', 'pie'], required: ['titulo', 'datos'],
    labels: { titulo: 'Modelo o nombre' }, hints: { titulo: 'Ej.: Ámbar 50 ml' }, rows: ['Medida', 'Material', 'Garantía'] },
  { key: 'aviso', label: 'Aviso o evento', use: 'Para horarios, cierres, eventos o felicitaciones. No lleva producto.', product: false, price: 'hidden',
    formats: [['aviso', FEED], ['aviso-historia', STORY]], fields: ['titulo', 'subtitulo', 'boton', 'pie', 'etiqueta'], required: ['titulo'],
    hints: { titulo: 'Ej.: Este lunes no abrimos', etiqueta: 'AVISO' } },
  { key: 'vacante', label: 'Vacante', use: 'Para contratar: puesto, sueldo, horario y requisitos. No lleva producto.', product: false, price: 'hidden',
    formats: [['vacante', FEED], ['vacante-historia', STORY]], fields: ['titulo', 'subtitulo', 'datos', 'boton', 'pie', 'etiqueta'], required: ['titulo', 'datos'],
    labels: { titulo: 'Puesto' }, hints: { titulo: 'Ej.: Auxiliar de ventas', boton: 'Ej.: Postúlate por WhatsApp', pie: 'Ej.: Centro, Monterrey', etiqueta: 'ESTAMOS CONTRATANDO' },
    missing: { titulo: 'Escribe el puesto.' }, rows: ['Sueldo', 'Horario', 'Requisitos'] },
];

/** Nombre de cada diseño en la galería. */
const NAMES = {
  'post-feed': 'Tu producto, publicación', historia: 'Tu producto, historia', banner: 'Tu producto, banner', oferta: 'Oferta, publicación', 'oferta-historia': 'Oferta, historia',
  novedad: 'Novedad, publicación', 'novedad-historia': 'Novedad, historia', carrusel: 'Carrusel', financiamiento: 'Financiamiento', 'ficha-tecnica': 'Ficha técnica',
  aviso: 'Aviso, publicación', 'aviso-historia': 'Aviso, historia', vacante: 'Vacante, publicación', 'vacante-historia': 'Vacante, historia',
};
export const designName = (format) => NAMES[String(format || '').replace(/-\d+$/, '')] || '';

/** Tipo de producto con el que el motor guarda los diseños que no llevan producto (config/subjects/negocio.yaml). */
export const BUSINESS = 'negocio';
export const baseOf = (key) => BASES.find((b) => b.key === key);
export const sampleOf = (template) => `/img/disenos/${template}.jpg`;

const clean = (s) => String(s ?? '').trim();

/** Los textos de la base con algo escrito, como los pide el servidor (sin renglones vacíos). */
export function collectTexts(base, values) {
  const out = {};
  for (const key of base.fields) {
    const v = values?.[key];
    if (key === 'datos') {
      const rows = (v || []).map((r) => ({ label: clean(r.label), value: clean(r.value) })).filter((r) => r.value);
      if (rows.length) out.datos = rows;
    } else if (key === 'beneficios') {
      const rows = (v || []).map((r) => ({ titulo: clean(r.titulo), texto: clean(r.texto) })).filter((r) => r.titulo || r.texto);
      if (rows.length) out.beneficios = rows;
    } else if (clean(v)) out[key] = clean(v);
  }
  return out;
}

/** El primer texto que falta: [campo, qué escribir], o null. El motor revisa además que quepan y se puedan leer. */
export function missingField(base, values) {
  const texts = collectTexts(base, values);
  const absent = base.required.find((key) => (key === 'beneficios'
    ? (texts.beneficios || []).filter((b) => b.titulo).length < FIELDS.beneficios.rows
    : !texts[key]));
  return absent ? [absent, base.missing?.[absent] || FIELDS[absent].missing] : null;
}

/** Un trabajo de diseño hecho aquí, listo para cambiarle los textos; null si no salió de esta pantalla. */
export function valuesFromJob(job) {
  const options = job?.kind === 'disenos' ? job.options : null;
  const base = options?.textos && BASES.find((b) => b.formats.some(([id]) => options.plantillas?.includes(id)));
  if (!base) return null;
  return { base, formats: base.formats.map(([id]) => id).filter((id) => options.plantillas.includes(id)),
    texts: structuredClone(options.textos), withPrice: options.con_precio !== false, brief: options.brief || '', productId: job.product_id };
}
