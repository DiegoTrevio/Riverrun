/**
 * Apartados del menú principal: lo conversacional y la publicidad van separados, cada uno con su título, y al final lo
 * general. Solo decide qué entradas salen y en qué apartado; quién ve cada una sigue las mismas reglas de antes.
 * Sin DOM, para probarlo con node:test.
 */
import { setupMenu } from './module-setup.js';

/** Entradas del menú: [clave, ruta, ícono, nombre]. */
const ENTRY = {
  clientes: ['clientes', '#/clientes', 'briefcase', 'Clientes'],
  agentes: ['agentes', '#/agentes', 'bot', 'Agentes'],
  conversations: ['conversations', '#/conversations', 'chat', 'Conversaciones'],
  contacts: ['contacts', '#/contacts', 'contacts', 'Contactos'],
  comentarios: ['comentarios', '#/comentarios', 'comments', 'Comentarios'],
  agenda: ['agenda', '#/agenda', 'calendar', 'Calendarios'],
  pipeline: ['pipeline', '#/pipeline', 'pipeline', 'Oportunidades'],
  cotizaciones: ['cotizaciones', '#/cotizaciones', 'quote', 'Cotizaciones'],
  cobros: ['cobros', '#/cobros', 'card', 'Cobros'],
  automation: ['automation', '#/automation', 'zap', 'Automatización'],
  campanas: ['campanas', '#/campanas', 'send', 'Campañas'],
  anuncios: ['anuncios', '#/anuncios', 'chart', 'Anuncios'],
  contenido: ['contenido', '#/contenido', 'image', 'Contenido'],
  publicidad: ['publicidad', '#/publicidad', 'video', 'Publicidad'],
  publicaciones: ['publicaciones', '#/publicaciones', 'megaphone', 'Publicaciones'],
  conexiones: ['conexiones', '#/conexiones', 'plug', 'Conexiones'],
  panorama: ['panorama', '#/panorama', 'layers', 'Panorama'],
  equipo: ['equipo', '#/equipo', 'team', 'Equipo'],
  actividad: ['actividad', '#/actividad', 'clock', 'Actividad'],
  estadisticas: ['estadisticas', '#/estadisticas', 'chart', 'Reportes'],
};

/**
 * Apartados con sus entradas visibles: `[{ title, entries: [[clave, ruta, ícono, nombre], …] }]`.
 * Un apartado sin entradas no sale (por ejemplo, Publicidad para quien no es administrador).
 */
export function navSections(meta, { admin, superadmin }) {
  const mods = setupMenu(meta, { admin, superadmin });
  const zernio = !!meta?.zernio_enabled;
  const show = (key, visible) => (visible ? ENTRY[key] : null);
  const sections = [
    // La cuenta maestra: todos sus clientes en una pantalla, antes de lo de cada perfil.
    ['Cuenta maestra', [show('clientes', superadmin)]],
    ['Conversaciones y ventas', [
      show('agentes', admin),
      show('conversations', true),
      show('contacts', true),
      show('comentarios', zernio),
      show('agenda', true),
      show('pipeline', true),
      show('cotizaciones', admin),
      show('cobros', !!meta?.receivables_enabled),
      show('automation', admin),
    ]],
    ['Publicidad', [
      show('campanas', mods.campanas),
      show('anuncios', mods.anuncios),
      show('contenido', mods.contenido),
      show('publicidad', mods.publicidad),
      show('publicaciones', admin && zernio),
    ]],
    ['General', [
      show('conexiones', admin),
      show('panorama', admin),
      show('equipo', admin),
      show('actividad', admin),
      show('estadisticas', admin),
    ]],
  ];
  return sections
    .map(([title, entries]) => ({ title, entries: entries.filter(Boolean) }))
    .filter((s) => s.entries.length);
}
