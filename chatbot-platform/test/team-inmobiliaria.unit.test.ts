/**
 * Sin base de datos: el giro inmobiliaria. La plantilla del agente que contesta (src/templates/business.ts), lo que
 * leen los agentes del equipo según el giro (src/team/verticals.ts) y las notas de la visita que agenda el agente
 * (bookingNotes en src/engine/engine.ts).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUSINESS_TYPES, businessTemplate, chatbotFromTemplate } from '../src/templates/business.js';
import { wizardDefaults } from '../src/templates/agent-builder.js';
import { verticalSection, VERTICALS } from '../src/team/verticals.js';
import { ROLES } from '../src/team/catalog.js';
import { bookingNotes } from '../src/engine/engine.js';

test('inmobiliaria: plantilla con visitas, datos de la búsqueda y reglas de no inventar ni prometer crédito', () => {
  assert.ok(BUSINESS_TYPES.some((t) => t.key === 'inmobiliaria'));
  assert.equal(BUSINESS_TYPES[BUSINESS_TYPES.length - 1].key, 'otro', '«otro» sigue al final: es el respaldo de businessTemplate');
  assert.equal(businessTemplate('no-existe').key, 'otro');

  const bot = chatbotFromTemplate({ business_type: 'inmobiliaria', company: 'Casas del Valle', assistant_name: 'Sofía', description: 'Casas en Monterrey' });
  assert.equal(bot.rules.booking_enabled, true, 'agenda visitas');
  assert.equal(bot.personality.formality, 'usted');
  assert.match(String(bot.flow.goal), /visita/i);
  const keys = bot.data_fields.map((f) => f.key);
  for (const k of ['operacion', 'zona', 'presupuesto', 'forma_pago', 'propiedad']) assert.ok(keys.includes(k), `pide ${k}`);
  const reglas = (bot.rules.custom_rules ?? []).join('\n');
  assert.match(reglas, /nunca inventes propiedades/i);
  assert.match(reglas, /crédito/);
  assert.match(reglas, /INE/);
  assert.match(reglas, /Trata igual/);

  const w = wizardDefaults('inmobiliaria');
  assert.equal(w.scope.role, 'book');
  assert.deepEqual(w.scope.collect, ['nombre', 'ciudad', 'presupuesto']);
});

test('giro: cada agente de IA lee lo propio de la inmobiliaria; sin giro con guía no se agrega nada', () => {
  assert.deepEqual(VERTICALS, ['inmobiliaria']);
  assert.equal(verticalSection('otro', 'campana'), '');
  assert.equal(verticalSection(undefined, 'campana'), '');
  assert.equal(verticalSection('', 'jefe'), '');

  const campana = verticalSection('inmobiliaria', 'campana');
  assert.match(campana, /^Giro del negocio: Inmobiliaria\./);
  assert.match(campana, /propiedad/);
  assert.match(campana, /En tu puesto:\n.*me interesa la casa/);
  assert.match(campana, /categoría especial de vivienda/);
  assert.match(verticalSection('inmobiliaria', 'revisor_marca'), /Discriminación/);
  assert.match(verticalSection('inmobiliaria', 'calidad_chats'), /agendar una visita/);

  // Los que trabajan con reglas fijas no tienen guía propia, pero la sección común sí sale (no les estorba).
  const vendedor = verticalSection('inmobiliaria', 'vendedor');
  assert.ok(vendedor && !vendedor.includes('En tu puesto'));
  for (const role of ROLES) assert.ok(verticalSection('inmobiliaria', role).startsWith('Giro del negocio'), role);
});

test('notas de la visita: lo que la persona ya dijo, sin nombre, teléfono ni correo', () => {
  const fields = [
    { key: 'nombre', label: 'Nombre', type: 'name' as const },
    { key: 'telefono', label: 'Teléfono', type: 'phone' as const },
    { key: 'correo', label: 'Correo', type: 'email' as const },
    { key: 'propiedad', label: 'Propiedad de interés', type: 'text' as const },
    { key: 'zona', label: 'Zona de interés', type: 'text' as const },
    { key: 'presupuesto', label: 'Presupuesto', type: 'text' as const },
    { key: 'zona', label: 'Zona (otra vez)', type: 'text' as const },
  ];
  const data = { nombre: 'Ana', telefono: '8111111111', correo: 'ana@correo.mx', propiedad: 'Casa en Cumbres', zona: '  Cumbres\n poniente ', presupuesto: '' };
  assert.equal(bookingNotes(fields, data), 'Propiedad de interés: Casa en Cumbres\nZona de interés: Cumbres poniente');
  assert.equal(bookingNotes(fields, {}), '');
  assert.equal(bookingNotes(fields, null), '');
  assert.ok(bookingNotes([{ key: 'x', label: 'X', type: 'text' }], { x: 'a'.repeat(500) }).length <= 1000);
});

test('inmobiliaria: el asistente de creación propone el servicio «Visita a propiedad» de 45 min; los demás siguen igual', async () => {
  const { buildAgent, WizardSchema } = await import('../src/templates/agent-builder.js');
  const w = (business_type: string) => WizardSchema.parse({
    company: { name: 'Casas del Valle', business_type, description: 'Casas y departamentos en Monterrey.', location: 'Monterrey' },
    scope: { role: 'book', collect: ['nombre'], collect_other: '', prices: 'yes', unknown: 'confirm', forbidden: '', handoff_extra: '' },
    style: { assistant_name: 'Sofía', formality: 'usted', tone: 'profesional', emojis: 'none', length: 'corta' },
    knowledge: { sections: { catalog: '', hours: '', location: '', faq: '', other: '' }, extra: '', sources: [] },
  });
  const casa = buildAgent(w('inmobiliaria')).service!;
  assert.equal(casa.name, 'Visita a propiedad');
  assert.equal(casa.duration_minutes, 45);
  const otro = buildAgent(w('salud')).service!;
  assert.equal(otro.name, 'Cita en Casas del Valle');
  assert.equal(otro.duration_minutes, 30);
});
