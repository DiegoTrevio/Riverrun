/**
 * Importar el inventario desde otro sistema (hoy EasyBroker): conectar con la llave, ver la última importación,
 * importar ahora, actualizar solo cada 6 horas o desconectar. Va en Cotizaciones → Lista de precios.
 */
import { api, confirmAction, fmtDate, h, run } from './core.js';
import { render } from './main.js';
import { withAcct } from './session.js';

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const summary = (r) => [
  plural(r.created ?? 0, 'nueva', 'nuevas'),
  plural(r.updated ?? 0, 'actualizada', 'actualizadas'),
  plural(r.deactivated ?? 0, 'apagada', 'apagadas'),
  plural(r.photos ?? 0, 'foto', 'fotos'),
].join(', ');

function connectForm(p, connected) {
  const secret = h('input', { type: 'password', autocomplete: 'off', required: true, minlength: 8, maxlength: 500 });
  const auto = h('input', { type: 'checkbox', checked: connected ? !!connected.auto_sync : true });
  const submit = async (e) => {
    e.preventDefault();
    await run(async () => {
      await api('PUT', withAcct(`/api/provider-connections/${p.id}`), { secret: secret.value, auto_sync: auto.checked });
      render();
    }, `${p.name} conectado: importando tu inventario`);
  };
  return h('form', { class: 'stack', onsubmit: submit },
    h('p', { class: 'small muted', style: 'margin:0' }, p.secretHelp),
    h('label', { class: 'field' }, h('span', {}, `Llave de API de ${p.name}`), secret),
    h('label', { class: 'check' }, auto, 'Actualizar solo cada 6 horas'),
    h('div', { class: 'row' }, h('button', { type: 'submit', class: 'primary' }, connected ? 'Guardar la llave nueva e importar' : 'Conectar e importar')));
}

function lastRun(c) {
  if (c.syncing) return h('p', { role: 'status' }, 'Importando… recarga en un momento para ver el resultado.');
  if (c.status === 'error') return h('div', { class: 'banner danger', role: 'alert' }, h('strong', {}, 'La última importación falló: '), c.last_error);
  if (c.last_sync_at) return h('p', { role: 'status' }, `Última importación ${fmtDate(c.last_sync_at)}: ${summary(c.last_result || {})}.`);
  return h('p', { role: 'status' }, 'Esperando la primera importación.');
}

function connectionCard(p) {
  const c = p.connection;
  if (!c) {
    return h('details', { class: 'card small' },
      h('summary', {}, `Importar de ${p.name}`),
      h('p', { class: 'small' }, `Trae tus propiedades publicadas en ${p.name} con su precio, ubicación, enlace y fotos. Lo que ya capturaste aquí no se toca.`),
      connectForm(p, null));
  }
  const changeKey = h('div', { hidden: true }, connectForm(p, c));
  const skipped = c.last_result?.skipped ?? [];
  const toggleAuto = (e) => run(async () => {
    await api('PUT', withAcct(`/api/provider-connections/${p.id}`), { auto_sync: e.target.checked });
  }, e.target.checked ? 'Se actualizará cada 6 horas' : 'Ya no se actualizará solo');
  const disconnect = async () => {
    if (!(await confirmAction(`¿Desconectar ${p.name}? Se borra la llave; las unidades importadas se quedan, pero ya no se actualizan solas.`, 'Desconectar'))) return;
    await run(async () => { await api('DELETE', withAcct(`/api/provider-connections/${p.id}`)); render(); }, `${p.name} desconectado`);
  };
  return h('details', { class: 'card small', open: c.status === 'error' || c.syncing },
    h('summary', {}, `Inventario de ${p.name}: ${c.status === 'error' ? 'con error' : 'conectado'}`),
    h('p', { class: 'small muted' }, `Llave ${c.secret_hint}. Las unidades se cambian en ${p.name}; si una deja de publicarse, aquí se apaga. Lo que marques aquí como apartado o vendido se respeta.`),
    lastRun(c),
    skipped.length ? h('p', { class: 'small muted' }, `No se importaron porque ya tienes un concepto con esa clave o sus datos no sirven: ${skipped.slice(0, 20).join(', ')}${skipped.length > 20 ? '…' : ''}.`) : null,
    c.last_result?.pending ? h('p', { class: 'small muted' }, 'Faltaron algunas unidades o fotos: se completan en la siguiente importación.') : null,
    c.last_result?.photos_failed ? h('p', { class: 'small muted' }, `${c.last_result.photos_failed} ${c.last_result.photos_failed === 1 ? 'foto no se pudo bajar' : 'fotos no se pudieron bajar'}; las que fallaron por algo pasajero se reintentan.`) : null,
    h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!c.auto_sync, onchange: toggleAuto }), 'Actualizar solo cada 6 horas'),
    h('div', { class: 'row' },
      h('button', { type: 'button', class: 'primary small', disabled: c.syncing, onclick: () => run(async () => { await api('POST', withAcct(`/api/provider-connections/${p.id}/sync`)); render(); }, 'Importando tu inventario') }, 'Importar ahora'),
      h('button', { type: 'button', class: 'small', 'aria-expanded': 'false', onclick: (e) => { changeKey.hidden = !changeKey.hidden; e.currentTarget.setAttribute('aria-expanded', String(!changeKey.hidden)); } }, 'Cambiar llave'),
      h('button', { type: 'button', class: 'small danger', onclick: disconnect }, 'Desconectar')),
    changeKey);
}

/** Una tarjeta por proveedor de inventario (conectado o para conectar). */
export async function inventorySources() {
  const providers = await api('GET', withAcct('/api/provider-connections'));
  return h('div', { class: 'stack' }, providers.map(connectionCard));
}
