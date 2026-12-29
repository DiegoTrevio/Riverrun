/**
 * Negocio de ejemplo con mucha información (más de la que cabe en un mensaje a la IA), como queda al importar una página
 * o un PDF: un catálogo largo, preguntas frecuentes, horario, ubicación y políticas. Sirve para medir si el asistente
 * encuentra el dato correcto cuando el cliente pregunta con sus palabras y si sus respuestas verdaderas salen sin freno.
 */
import type { KnowledgeItem } from '../src/types.js';

const BRANDS = ['Nupec', 'Royal Canin', 'Hills', 'Pro Plan', 'Dog Chow', 'Pedigree', 'Whiskas', 'Diamond', 'Eukanuba', 'Fancy Feast', 'Instinct', 'Taste of the Wild'];
const LINES = ['cachorro raza pequeña', 'cachorro raza grande', 'adulto raza pequeña', 'adulto raza grande', 'senior', 'control de peso', 'piel sensible', 'gato adulto', 'gato esterilizado', 'gatito'];
const SIZES = [2, 4, 8, 15, 20];

/** 600 presentaciones de croquetas, una por renglón: el catálogo solo ya pasa el presupuesto de 24 000 caracteres. */
function foodCatalog(): string {
  const out: string[] = [];
  BRANDS.forEach((b, i) => LINES.forEach((l, j) => SIZES.forEach((kg, k) => {
    out.push(`- Croquetas ${b} ${l} ${kg} kg: $${(180 + i * 17 + j * 9 + kg * (62 + i * 3) + k).toLocaleString('en-US')}`);
  })));
  return out.join('\n');
}

export const priceOf = (brand: string, line: string, kg: number): string => {
  const row = foodCatalog().split('\n').find((x) => x.includes(`${brand} ${line} ${kg} kg`));
  if (!row) throw new Error(`No existe ${brand} ${line} ${kg} kg`);
  return row.slice(row.indexOf('$'));
};

const ACCESSORIES = [
  'Transportadora chica para avión: $890', 'Transportadora grande: $1,650', 'Correa retráctil 5 m: $320', 'Collar antipulgas Seresto perro grande: $1,190',
  'Cama ortopédica mediana: $1,150', 'Rascador de 3 niveles: $1,480', 'Arena aglutinante 10 kg: $245', 'Plato doble de acero: $210', 'Placa grabada con nombre: $150',
].map((x) => `- ${x}`).join('\n');

const SERVICES = [
  '- Consulta general: $450 (30 minutos)', '- Consulta a domicilio: $850, solo zona sur', '- Vacuna antirrábica: $280', '- Vacuna séxtuple: $420',
  '- Desparasitación: desde $150 según el peso', '- Esterilización de perra hasta 10 kg: $2,400', '- Castración de gato: $1,300', '- Limpieza dental con ultrasonido: $1,900',
  '- Baño y corte raza chica: $350', '- Baño y corte raza grande: $550', '- Hospedaje por noche: $380, incluye dos paseos', '- Radiografía digital: $700', '- Ultrasonido: $950',
].join('\n');

const FAQ = [
  '¿Necesito cita?\nPara consulta sí, con un día de anticipación. Para baño puedes llegar sin cita de martes a jueves.',
  '¿Puedo pagar a meses?\nSí, 3 y 6 meses sin intereses con tarjetas BBVA y Banorte en compras mayores a $3,000.',
  '¿Mandan a otras ciudades?\nSí, por paquetería a todo México. Tarda de 3 a 5 días hábiles y cuesta $180. En compras mayores a $1,500 el envío es gratis.',
  '¿Dan comprobante fiscal?\nSí, factura el mismo día. Manda tu constancia de situación fiscal a facturas@huellitas.mx.',
  '¿Qué debo llevar a la primera visita?\nTu cartilla de vacunación y, si tienes, estudios anteriores.',
  '¿Atienden conejos o aves?\nAtendemos perros, gatos y conejos. Aves y reptiles no.',
  '¿Cuánto ayuno necesita mi mascota antes de una cirugía?\n12 horas sin alimento y 4 horas sin agua.',
  '¿Hay lugar para dejar el coche?\nSí, cochera propia para 8 autos, sin costo.',
].join('\n\n');

const POLICIES = [
  'Cambios y devoluciones: 15 días naturales con ticket y el empaque cerrado. En alimento abierto no hay devolución.',
  'Cancelación de citas: avisa con 24 horas de anticipación; si no, se cobran $150.',
  'Hospedaje: la mascota debe traer cartilla con vacunas vigentes y estar desparasitada. Entrada desde las 9:00, salida antes de las 17:00.',
  'Anticipo para cirugías: 50% al agendar, el resto el día de la operación.',
].join('\n');

/** Páginas del sitio que casi nunca responden una pregunta, pero ocupan lugar y repiten palabras comunes. */
const filler = (topic: string, i: number) => `Consejos para el cuidado de tu mascota: ${topic}. `
  + `Un buen horario de comida, el precio de prevenir y una visita al veterinario ayudan a que tu mascota viva mejor. `.repeat(12)
  + `Artículo ${i} del blog.`;

const item = (id: string, category: string, title: string, content: string, i: number): KnowledgeItem => ({
  id, chatbot_id: 'bot', category, title, content, active: true, always_include: false, sort_order: i, created_at: '', updated_at: '',
} as unknown as KnowledgeItem);

export function bigBusiness(): KnowledgeItem[] {
  const blog = ['cepillado', 'paseos', 'cachorros en casa', 'gatos y plantas', 'juguetes', 'viajes', 'calor', 'fuegos artificiales'].map((t, i) => filler(t, i + 1));
  return [
    ...blog.map((c, i) => item(`blog${i}`, 'blog', `Blog ${i + 1}`, c, i)),
    item('catalog', 'productos', 'Productos y precios', `Alimento\n${foodCatalog()}\n\nAccesorios\n${ACCESSORIES}`, 20),
    item('services', 'servicios', 'Servicios de la clínica', SERVICES, 21),
    item('faq', 'preguntas', 'Preguntas frecuentes', FAQ, 22),
    item('hours', 'horarios', 'Horario', 'Lunes a viernes de 9:00 a 19:00. Sábado de 10:00 a 15:00. Domingo cerrado. Urgencias las 24 horas al 55 4321 8765.', 23),
    item('place', 'ubicacion', 'Ubicación', 'Av. División del Norte 2450, colonia Portales, Ciudad de México. A dos cuadras del metro Portales. Mapa: https://maps.app.goo.gl/huellitas1', 24),
    item('policies', 'politicas', 'Políticas', POLICIES, 25),
  ];
}

/** [pregunta como la escribe un cliente, texto que la IA debe tener a la vista para contestar bien] */
export const QUESTIONS: [string, string][] = [
  ['cuanto cuestan las croquetas royal canin para gato esterilizado de 4 kg', `Royal Canin gato esterilizado 4 kg: ${priceOf('Royal Canin', 'gato esterilizado', 4)}`],
  ['tienen nupec cachorro raza grande 15 kilos?', `Nupec cachorro raza grande 15 kg: ${priceOf('Nupec', 'cachorro raza grande', 15)}`],
  ['precio taste of the wild senior 8kg', `Taste of the Wild senior 8 kg: ${priceOf('Taste of the Wild', 'senior', 8)}`],
  ['qué croquetas hills tienen para piel sensible?', `Hills piel sensible 2 kg: ${priceOf('Hills', 'piel sensible', 2)}`],
  ['venden transportadoras para avion', 'Transportadora chica para avión: $890'],
  ['quiero una placa con el nombre de mi perro', 'Placa grabada con nombre: $150'],
  ['tienen rascadores', 'Rascador de 3 niveles: $1,480'],
  ['cuánto cuesta esterilizar a mi perrita', 'Esterilización de perra hasta 10 kg: $2,400'],
  ['cuanto cobran por castrar un gato', 'Castración de gato: $1,300'],
  ['hacen limpieza de dientes?', 'Limpieza dental con ultrasonido: $1,900'],
  ['en cuanto sale bañar a un perro grande', 'Baño y corte raza grande: $550'],
  ['pueden cuidar a mi perro el fin de semana? me voy de viaje y necesito hospedarlo', 'Hospedaje por noche: $380'],
  ['van a mi casa a ver al perro? consultas a domicilio', 'Consulta a domicilio: $850'],
  ['necesito agendar cita o llego directo', 'Para consulta sí, con un día de anticipación'],
  ['aceptan meses sin intereses?', '3 y 6 meses sin intereses'],
  ['hacen envíos a Monterrey?', 'por paquetería a todo México'],
  ['me pueden facturar?', 'factura el mismo día'],
  ['que llevo la primera vez que vaya', 'Tu cartilla de vacunación'],
  ['atienden conejitos?', 'perros, gatos y conejos'],
  ['mi perro puede comer antes de la operación?', '12 horas sin alimento'],
  ['tienen estacionamiento?', 'cochera propia para 8 autos'],
  ['a qué hora abren los sábados', 'Sábado de 10:00 a 15:00'],
  ['hasta que hora están hoy', 'Lunes a viernes de 9:00 a 19:00'],
  ['dónde están ubicados?', 'División del Norte 2450'],
  ['me pasas la dirección', 'División del Norte 2450'],
  ['cómo llego en metro', 'metro Portales'],
  ['puedo regresar un producto si no le queda?', '15 días naturales con ticket'],
  ['si cancelo mi cita me cobran algo', 'avisa con 24 horas'],
  ['cuánto hay que dejar de anticipo para la cirugía', '50% al agendar'],
  ['es una emergencia, mi gato se cayó, a donde marco', 'Urgencias las 24 horas al 55 4321 8765'],
];
