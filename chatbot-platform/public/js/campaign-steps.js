/**
 * Qué falta para hacer campañas y cuál es el siguiente paso, y los atajos de «Nueva campaña» (duración, fechas y redes
 * elegidas de entrada). Sin DOM, para probarlo con node:test.
 */
import { ZERNIO_STEP } from './module-setup.js';

/**
 * Pasos de un camino: `{ key, done, needed, title, hint, href, action }`. `needed`: sin él no se puede empezar; los
 * demás se recomiendan. `connect`: el botón conecta ahí mismo, sin pasar por otra pantalla.
 */
const zernioStep = (s, superadmin) => ({
  key: 'zernio', done: s.zernio, needed: true, title: 'Activar las redes en esta instalación',
  hint: superadmin ? ZERNIO_STEP : 'Pide al administrador de la plataforma que las active.',
  href: superadmin ? '#/conexiones' : '', action: superadmin ? 'Ir a Conexiones' : '',
});

/** Publicar en las redes: la IA escribe con la información del agente y sale en las redes conectadas. */
export function postSteps(s, { superadmin } = {}) {
  const agent = !s.agent.id
    ? { hint: 'La IA escribe tus publicaciones con la información y el estilo de tu agente.', href: '#/agentes/nuevo', action: 'Crear agente' }
    : { hint: 'Tu agente está en pausa. Enciéndelo para que la IA pueda escribir.', href: `#/bot/${s.agent.id}/instrucciones`, action: 'Encender agente' };
  return [
    ...(s.zernio ? [] : [zernioStep(s, superadmin)]),
    { key: 'networks', done: s.networks.ready > 0, needed: true, title: 'Conectar tus redes',
      hint: s.networks.broken ? 'Una de tus redes se desconectó: vuelve a conectarla.' : 'Instagram, Facebook, TikTok, LinkedIn u otra. Se conecta en un minuto.',
      href: '#/conexiones', action: s.networks.broken ? 'Volver a conectar' : 'Conectar redes' },
    { key: 'agent', done: s.agent.active, needed: true, title: 'Tener un agente encendido', ...agent },
    { key: 'knowledge', done: s.agent.knowledge > 0, needed: false, title: 'Darle información de tu negocio',
      hint: 'Con tus productos y precios, los textos salen concretos y sin datos inventados.',
      href: s.agent.id ? `#/bot/${s.agent.id}/conocimiento` : '#/agentes/nuevo', action: 'Agregar información' },
  ];
}

function metaStep(s) {
  const base = { key: 'meta', done: s.meta_ads.ready > 0, needed: true, title: 'Conectar tu cuenta de anuncios de Meta', href: '#/anuncios' };
  // Recién conectada: Meta tarda unos minutos en mandar las cuentas publicitarias; no se pide conectarla otra vez.
  if (s.meta_ads.connected && !base.done) {
    return { ...base, connect: false, action: 'Ver mis anuncios', hint: 'Meta ya está conectado y tus cuentas llegan en unos minutos. Si tarda más, revisa que tengas una cuenta publicitaria en Meta.' };
  }
  return { ...base, connect: s.zernio, action: s.meta_ads.broken ? 'Volver a conectar' : 'Conectar Meta',
    hint: s.meta_ads.broken ? 'La conexión con Meta venció: vuelve a conectarla.' : 'Inicia sesión con la cuenta de Facebook con la que pagas tus anuncios.' };
}

/** Anuncio pagado: la cuenta de Meta que paga, quién contesta y el permiso para gastar. */
export function adSteps(s, { superadmin } = {}) {
  return [
    ...(s.zernio ? [] : [zernioStep(s, superadmin)]),
    metaStep(s),
    { key: 'whatsapp', done: s.whatsapp_answers, needed: false, title: 'Tener quién conteste tu WhatsApp',
      hint: 'Conecta tu WhatsApp a un agente encendido: así cada persona que toque el anuncio recibe respuesta.',
      href: s.agent.id ? `#/bot/${s.agent.id}/conexiones` : '#/agentes/nuevo', action: 'Conectar WhatsApp' },
    { key: 'launch', done: s.launch.enabled, needed: false, title: 'Permitir publicar anuncios',
      hint: superadmin ? 'Está apagado para que nadie gaste por error. Mientras tanto puedes armar y revisar anuncios.' : 'El administrador de la plataforma tiene que encenderlo. Mientras tanto puedes armar y revisar anuncios.',
      href: superadmin ? '#/sistema' : '', action: superadmin ? 'Ir a Sistema' : '' },
  ];
}

/** Se puede empezar, y el paso que sigue: primero lo que impide empezar, luego lo recomendado (null si no falta nada). */
export function progress(steps) {
  const pending = steps.filter((x) => !x.done);
  return { ready: !pending.some((x) => x.needed), next: pending.find((x) => x.needed) ?? pending[0] ?? null, pending };
}

/* ------------------------------ Nueva campaña de redes ------------------------------ */

const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);

/** Duraciones de un toque: días y cuántas publicaciones (unas tres por semana). */
export const LENGTHS = [
  { key: 'semana', label: '1 semana', days: 7, posts: 3 },
  { key: 'quincena', label: '2 semanas', days: 14, posts: 6 },
  { key: 'mes', label: '1 mes', days: 30, posts: 12 },
];
export const lengthPlan = (key, start) => {
  const l = LENGTHS.find((x) => x.key === key) ?? LENGTHS[1];
  return { starts_on: start, ends_on: addDays(start, l.days - 1), posts: l.posts };
};
/** La duración que corresponde a lo que está puesto (vacío si la persona lo cambió a mano). */
export const lengthOf = (c) => (Number.isNaN(Date.parse(c.starts_on)) ? '' : LENGTHS.find((l) => addDays(c.starts_on, l.days - 1) === c.ends_on && l.posts === Number(c.posts))?.key ?? '');

/**
 * Redes elegidas de entrada: todas, menos las que solo aceptan video (YouTube), que piden uno por publicación, y las de
 * Zernio que también están conectadas directo (puede ser la misma página, y saldría dos veces).
 */
export function defaultNetworks(accounts, rules = {}) {
  if (accounts.length === 1) return [accounts[0].id];
  const direct = new Set(accounts.filter((a) => a.via === 'meta').map((a) => a.platform));
  return accounts.filter((a) => rules[a.platform]?.mediaRequired !== 'video' && (a.via === 'meta' || !direct.has(a.platform))).map((a) => a.id);
}

/* ------------------------------ Anuncio pagado ------------------------------ */

/** A dónde lleva el anuncio: nombre, icono, botón que ve la gente y dónde cae el chat (vacío: no abre un chat). */
export const AD_DESTINATIONS = {
  whatsapp: { label: 'Abre tu WhatsApp', short: 'WhatsApp', icon: 'whatsapp', button: 'Enviar mensaje', headline: 'Cotiza hoy por WhatsApp', chat: true },
  messenger: { label: 'Abre tu Messenger de Facebook', short: 'Messenger', icon: 'messenger', button: 'Enviar mensaje', headline: 'Escríbenos y te cotizamos', chat: true },
  instagram: { label: 'Abre los mensajes de tu Instagram', short: 'Instagram', icon: 'instagram', button: 'Enviar mensaje', headline: 'Escríbenos y te cotizamos', chat: true },
  web: { label: 'Lleva a tu página web', short: 'Página web', icon: 'globe', button: '', headline: 'Conoce nuestras promociones', chat: false },
};
export const destinationOf = (d) => AD_DESTINATIONS[d?.destination] || AD_DESTINATIONS.whatsapp;
/** Botones para un anuncio que lleva a una página web. */
export const WEB_BUTTONS = [['LEARN_MORE', 'Más información'], ['SHOP_NOW', 'Comprar'], ['BOOK_NOW', 'Reservar'], ['SIGN_UP', 'Registrarte'], ['CONTACT_US', 'Contactarnos'], ['GET_QUOTE', 'Solicitar cotización'], ['APPLY_NOW', 'Postularme']];
export const adButton = (d) => destinationOf(d).button || (WEB_BUTTONS.find(([k]) => k === d.cta) || WEB_BUTTONS[0])[1];
/** Meta obliga a declararlos y no deja elegir edades. */
export const SPECIAL_CATEGORIES = [['', 'No'], ['EMPLOYMENT', 'Sí, empleo o vacantes'], ['HOUSING', 'Sí, venta o renta de vivienda'], ['FINANCIAL_PRODUCTS_SERVICES', 'Sí, créditos o servicios financieros']];
/** La página que abre el anuncio: completa y con https (sin eso Meta no la acepta). Si falta «https://» se le pone. */
export function webLink(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    return u.protocol === 'https:' && u.hostname.includes('.') && !u.username && !u.password ? u.href : '';
  } catch { return ''; }
}
/** Días que se muestra un anuncio de `today` a `endsOn`, contando los dos (0: sin fecha final o ya pasó). */
export const daysUntil = (endsOn, today) => {
  const n = Math.round((Date.parse(`${endsOn}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86400_000) + 1;
  return Number.isFinite(n) && n > 0 ? n : 0;
};


export const COUNTRY_CHOICES = [['MX', 'México'], ['US', 'Estados Unidos'], ['MX,US', 'México y Estados Unidos'], ['otros', 'Otros países']];
const codes = (value) => String(value || '').toUpperCase().split(/[\s,]+/).filter(Boolean);
export const countryChoice = (value) => {
  const key = codes(value).sort().join(',');
  return COUNTRY_CHOICES.some(([k]) => k === key) ? key : 'otros';
};
const COUNTRY_OF = { MXN: 'MX', USD: 'US', CAD: 'CA', GBP: 'GB', AUD: 'AU', COP: 'CO', CLP: 'CL', PEN: 'PE', ARS: 'AR' };
/** Países y presupuesto con que empieza un anuncio, según la moneda en que cobra Meta y el tope de la instalación. */
export function adDefaults(currency, maxDaily) {
  const suggested = ['USD', 'EUR', 'GBP', 'CAD', 'AUD'].includes(currency) ? 5 : currency === 'MXN' || !currency ? 100 : 0;
  // En otras monedas no se adivina: sin país ni presupuesto puestos, la persona los elige y nadie gasta donde no quería.
  return { countries: COUNTRY_OF[currency || 'MXN'] ?? '', daily_budget: suggested && (maxDaily > 0 ? Math.min(suggested, maxDaily) : suggested) };
}
/** Lo que gastaría en un mes (30 días) si se deja encendido. */
export const monthlySpend = (daily) => Math.round((Number(daily) || 0) * 30 * 100) / 100;
