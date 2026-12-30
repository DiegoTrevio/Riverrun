/**
 * Un negocio de contratación de personal: lo verdadero sale y lo falso no. Una vacante mal contestada (el sueldo de otra,
 * un «ya quedaste», un requisito que sí se pide) hace que alguien viaje, renuncie o entregue sus papeles por nada.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unbackedStatements } from '../src/engine/unbacked.js';
import { unsupportedClaims } from '../src/engine/claims.js';
import { FactCorpus } from '../src/engine/text.js';
import { selectKnowledge } from '../src/engine/knowledge-search.js';
import { sourceItems } from '../src/templates/source-items.js';
import { businessTemplate } from '../src/templates/business.js';
import type { KnowledgeItem } from '../src/types.js';
import { AGENCY, FALSE_REPLIES, TRUE_REPLIES } from './hiring-fixtures.js';

const blocked = (reply: string, sources = AGENCY, extra: object = {}) => [
  ...new FactCorpus(sources).unverified(reply, new FactCorpus(sources), new FactCorpus([])),
  ...unsupportedClaims(reply, sources),
  ...unbackedStatements(reply, sources, extra),
];
const pass = (list: string[], sources = AGENCY, extra: object = {}) => { for (const x of list) assert.deepEqual(blocked(x, sources, extra), [], `debía pasar: ${x}`); };
const stop = (list: string[], sources = AGENCY, extra: object = {}) => { for (const x of list) assert.notDeepEqual(blocked(x, sources, extra), [], `debía frenarse: ${x}`); };

for (const reply of TRUE_REPLIES) test(`sale: ${reply.replace(/\n/g, ' / ')}`, () => pass([reply]));
for (const reply of FALSE_REPLIES) test(`no sale: ${reply.replace(/\n/g, ' / ')}`, () => stop([reply]));

test('las reglas del giro de reclutamiento no respaldan lo falso ni frenan lo verdadero', () => {
  // Las reglas nombran «embarazo», «documentos» o «dinero» sin decir que el negocio los pida.
  const sources = [...AGENCY, ...businessTemplate('reclutamiento').custom_rules];
  pass(TRUE_REPLIES, sources);
  stop(FALSE_REPLIES, sources);
  pass(['La vacante de operador de montacargas ya está cubierta, pero tenemos abierta la de ayudante general en Apodaca.', 'No puedo confirmarle si fue aceptado; eso lo decide el reclutador.', 'Por favor no envíe INE ni CURP por este chat; el reclutador se los pedirá.'], sources);
  // Si otra parte de la información sí dice que se hace, no es una contradicción.
  pass(['Hacemos prueba de embarazo.'], ['No hacemos prueba de embarazo en consultorio.', 'Hacemos prueba de embarazo en laboratorio.']);
  // Una variante «X sin Y» no dice que el negocio no haga «X y Y».
  pass(['Hacemos instalación de minisplit.'], ['Instalación: $900.', 'Venta de minisplit.', 'Minisplit sin instalación: $7,000.']);
  pass(['Manejamos paquetes de fotos y video.'], ['Paquete de fotos: $2,000.', 'Video: $3,000.', 'Paquete de fotos sin video: $1,800.']);
  pass(['Manejamos hamburguesas y queso.'], ['Hamburguesa sencilla: $70.', 'Queso extra: $10.', 'Hamburguesa sin queso: $65.']);
  pass(['Hacemos prueba de manejo.'], ['No hacemos prueba de embarazo.', 'Hacemos prueba de manejo.', 'No descartes a nadie por embarazo.']);
});

test('«prohibido», «sin» y «libre de» niegan, también en una lista bajo su título', () => {
  const pets = ['Prohibido mascotas.', 'Sin mascotas.', 'Prohibida la entrada con mascotas.', 'Espacio libre de mascotas.', 'Prohibido:\n- Mascotas\n- Fumar', 'No se permite:\n• Mascotas\n• Alimentos'];
  for (const note of pets) {
    stop(['Sí aceptamos mascotas.', 'Puedes traer a tu perro.'], [note]);
    pass(['No aceptamos mascotas.'], [note]);
  }
  pass(['Aceptamos mascotas.'], ['Aceptamos mascotas sin costo.']);
  pass(['Aceptamos tarjeta.'], ['No se permite:\n- Fumar\n\nPagos\nAceptamos tarjeta.']);
  pass(['Contamos con envío.'], ['Sin costo de envío en Monterrey.']);
  pass(['Aceptamos anticipo.'], ['No se agenda sin anticipo.']);
  stop(['El paquete incluye bebidas.'], ['Paquete básico sin bebidas.']);
  pass(['El paquete completo incluye bebidas.'], ['Paquete básico sin bebidas. Paquete completo con bebidas.']);
});

test('«solo efectivo» respalda que no se acepta otra forma de pago, y nada más', () => {
  pass(['No aceptamos tarjeta, solo efectivo.', 'No aceptamos transferencia.'], ['Solo efectivo.']);
  pass(['No aceptamos tarjeta.'], ['Únicamente recibimos pagos en efectivo.']);
  stop(['No aceptamos tarjeta.'], ['10% de descuento solo pagando en efectivo.']);
  stop(['No aceptamos tarjeta.'], ['Solo efectivo a domicilio. En sucursal aceptamos tarjeta.']);
  stop(['No tenemos alberca.'], ['Solo efectivo.']);
  stop(['Aceptamos tarjeta.'], ['Solo efectivo.']);
});

test('el precio de un producto no se le pone a otro', () => {
  const list = ['Productos\nProducto | Chico | Grande\nArrachera | $340 | $520\nCerveza artesanal | $60 | $90\nRefresco de cola | $120 | $180'];
  stop(['La arrachera cuesta $60.', 'La cerveza artesanal grande cuesta $180.'], list);
  pass(['La arrachera cuesta $340 y la cerveza artesanal $60.', 'La cerveza cuesta $60 la chica y $90 la grande.', 'La arrachera cuesta $340, más que el refresco de $120.', 'Tenemos opciones desde $60.'], list);
  // Una cuenta puede coincidir con el precio de otro producto.
  pass(['Dos cervezas de $60 son $120 en total.'], list, { customer: ['dos cervezas'] });
  // Si el monto también está fuera de la lista, no se puede decir que sea de otro.
  assert.deepEqual(unbackedStatements('La arrachera cuesta $60.', [...list, 'Los martes la arrachera a $60.']), []);
});

test('una vacante sin estatus no se da por disponible; bajo «Vacantes disponibles» sí', () => {
  const row = (extra = '') => `Puesto: Soldador · Zona: Escobedo · Sueldo: $3,900 semanales${extra}`;
  stop(['La vacante de soldador está disponible.'], [`Vacantes\n${row()}`]);
  pass(['La vacante de soldador está disponible.', 'Sigue abierta la vacante de soldador.'], [`Vacantes disponibles\n${row()}`]);
  pass(['La vacante de soldador está disponible.'], [`Vacantes\n${row(' · Vacantes: 3')}`]);
  stop(['La vacante de soldador está disponible.'], [`Vacantes disponibles\n${row(' · Estatus: Cubierta')}`]);
  pass(['Sí, sigue disponible.'], AGENCY, { asked: '¿sigue la vacante de ayudante general?' });
  stop(['Sí, sigue disponible.'], AGENCY, { asked: '¿sigue la vacante de montacargas?' });
});

test('lo que una persona del equipo ya le dijo al candidato sí se puede repetir', () => {
  pass(['Ya quedaste contratado.'], [...AGENCY, 'Hola Ana, ya quedaste contratada.']);
});

test('decir que un requisito no se pide necesita que el negocio lo diga', () => {
  stop(['No necesitas experiencia.'], ['Clases de manejo $500.']);
  pass(['No necesitas experiencia.', 'No pedimos experiencia.'], ['¿Piden experiencia?\nNo, nosotros te capacitamos.']);
  pass(['No necesitas experiencia.'], ['Clases para principiantes.']);
  pass(['Sin licencia vigente no puedes aplicar.'], ['Licencia vigente indispensable.']);
});

test('un renglón que dice «Garantía: Sin garantía» niega la garantía', () => {
  const tools = ['Producto: Taladro · Precio: $1,890 · Garantía: 6 meses\nProducto: Broca · Precio: $45 · Garantía: Sin garantía'];
  pass(['La broca no tiene garantía.', 'El taladro tiene garantía de 6 meses.'], tools);
});

test('con 200 vacantes, encuentra la que pide el candidato con sus palabras', () => {
  const jobs = ['Ayudante general', 'Soldador', 'Chofer repartidor', 'Cajera', 'Almacenista', 'Enfermera', 'Recepcionista', 'Auxiliar contable', 'Guardia de seguridad', 'Cocinero'];
  const zones = ['Apodaca', 'Guadalupe', 'Escobedo', 'San Pedro', 'Santa Catarina', 'San Nicolás', 'García', 'Juárez', 'Cadereyta', 'Monterrey centro'];
  const catalog = jobs.flatMap((job, i) => zones.flatMap((zone, j) => ['Matutino', 'Nocturno'].map((shift, k) =>
    `Vacante: ${job} · Zona: ${zone} · Sueldo: $${(1800 + i * 210 + j * 35 + k * 300).toLocaleString('en-US')} semanales · Turno: ${shift} · Requisitos: ${i % 2 ? 'Preparatoria terminada, un año de experiencia comprobable en el puesto' : 'Secundaria terminada, disponibilidad de horario'} · Estatus: Abierta`))).join('\n');
  const faq = '¿Cobran por postularme?\nNo, es gratis.\n¿Qué papeles llevo?\nINE, CURP, NSS y comprobante de domicilio.\n¿Cada cuánto pagan?\nCada viernes por depósito.';
  const other = `${'Consejos para tu entrevista de trabajo: viste formal y llega temprano. '.repeat(160)}\nPrestaciones: IMSS desde el primer día, vales y comedor.\nPara postularte manda tu CV a este chat.`;
  const items = sourceItems({ catalog, faq, other }).map((x, i) => ({ ...x, id: `k${i}`, chatbot_id: 'b', active: true, sort_order: i, source_name: 'vacantes.xlsx' }) as unknown as KnowledgeItem);
  const questions: [string, string][] = [
    ['busco chamba de soldador en guadalupe', 'Soldador · Zona: Guadalupe'], ['hay jale de chofer por escobedo', 'Chofer repartidor · Zona: Escobedo'],
    ['cuánto pagan de cajera en san pedro', 'Cajera · Zona: San Pedro'], ['cuánto gana una enfermera en juarez de noche', 'Enfermera · Zona: Juárez'],
    ['cual es el salario de cocinero en cadereyta', 'Cocinero · Zona: Cadereyta'], ['empleo en garcía de almacen', 'Almacenista · Zona: García'],
    ['dan seguro social?', 'IMSS desde el primer día'], ['cómo aplico a la vacante', 'manda tu CV'], ['qué documentación piden', 'INE, CURP'], ['cada cuando pagan', 'Cada viernes'], ['me van a cobrar algo por el trabajo', 'No, es gratis'],
  ];
  for (const budget of [24_000, 8_000]) for (const [question, fact] of questions) {
    assert.ok(selectKnowledge(items, question, budget).some((k) => k.content.includes(fact)), `${budget}: «${question}» debía traer «${fact}»`);
  }
});

/* Casos de la revisión del código: otros giros que el cambio habría frenado de más, o inventos que habría dejado pasar. */

test('«no cobramos», «no necesitas» y los títulos con un «no» cualquiera no niegan lo que nombran', () => {
  const ok: [string, string][] = [
    ['No cobramos envío ni instalación.', 'Sí, hacemos instalación.'], ['No pedimos anticipo ni apartado para agendar.', 'Sí, manejamos apartado.'],
    ['No necesitas cita para limpieza ni blanqueamiento.', 'Hacemos blanqueamiento.'], ['No hay pedido mínimo ni costo en envíos.', 'Contamos con envíos.'],
    ['No cobramos envío en la zona centro ni en la colonia Roma y hacemos envíos a domicilio', 'Hacemos envíos a domicilio.'],
    ['Menú libre de gluten:\n- Brownies\n- Pan de almendra', 'Tenemos brownies.'], ['No te pierdas lo que ofrecemos:\n- Cortes\n- Tintes', 'Manejamos cortes.'], ['Si no traes efectivo:\n- Aceptamos tarjeta', 'Aceptamos tarjeta.'],
    ['Sin reservación aceptamos mascotas.', 'Sí, aceptamos mascotas.'], ['Sin penalización puedes cancelar tu cita.', 'Puedes cancelar tu cita.'],
    ['No está permitido usar la alberca sin gorra.', 'Puedes usar la alberca.'], ['Se prohíbe el ingreso de perros sin correa; con correa son bienvenidos.', 'Puedes traer a tu perro.'],
    ['No necesitas cita, ni traer comprobantes.', 'No necesitas traer comprobantes.'], ['Ven sin cita ni estudios.', 'No necesitas traer estudios.'],
  ];
  for (const [business, reply] of ok) assert.deepEqual(unbackedStatements(reply, [business]), [], reply);
});

test('«libre de humo» en la respuesta no la vuelve negativa', () => {
  assert.deepEqual(unbackedStatements('Aceptamos mascotas en nuestra terraza libre de humo.', ['Aceptamos mascotas en la terraza libre de humo.']), []);
  assert.deepEqual(unbackedStatements('Sí, hay pan libre de gluten disponible.', ['Pan libre de gluten · $50 · disponible']), []);
  stop(['Sí, puedes traer a tu perro a nuestro jardín libre de humo.'], ['No se permiten perros. Jardín libre de humo.']);
  stop(['Tenemos disponible pan libre de gluten.'], ['Pan libre de gluten · $50 · agotado']);
});

test('una plaza cerrada, un anticipo cubierto o un trabajo garantizado no hablan de vacantes', () => {
  const ok: [string, string][] = [
    ['Local en Plaza Sol. Horario: lunes a sábado.', 'Nuestro local de Plaza Sol está cerrado los domingos.'], ['Horario: martes a domingo.', 'El puesto está cerrado los lunes.'],
    ['Se pide anticipo de $200.', 'Tu anticipo ya se cubrió.'], ['Damos garantía de 6 meses.', 'Garantizamos el trabajo por 6 meses.'],
  ];
  for (const [business, reply] of ok) assert.deepEqual(unbackedStatements(reply, [business]), [], reply);
});

test('en una lista, la existencia se busca por el nombre y no por los adjetivos', () => {
  const homes = ['Casa Roble · 3 recámaras · Disponible\nCasa Encino · jardín amplio · Vendida'];
  assert.deepEqual(unbackedStatements('La Casa Roble con jardín amplio sigue disponible.', homes), []);
  assert.notDeepEqual(unbackedStatements('La Casa Encino sigue disponible.', homes), []);
  assert.deepEqual(unbackedStatements('El Zapato Luna sigue disponible.', ['Zapato Luna\nNegro · 24 · disponible']), []);
});

test('una forma de pago solo para una parte no dice cómo se paga lo demás', () => {
  for (const note of ['Las propinas son solo en efectivo.', 'Los martes solo efectivo.', 'El depósito de garantía es solo en efectivo.', 'Solo en efectivo el pago del estacionamiento.']) assert.notDeepEqual(unbackedStatements('No aceptamos tarjeta.', [note]), [], note);
  for (const note of ['Pago con tarjeta solo en sucursal.', 'Tarjeta solo en compras mayores a $100.']) assert.deepEqual(unbackedStatements('A domicilio no aceptamos tarjeta.', [note]), [], note);
  stop(['No aceptamos efectivo.'], ['Solo efectivo.']);
});

test('una medida no es un turno', () => {
  for (const note of ['Lona impresa 8x12 metros $900', 'Foto 8 x 24', 'Tabla 24x48 cm']) stop(['Entregamos en 12 horas.'], [note]);
});

test('un renglón enorme sin puntuación no detiene la revisión', () => {
  const started = Date.now();
  for (const text of ['sin mascotas ', 'no terraza ', 'no a ', 'no manejamos a ni ', 'sin ni ']) unbackedStatements('Aceptamos mascotas en la terraza y no pedimos experiencia.', [text.repeat(5_000)]);
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`);
});
