/** Menú principal en apartados: lo conversacional y la publicidad separados, sin cambiar quién ve cada entrada. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { navSections } from '../public/js/nav-sections.js';

const keys = (sections: ReturnType<typeof navSections>) =>
  Object.fromEntries(sections.map((s) => [s.title, s.entries.map((e) => e[0])]));

test('un administrador con todo activo ve los tres apartados, con la publicidad aparte', () => {
  const meta = { zernio_enabled: true, creative_enabled: true, receivables_enabled: true };
  assert.deepEqual(keys(navSections(meta, { admin: true, superadmin: false })), {
    'Conversaciones y ventas': ['agentes', 'conversations', 'contacts', 'comentarios', 'agenda', 'pipeline', 'cotizaciones', 'cobros', 'automation'],
    Publicidad: ['campanas', 'anuncios', 'contenido', 'publicidad', 'publicaciones'],
    General: ['conexiones', 'panorama', 'equipo', 'actividad', 'estadisticas'],
  });
});

test('la cuenta maestra ve el apartado de Publicidad aunque el servidor aún no tenga Zernio ni el motor', () => {
  const sections = keys(navSections({ zernio_enabled: false, creative_enabled: false }, { admin: true, superadmin: true }));
  assert.deepEqual(sections.Publicidad, ['campanas', 'anuncios', 'contenido', 'publicidad']);
  assert.ok(!sections['Conversaciones y ventas'].includes('comentarios'));
  assert.ok(!sections['Conversaciones y ventas'].includes('cobros'));
});

test('solo la cuenta maestra ve «Clientes», y va primero', () => {
  const meta = { zernio_enabled: true, creative_enabled: true, receivables_enabled: true };
  const [first] = navSections(meta, { admin: true, superadmin: true });
  assert.deepEqual([first.title, first.entries.map((e) => e[1])], ['Cuenta maestra', ['#/clientes']]);
  for (const admin of [true, false]) {
    assert.ok(!navSections(meta, { admin, superadmin: false }).flatMap((s) => s.entries).some((e) => e[0] === 'clientes'));
  }
});

test('quien no es administrador no ve el apartado de Publicidad ni el general', () => {
  const sections = navSections({ zernio_enabled: true, creative_enabled: true }, { admin: false, superadmin: false });
  assert.deepEqual(keys(sections), { 'Conversaciones y ventas': ['conversations', 'contacts', 'comentarios', 'agenda', 'pipeline'] });
});

test('cada entrada lleva su ruta, ícono y nombre, y ninguna se repite', () => {
  const meta = { zernio_enabled: true, creative_enabled: true, receivables_enabled: true };
  const all = navSections(meta, { admin: true, superadmin: true }).flatMap((s) => s.entries);
  assert.equal(new Set(all.map((e) => e[0])).size, all.length);
  for (const [key, href, iconName, label] of all) {
    assert.equal(href, `#/${key}`);
    assert.ok(iconName && label);
  }
});
