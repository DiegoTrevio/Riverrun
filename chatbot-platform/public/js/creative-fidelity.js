import { api, dialog, h, run } from './core.js';
import { withAcct } from './session.js';

/**
 * Que no salga una imagen falsa del producto: cada pieza dice si lleva la foto real o si la IA lo dibujó, y la que no
 * pasó la revisión (o nadie comparó) espera a que una persona la vea junto a su foto. El servidor es quien la detiene
 * (src/creative/fidelity.ts): aquí solo se explica y se confirma.
 */

const ORIGIN = {
  real: ['green', 'Con tu foto real'],
  redibujado: ['', 'Tu producto dibujado por IA'],
};

const photoOf = (url, caption, alt) => h('figure', { class: 'cr-piece' }, h('img', { src: withAcct(url), alt }), h('figcaption', { class: 'small' }, caption));

/** Abre la pieza junto a las fotos del producto; si la persona dice que sí es, queda confirmada. */
async function compare(asset, label, base, done) {
  const product = asset.product_id ? await run(() => api('GET', withAcct(`/api/creative/products/${asset.product_id}`))) : null;
  if (asset.product_id && !product) return;
  const mine = (product?.photos || []).slice(0, 3);
  const accepted = await dialog('¿Es tu producto y se ve bien?', h('div', { class: 'stack' },
    h('p', {}, 'Compara forma, color, logotipo y detalles. Si algo no es igual, o aparece algo que no vendes, no la uses: pide otra.'),
    h('div', { class: 'cr-gallery' },
      asset.kind === 'video'
        ? h('figure', { class: 'cr-piece' }, h('video', { src: withAcct(asset.url), controls: true, preload: 'metadata', playsinline: true, 'aria-label': label }), h('figcaption', { class: 'small' }, 'La pieza'))
        : photoOf(asset.url, 'La pieza', label),
      mine.map((p) => photoOf(p.url, 'Tu foto', 'Tu foto del producto'))),
    mine.length ? null : h('p', { class: 'banner warn small', role: 'note' }, 'Este producto no tiene fotos guardadas: compárala con el producto en persona.')), 'Sí es mi producto');
  if (accepted && await run(() => api('POST', withAcct(`${base}/${asset.id}/confirm`)), 'Pieza confirmada: ya la puedes usar')) await done();
}

/** De dónde sale el producto de la pieza y, si espera confirmación, por qué y el botón para compararla. */
export function pieceFidelity(asset, label, base, done) {
  const [color, text] = ORIGIN[asset.meta?.copy?.revision?.producto] || [];
  const problems = asset.hold?.problems || [];
  return [
    text ? h('span', { class: `badge ${color}` }, text) : null,
    asset.meta?.fidelidad ? h('span', { class: 'badge green' }, 'Confirmada por tu equipo') : null,
    asset.hold ? h('div', { class: 'banner warn small', role: 'note' },
      h('p', { style: 'margin:0' }, asset.hold.reason === 'reprobada' ? 'No pasó la revisión y no se puede publicar todavía.' : 'Nadie la ha comparado con tu foto y no se puede publicar todavía.'),
      problems.length ? h('p', { style: 'margin:0' }, h('span', {}, 'Lo que se encontró:'), ' ', h('span', { translate: 'no' }, problems.join('; '))) : null) : null,
    asset.hold ? h('button', { class: 'small primary', 'aria-label': `Comparar con mi foto: ${label}`, onclick: () => compare(asset, label, base, done) }, 'Comparar con mi foto') : null,
  ];
}
