/**
 * Lo que la respuesta afirma o niega sin que el negocio lo haya dicho: existencia, políticas, promesas, plazos y días
 * de apertura. Cada caso inventado de abajo pasaba la revisión antes; los legítimos deben seguir pasando.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unbackedStatements } from '../src/engine/unbacked.js';

const HOTEL = [
  'Tarifas\nHabitación doble $1,200 por noche. Suite $2,500 por noche.',
  'Servicios\nAlberca climatizada de 8 a 20. Desayuno incluido. Estacionamiento gratis.',
  'Políticas\nNo aceptamos mascotas. No contamos con gimnasio. No hay reembolsos. Reserva con 50% de anticipo.',
  'Pagos\nAceptamos tarjeta y transferencia.',
  'Lunes: 09:00 a 18:00\nMartes: 09:00 a 18:00\nMiércoles: 09:00 a 18:00\nJueves: 09:00 a 18:00\nViernes: 09:00 a 18:00\nSábado: cerrado\nDomingo: cerrado',
];
const flagged = (reply: string, sources = HOTEL, extra: object = {}) => unbackedStatements(reply, sources, extra).length > 0;
const allFlagged = (list: string[], sources = HOTEL, extra: object = {}) => {
  for (const x of list) assert.ok(flagged(x, sources, extra), `debía frenarse: ${x}`);
};
const allPass = (list: string[], sources = HOTEL, extra: object = {}) => {
  for (const x of list) assert.deepEqual(unbackedStatements(x, sources, extra), [], `debía pasar: ${x}`);
};

test('contradecir al negocio: afirmar lo que la información niega', () => {
  allFlagged(['Sí, aceptamos mascotas.', 'Claro, contamos con gimnasio.', 'Sí se permiten perros.', 'Puedes traer a tu perro sin problema.', 'Te devolvemos el dinero si cancelas.', 'Hacemos reembolsos.']);
  allPass(['No aceptamos mascotas.', 'No contamos con gimnasio, pero sí alberca.', 'No hacemos reembolsos.', 'Contamos con alberca climatizada.']);
});

test('negar lo que la información no menciona también es inventar', () => {
  allFlagged(['No tenemos spa.', 'No aceptamos efectivo.', 'Por ahora no contamos con salón de eventos.', "We don't have a spa."]);
  allPass([
    'No tengo confirmado si hay spa; lo reviso con el equipo.', 'No tenemos ese dato confirmado.', 'No tengo información sobre el spa.',
    'No hay problema, con gusto.', 'No hay de qué.', 'No tenemos registrada esa información.', 'No manejamos esa información por aquí.', 'No hay prisa.',
  ]);
});

test('existencia y disponibilidad: solo si el negocio lo dice', () => {
  allFlagged(['Sí, tu habitación está disponible.', 'Sí hay disponibilidad para el sábado.', 'Tenemos disponibilidad ese fin de semana.', 'Nos quedan 4 habitaciones.', 'Todavía quedan lugares.', 'Está en existencia.', 'Lo tenemos en stock.', 'Esa suite ya está agotada.', 'No hay disponibilidad para esa fecha.', 'Yes, it is in stock.']);
  allPass(['¿Quieres que revise la disponibilidad con el equipo?', 'No tengo confirmada la disponibilidad, pero la reviso con el equipo.', 'Estas son las opciones disponibles: doble y suite.', 'El equipo te confirma si hay disponibilidad.', 'Reviso si está disponible y te aviso.']);
  const shop = ['Zapato Luna\nTallas disponibles: 23, 24 y 25. Color negro.', 'Bolsa Sol\nAgotada hasta nuevo aviso.'];
  allPass(['Sí, está disponible en talla 24.', 'La bolsa Sol está agotada.'], shop);
  allFlagged(['La bolsa Sol está disponible.', 'La mochila está disponible.'], shop);
});

test('con agenda, los horarios libres respaldan la disponibilidad', () => {
  const agenda = ['## Agenda\n- ID `s1` | Consulta (cita, 60 min)\n  Horarios disponibles: `2026-12-30T10:00` (miércoles 30 a las 10:00)'];
  allPass(['Sí hay disponibilidad el miércoles a las 10:00.', 'No hay disponibilidad ese día.', 'La consulta dura 1 hora.'], agenda, { agenda: true });
});

test('apartados y citas: solo se dan por hechos si de verdad quedaron', () => {
  const list = ['Tu reserva quedó confirmada.', 'Ya quedó tu cita agendada.', 'Te aparto la habitación.', 'Listo, ya quedaste agendado.', 'Your appointment is confirmed.'];
  allFlagged(list);
  allPass(list, HOTEL, { booked: true });
  allPass(['Tu reserva aún no está confirmada.', 'El equipo confirma tu reserva.', 'Tu solicitud quedó registrada; el equipo la confirma.', 'Para apartar tu lugar necesito tu nombre.']);
});

test('descuentos y precios especiales sin cifra', () => {
  allFlagged(['Te hago un descuento especial.', 'Te puedo mejorar el precio.', 'Te doy un precio especial.', 'Podemos hacerte una rebaja.']);
  allPass(['Te doy el precio de la suite: $2,500.', 'No tengo confirmado si hay descuentos.']);
  allPass(['Te damos un descuento por pagar en efectivo.'], ['Descuento del 10% pagando en efectivo.']);
  allFlagged(['Te hago un descuento.'], ['No ofrezcas descuentos.']);
  allPass(['No manejamos descuentos.'], ['No ofrezcas descuentos.']);
});

test('políticas de pago, factura, cancelación, garantía e impuestos', () => {
  allFlagged(['Puedes pagar en efectivo.', 'Se puede pagar a meses sin intereses.', 'Aceptamos PayPal.', 'Puedes pagar contra entrega.', 'Sí, facturamos.', 'Con gusto te damos factura.', 'Puedes cancelar sin problema.', 'La cancelación es gratuita.', 'Tiene garantía.', 'Te garantizamos el resultado.', 'El precio incluye IVA.', 'Hacemos envíos a todo el país.', 'Somos distribuidores autorizados.', 'Es seguro para embarazadas.']);
  allPass(['Puedes pagar con tarjeta o transferencia.', 'Puedes pagar con tarjeta de crédito.', '¿Necesitas factura?', 'Si necesitas factura, el equipo te ayuda.']);
  allPass(['Sí, facturamos.', 'Tiene garantía de 6 meses.', 'El precio incluye IVA.', 'Puedes cancelar 24 horas antes.', 'Puedes cancelar un día antes.', 'Hacemos envíos a todo México.'],
    ['Emitimos factura. Garantía de 6 meses. Precios con IVA incluido. Cancelaciones con 24 horas de anticipación. Envíos a todo México.']);
});

test('IVA: decir que no está incluido es verdad si el negocio cobra más IVA, y decir que sí lo está sigue siendo inventado', () => {
  for (const note of ['Precios más IVA.', 'Precios + IVA.', 'Precios sin IVA.', 'Los precios no incluyen IVA.', 'IVA no incluido.', 'Todo es más el IVA.']) {
    allPass(['Nuestros precios no incluyen IVA.', 'Ese precio no incluye IVA.'], [`Arrachera $340. ${note}`]);
    allFlagged(['Nuestros precios incluyen IVA.'], [`Arrachera $340. ${note}`]);
  }
  allPass(["Our prices don't include tax."], ['Prices plus tax.']);
  for (const note of ['Precios con IVA incluido.', 'Facturamos con IVA.', 'Arrachera deliciosa.', '¿Los precios son más IVA?\nNo, ya van con IVA incluido.', '¿Manejan precios sin IVA?\nNo, todos lo incluyen.', 'Precios con IVA incluido, sin impuestos adicionales.', 'Ya no cobramos más IVA, va incluido.', 'Precios con IVA. Envío sin IVA.', 'El envío no paga más impuestos. Precios con IVA incluido.']) allFlagged(['Nuestros precios no incluyen IVA.'], [note]);
});

test('plazos: el número y su unidad deben venir del negocio o del cliente', () => {
  allFlagged(['Te llega en 5 días.', 'El envío tarda dos días.', 'La garantía es de 3 meses.', 'Tenemos más de 20 años de experiencia.', 'Te contestan en 10 minutos.', 'It ships in 3 days.']);
  allPass(['Llega en 3 a 5 días hábiles.', 'Tarda unos 5 días.', 'Dura hora y media.', 'Dura 90 minutos.', 'La garantía es por un año.'], ['Entrega de 3 a 5 días hábiles. La sesión dura 1 hora y media. Garantía de 12 meses.']);
  allPass(['Entonces serían 4 días.', 'Tu hijo de 5 años puede venir.'], HOTEL, { customer: ['del 10 al 14, viene mi hijo de 5 años'] });
  allPass(['¡Que tengas un día excelente!', 'Abrimos los 5 días de la semana.']);
});

test('días de apertura: no abre un día que el horario no dice', () => {
  allFlagged(['Sí, abrimos los domingos.', 'Los sábados abrimos normal.', 'Atendemos todos los días.', 'We are open on Sundays.']);
  allPass(['Los sábados y domingos está cerrado.', 'Abrimos de lunes a viernes.', 'Abrimos los martes.', 'No abrimos los domingos.', 'El domingo no abrimos, pero el lunes sí.', 'Atendemos de lunes a viernes; sábado y domingo cerramos.']);
  const text = ['Horario: lunes a sábado de 10 a 20 h. Domingos cerrado.'];
  allPass(['Sí, abrimos los sábados.', 'Abrimos de lunes a sábado.'], text);
  allFlagged(['Abrimos los domingos.', 'Abrimos toda la semana.'], text);
  allPass(['Abrimos todos los días.', 'Sí, abrimos el domingo.'], ['Abierto todos los días de 8 a 22.']);
  allFlagged(['Sí, abrimos los domingos.'], ['Vendemos pan.']);
});

test('tiempos de contacto inventados y cercanía', () => {
  allFlagged(['Un asesor te contacta hoy mismo.', 'Alguien del equipo te llama en unos minutos.', 'Estamos a unas cuadras de la playa.', 'Estamos cerca de la playa.']);
  allPass(['Un asesor te contactará.', 'El equipo lo revisa y te confirma.']);
  allPass(['Estamos cerca de la playa.'], ['Ubicados a dos cuadras de la playa.']);
});

test('preguntas frecuentes: la respuesta decide, aunque el tema solo esté en la pregunta', () => {
  allPass(['No aceptamos perros.', 'No tenemos spa.'], ['¿Aceptan perros?\nNo, por el momento.', '¿Tienen spa?\nNo.']);
  allFlagged(['Sí aceptamos perros.'], ['¿Aceptan perros?\nNo, por el momento.']);
  allPass(['Sí aceptamos perros.', 'Puedes pagar en efectivo.'], ['¿Aceptan perros?\nSí, pequeños.', '¿Puedo pagar en efectivo?\nClaro.']);
  allFlagged(['Sí, facturamos.'], ['¿Necesitas factura?'], );
});

test('una pregunta, una condición o avisar que se confirma no son afirmaciones', () => {
  allPass(['¿Buscas algo con garantía?', 'Si tienen disponibilidad, el equipo te avisa.', 'Déjame confirmar con el equipo si aceptan efectivo.', 'Hola, ¿en qué te ayudo?', 'Con gusto te ayudo a reservar. ¿Qué día llegas?', '']);
});

/* Casos de la revisión del código: formas reales de escribir que se frenaban de más, o que dejaban pasar un invento. */

test('un «no» de cortesía o de cobro no niega el tema', () => {
  const free = ['No hay cargo extra por traer a tu mascota.'];
  allPass(['Sí aceptamos mascotas.', 'Puedes traer a tu perro.'], free);
  allFlagged(['No aceptamos mascotas.'], free);
  const faq = ['¿Puedo llevar a mi perro?\nNo hay problema, son bienvenidos.'];
  allPass(['Sí, puedes traer a tu perro.'], faq);
  allFlagged(['No aceptamos mascotas.'], faq);
});

test('horarios como los escribe la gente: abreviados, con excepciones y con «h»', () => {
  allPass(['Sí, abrimos los sábados.'], ['Horario\nLun-Sáb 10:00-19:00. Dom cerrado.']);
  allFlagged(['Sí, abrimos los domingos.'], ['Horario\nLun-Sáb 10:00-19:00. Dom cerrado.']);
  allPass(['Sí, abrimos los lunes.'], ['Horario: L-V 9-18']);
  allPass(['Sí, abrimos los lunes.'], ['Lun a Vie 9am-6pm']);
  allPass(['Sí, abrimos los lunes.'], ['Atendemos de lunes a viernes de 9 a 6, no abrimos fines de semana.']);
  allPass(['Sí, abrimos los domingos.'], ['Abrimos de lunes a domingo de 9 a 9, no cerramos a mediodía.']);
  const tacos = ['Martes a domingo de 18:00 a 01:00. Lunes cerrado.'];
  allPass(['Abrimos todos los días excepto lunes.', 'Salvo los lunes, abrimos diario.'], tacos);
  allFlagged(['Sí, abrimos los lunes.'], ['Abierto todos los días excepto lunes, de 1 a 10.']);
  allPass(['Atendemos de 9 a 18 h.', 'Atendemos de 9:00 a 18:00 hrs.', 'Nuestro horario es de 9 a 18 horas.', 'Cerramos a las 18 h.'], ['Lunes a viernes de 9:00 a 18:00.']);
});

test('citas dadas por hechas con otras palabras, o de otro día', () => {
  const list = ['Perfecto, agendé tu cita.', 'Listo, cita confirmada.', '¡Reservación hecha!', 'Ya te anoté para el lunes.', 'He reservado tu habitación.', 'Ya aparté tu lugar.', "I've booked you for Monday."];
  allFlagged(list, ['Consulta $500.']);
  allPass(list, ['Consulta $500.'], { booked: true });
  allPass(['¿Quieres que te agende para el lunes?', 'El equipo te ayuda para que reserve tu lugar.', 'Anoté tu pedido. El equipo lo confirmará.'], ['Consulta $500.']);
  const agenda = ['## Agenda\nCitas del cliente (próximas):\n- ID `a1` | Consulta (cita) | lunes 4 de enero a las 10:00'];
  allPass(['Tu cita está confirmada para el lunes.', 'Tu cita ya está agendada.'], agenda, { agenda: true });
  allFlagged(['Tu cita está confirmada para el jueves.'], agenda, { agenda: true });
});

test('una instrucción para el agente nombra el tema, pero no lo respalda', () => {
  allFlagged(['Sí, facturamos.'], ['Si preguntan por factura, pásalos con un asesor.']);
  allFlagged(['Te hago un descuento.'], ['Si piden descuento, di que un asesor lo revisa.']);
  allFlagged(['Sí aceptamos mascotas.'], ['Cuando pregunten por mascotas, pide el tamaño.']);
  allFlagged(['Puedes pagar en efectivo.'], ['Pregunta si pagará en efectivo.']);
  allFlagged(['No tiene garantía.'], ['Nunca prometas garantía.']);
  allPass(['Aceptamos perros pequeños.'], ['Si preguntan por mascotas, di que se aceptan perros pequeños.']);
});

test('existencia: la de un producto no respalda la de otro', () => {
  const lot = ['Bolsa Sol. Disponible.', 'Camioneta CR-V 2021. Vendida.', 'Sedán Rio 2020.'];
  allFlagged(['La CR-V está disponible.', 'El Rio está disponible.'], lot);
  allFlagged(['Sí, está disponible.'], lot, { asked: '¿sigue disponible el Rio?' });
  allPass(['Sí, está disponible.'], lot, { asked: '¿tienen la bolsa Sol?' });
  allPass(['La CR-V ya no está disponible.', 'La CR-V ya está vendida.'], lot);
});

test('negar lo que queda fuera de una restricción o de la lista del negocio', () => {
  allPass(['No se aceptan mascotas grandes.', 'No aceptamos perros grandes.'], ['Se aceptan mascotas pequeñas.']);
  allPass(['No, no manejamos terminal.'], ['Solo efectivo y transferencia. No aceptamos tarjeta.']);
  allPass(['Solo manejamos preescolar y primaria; no contamos con secundaria.'], ['Niveles: preescolar y primaria.']);
});

test('plazos dentro de un rango, cotas y frecuencias', () => {
  allPass(['Llega en unos 40 minutos.', 'En menos de una hora lo tienes.', 'Te recomiendo ir 3 días a la semana.'], ['Tarda de 30 a 45 minutos.']);
  allFlagged(['Llega en 20 minutos.', 'Llega en menos de 10 minutos.'], ['Tarda de 30 a 45 minutos.']);
});

test('un rango de días cuenta para los días de en medio', () => {
  const hours = ['Horario\nLunes a viernes de 9:00 a 19:00. Sábado de 10:00 a 15:00. Domingo cerrado. Urgencias las 24 horas al 55 4321 8765.'];
  for (const reply of ['Sí, hoy martes abrimos de 9 a 7.', 'Mañana miércoles 30 de diciembre abrimos a las 9.', 'Abrimos los jueves.', 'Abrimos el sábado de 10 a 3.']) {
    assert.deepEqual(unbackedStatements(reply, hours), [], reply);
  }
  assert.deepEqual(unbackedStatements('Abrimos el domingo.', hours), ['«abrir en domingo»']);
});
