import { api, fill, fmtDate, h, LOCALE, run, state } from './core.js';
import { icon } from './icons.js';
import { withAcct } from './session.js';

/**
 * Panorama: el negocio completo en una vista, del inventario a la venta. Arriba lo que no cuadra entre las partes y lo
 * que espera a una persona; luego las cifras de cada etapa y el recorrido de cada producto. El servidor manda datos; los
 * textos se arman aquí (así se traducen).
 */

const WHY = { reserved: 'está apartada', sold: 'ya se vendió', inactive: 'está desactivada en el inventario', gone: 'ya no está en el inventario' };
const STATUS = { available: ['Disponible', 'green'], reserved: ['Apartada', 'orange'], sold: ['Vendida', ''], inactive: ['Desactivada', ''], gone: ['Fuera del inventario', ''], manual: ['Sin inventario', ''] };

const money = (amount, currency) => {
  if (!currency) return new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 2 }).format(amount);
  return new Intl.NumberFormat(LOCALE, { style: 'currency', currency, maximumFractionDigits: 2 }).format(amount);
};
const plural = (n, one, many) => (n === 1 ? one : many);

/** Qué no cuadra, qué hacer y a dónde ir. */
export function describeIssue(i) {
  switch (i.kind) {
    case 'ads_no_answer': return { bad: true, title: 'Tienes anuncios que traen chats y ningún agente que los conteste', body: `Anuncios publicados: ${i.count}. Enciende un agente conectado al chat que abre el anuncio, o pausa los anuncios.`, action: 'Ver agentes' };
    case 'ad_unavailable': return { bad: true, title: `Un anuncio sigue gastando en «${i.unit}», que ${WHY[i.why] || 'ya no se ofrece'}`, body: `Anuncio: ${i.name}`, action: 'Ver anuncio' };
    case 'ad_price': return { bad: true, title: `El precio de «${i.unit}» cambió después de publicar su anuncio`, body: `Anuncio: ${i.name}. Se publicó con ${i.before} y hoy cuesta ${i.now}. Si el precio sale en la imagen o el texto, haz uno nuevo.`, action: 'Ver anuncio' };
    case 'post_unavailable': return { bad: false, title: `Una publicación programada muestra «${i.unit}», que ${WHY[i.why] || 'ya no se ofrece'}`, body: `${i.name ? `«${i.name}». ` : ''}${i.at ? `Sale el ${fmtDate(i.at)}.` : ''}`, action: 'Ver publicación' };
    case 'sale_not_marked': return { bad: false, title: `«${i.unit}» se vendió y sigue como disponible`, body: `La venta se ganó el ${fmtDate(i.at)}. Márcala como vendida para que tu agente deje de ofrecerla.`, action: 'Ver inventario' };
    default: return { bad: false, title: i.unit || i.name, body: '', action: 'Ver' };
  }
}

/** Qué espera a una persona. */
export function describePending(p) {
  const n = p.count;
  const one = n === 1;
  switch (p.kind) {
    case 'personas': return one ? '1 chat espera a una persona' : `${n} chats esperan a una persona`;
    case 'equipo': return one ? '1 propuesta del equipo de agentes' : `${n} propuestas del equipo de agentes`;
    case 'copiloto': return one ? '1 propuesta de la IA para ti' : `${n} propuestas de la IA para ti`;
    case 'aprendizaje': return one ? '1 aprendizaje de los agentes por revisar' : `${n} aprendizajes de los agentes por revisar`;
    case 'avisos': return one ? '1 aviso para tu agente por aprobar' : `${n} avisos para tu agente por aprobar`;
    case 'anuncios': return one ? '1 anuncio revisado y listo para publicar' : `${n} anuncios revisados y listos para publicar`;
    case 'cotizaciones': return one ? '1 cotización por aprobar' : `${n} cotizaciones por aprobar`;
    case 'cobros': return one ? '1 cobro por aprobar' : `${n} cobros por aprobar`;
    case 'publicaciones': return one ? '1 borrador de publicación' : `${n} borradores de publicación`;
    default: return String(n);
  }
}

const ISSUE_ICON = { ads_no_answer: 'bot', ad_unavailable: 'megaphone', ad_price: 'tag', post_unavailable: 'calendar', sale_not_marked: 'check' };
const PENDING_ICON = { personas: 'chat', equipo: 'team', copiloto: 'wand', aprendizaje: 'award', avisos: 'note', anuncios: 'chart', cotizaciones: 'quote', cobros: 'card', publicaciones: 'megaphone' };

function issueRow(i, reload) {
  const d = describeIssue(i);
  const pause = i.kind === 'ad_unavailable' || i.kind === 'ad_price' ? h('button', {
    class: 'small', 'aria-label': `Pausar anuncio: ${i.name}`,
    onclick: async (e) => {
      const button = e.currentTarget;
      button.disabled = true;
      const done = await run(() => api('POST', withAcct(`/api/ads/whatsapp/${i.id}/pause`), {}), 'Anuncio pausado');
      if (done) await reload(); else button.disabled = false;
    },
  }, 'Pausar anuncio') : null;
  return h('li', { class: `activity-item${d.bad ? ' activity-bad' : ''}` },
    h('span', { class: 'activity-icon', 'aria-hidden': 'true' }, icon(ISSUE_ICON[i.kind] || 'alert', 18)),
    h('div', { class: 'activity-body' }, h('div', {}, d.title), d.body ? h('div', { class: 'small muted' }, d.body) : null),
    h('div', { class: 'row wrap pano-actions' }, pause, h('a', { href: i.link, class: 'btn small secondary' }, d.action)));
}

function pendingRow(p) {
  const open = p.link ? h('a', { href: p.link, class: 'btn small secondary', 'aria-label': `Revisar: ${describePending(p)}` }, 'Revisar')
    : h('button', { class: 'small secondary', 'aria-label': `Revisar: ${describePending(p)}`, onclick: () => run(async () => { await (await import('./copilot.js')).openCopilotThread(p.thread_id); }) }, 'Revisar');
  return h('li', { class: 'activity-item' },
    h('span', { class: 'activity-icon', 'aria-hidden': 'true' }, icon(PENDING_ICON[p.kind] || 'clock', 18)),
    h('div', { class: 'activity-body' }, h('div', {}, describePending(p)), p.name ? h('div', { class: 'small muted' }, p.name) : null),
    open);
}

/** Las etapas en orden: cada una lleva a su pantalla. */
function stageList(s) {
  const zernio = !!state.meta?.zernio_enabled;
  const amounts = s.sales.amounts.map((a) => money(a.amount, a.currency)).join(' · ');
  const steps = [
    ['Inventario', s.inventory.available, `${plural(s.inventory.available, 'disponible', 'disponibles')} · ${s.inventory.reserved} ${plural(s.inventory.reserved, 'apartada', 'apartadas')} · ${s.inventory.sold} ${plural(s.inventory.sold, 'vendida', 'vendidas')}`, '#/cotizaciones/precios'],
    ['Contenido', s.content.pieces, `${plural(s.content.pieces, 'pieza hecha', 'piezas hechas')}${s.content.working ? ` · ${s.content.working} en proceso` : ''}`, '#/contenido'],
    ['Anuncios y publicaciones', s.reach.ads, `${plural(s.reach.ads, 'anuncio publicado', 'anuncios publicados')} · ${s.reach.published} ${plural(s.reach.published, 'publicación', 'publicaciones')} · ${s.reach.scheduled} por salir`, zernio ? '#/anuncios' : ''],
    ['Chats', s.chats.total, `${plural(s.chats.total, 'nuevo', 'nuevos')} · ${s.chats.from_ads} de anuncios`, '#/conversations'],
    ['Cotizaciones', s.quotes.sent, `${plural(s.quotes.sent, 'enviada', 'enviadas')} · ${s.quotes.accepted} ${plural(s.quotes.accepted, 'aceptada', 'aceptadas')}`, '#/cotizaciones/historial'],
    ['Ventas', s.sales.count, `${plural(s.sales.count, 'ganada', 'ganadas')} · ${s.sales.from_ads} de anuncios${amounts ? ` · ${amounts}` : ''}`, '#/pipeline'],
  ];
  return h('ol', { class: 'pano-steps' }, steps.map(([name, n, detail, link]) => h('li', {},
    link ? h('a', { href: link, class: 'pano-step-name' }, name) : h('span', { class: 'pano-step-name' }, name),
    h('span', { class: 'kpi' }, String(n)),
    h('span', { class: 'small muted' }, detail))));
}

function productTable(products) {
  const cols = [['pieces', 'Piezas'], ['ads', 'Anuncios'], ['posts', 'Publicaciones'], ['chats', 'Chats'], ['quotes', 'Cotizaciones'], ['sales', 'Ventas']];
  return h('div', { class: 'table-scroll' }, h('table', { class: 'responsive-table' },
    h('caption', { class: 'sr-only' }, 'Recorrido de cada producto'),
    h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Producto'), h('th', { scope: 'col' }, 'Estado'), cols.map(([, l]) => h('th', { scope: 'col', class: 'num' }, l)))),
    h('tbody', {}, products.map((p) => {
      const [label, tone] = STATUS[p.status] || STATUS.manual;
      return h('tr', {},
        h('td', {}, h('strong', { translate: 'no' }, p.name), p.price ? h('div', { class: 'small muted' }, p.price) : null),
        h('td', { 'data-label': 'Estado' }, h('span', { class: `badge ${tone}` }, label)),
        cols.map(([key, l]) => h('td', { class: 'num', 'data-label': l }, p[key] ? String(p[key]) : h('span', { class: 'muted' }, '0'))));
    }))));
}

export async function viewPanorama(root) {
  const load = () => api('GET', withAcct('/api/panorama'));
  const first = await load();
  if (!root.isConnected) return;
  const body = h('div', { class: 'stack' });
  const draw = (d) => fill(body,
    h('section', { class: 'card', 'aria-labelledby': 'pano-issues' },
      h('h2', { id: 'pano-issues', tabindex: '-1' }, 'Lo que no cuadra'),
      d.issues.length ? h('ul', { class: 'activity-list' }, d.issues.map((i) => issueRow(i, reload)))
        : h('p', { class: 'muted' }, 'Todo cuadra: lo que anuncias y publicas está disponible y con su precio de hoy.')),
    h('section', { class: 'card', 'aria-labelledby': 'pano-pending' },
      h('h2', { id: 'pano-pending' }, 'Espera por ti'),
      d.pending.length ? h('ul', { class: 'activity-list' }, d.pending.map(pendingRow)) : h('p', { class: 'muted' }, 'Nada pendiente de tu parte.')),
    h('section', { 'aria-labelledby': 'pano-steps' },
      h('h2', { id: 'pano-steps' }, 'Del inventario a la venta'),
      h('p', { class: 'small muted' }, `Últimos ${d.days} días. El inventario disponible, los anuncios publicados y lo que está por salir son de este momento.`),
      stageList(d.stages)),
    h('section', { 'aria-labelledby': 'pano-products' },
      h('h2', { id: 'pano-products' }, 'Recorrido de cada producto'),
      d.products.length ? [h('p', { class: 'small muted' }, 'Los productos de Contenido con más movimiento: sus piezas, sus anuncios activos y lo que trajeron en los últimos 30 días.'), productTable(d.products)]
        : h('p', { class: 'muted' }, 'Trae tus productos del inventario en Contenido para ver aquí qué anuncios, chats y ventas trae cada uno.')));
  const reload = async () => {
    const d = await run(load);
    if (!d || !root.isConnected) return;
    draw(d);
    // El botón que se usó ya no existe: el foco sigue en la misma sección.
    document.getElementById('pano-issues')?.focus();
  };
  root.append(
    h('h1', {}, 'Panorama'),
    h('p', { class: 'muted' }, 'Tu negocio completo en una vista: qué no cuadra, qué espera por ti y cómo va cada producto, del inventario a la venta.'),
    body);
  draw(first);
}
