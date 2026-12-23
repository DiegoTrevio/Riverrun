/** Revisión de textos de redes: espacios por llenar, adornos de formato, promesas sin respaldo y fechas dichas. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanPost, openingOf, placeholderIn, spokenDates, unbackedPromises } from '../src/social/text-checks.js';

test('reconoce los espacios sin llenar y deja pasar los corchetes normales', () => {
  for (const x of ['Reserva en [enlace]', 'Desde {{precio}} al mes', 'Llama al [tu teléfono]', 'Visita [Your website]', 'Hola [nombre del cliente]', '[Inserta enlace aquí]']) assert.ok(placeholderIn(x), x);
  for (const x of ['Video nuevo [link en bio]', '[NUEVO] Ya abrimos', 'Reserva hoy en nuestra página', 'Precio: $850', '[Sorteo]']) assert.equal(placeholderIn(x), null, x);
});

test('quita negritas, títulos y el número de la publicación sin tocar las etiquetas', () => {
  assert.equal(cleanPost('**Publicación 3:** **Ven** hoy\n\n#Spa #Relax'), 'Ven hoy\n\n#Spa #Relax');
  assert.equal(cleanPost('## Título\nTexto con [liga](https://a.mx/b)'), 'Título\nTexto con liga: https://a.mx/b');
  assert.equal(cleanPost('Post 2 - Hola'), 'Hola');
  assert.equal(cleanPost('Publicamos 3 ideas: descansa'), 'Publicamos 3 ideas: descansa');
  assert.equal(openingOf('¡Ven hoy mismo! Te esperamos'), openingOf('ven hoy mismo.\nOtra cosa'));
  assert.notEqual(openingOf('¡Hola! Hoy toca descansar'), openingOf('¡Hola! Conoce a tu terapeuta'), 'un saludo igual no las hace repetidas');
  assert.notEqual(openingOf('🌮🌮\nTacos de la casa'), openingOf('🌮🌮\nPide a domicilio hoy'));
});

test('testimonios, garantías, escasez y reconocimientos sin respaldo se señalan; con respaldo, no', () => {
  for (const x of ['«Fue increíble de verdad», dice Ana', '«Volví a dormir bien» cuenta Luis', 'Satisfacción garantizada', 'Quedan 5 lugares', 'Terapeutas certificados', 'El mejor spa de Monterrey. Somos el mejor de Monterrey', 'Con 10 años de experiencia', 'Te devolvemos tu dinero']) assert.equal(unbackedPromises(x, ['Masajes']).length, 1, x);
  for (const x of ['El mejor momento de tu día', 'Lo mejor de la semana eres tú', 'Últimos días de diciembre', 'Un masaje para soltar la espalda', '¿Cuál es tu «momento de paz»? Cuéntanos', 'Nuestro «paquete familiar» cuenta con 4 piezas']) assert.deepEqual(unbackedPromises(x, ['Masajes']), [], x);
  assert.deepEqual(unbackedPromises('Satisfacción garantizada', ['Garantía de 30 días']), []);
});

test('una fecha se reconoce como la escribe la gente', () => {
  const said = spokenDates('2027-01-05');
  for (const x of ['5 de enero de 2027', 'January 5, 2027', '05/01/2027', '5/1']) assert.ok(said.includes(x), x);
});
