import { api, area, field, fill, h, run, settingsSection, text, toast } from './core.js';
import { chatPreview, colorFields, contactFields, guidelinesField, identityFromSite, identityModel, logoControl, saveIdentity, voiceFields } from './identity-form.js';
import { importFrom } from './importer.js';
import { render } from './main.js';
import { acct } from './session.js';

/* ------------------------------ Ajustes → Identidad ------------------------------ */

const logoUrl = (b) => (b.has_logo ? `/api/brand-identity/logo${acct()}${acct() ? '&' : '?'}v=${b.updated_at ? new Date(b.updated_at).getTime() : 0}` : '');

/** Lo leído gana, pero lo que la página no dice conserva lo que ya estaba. */
function merge(current, read) {
  const over = (a, b) => ({ ...a, ...Object.fromEntries(Object.entries(b).filter(([, v]) => (Array.isArray(v) ? v.length : v))) });
  return { ...over(current, { name: read.name, description: read.description, website: read.website, web_fonts: read.web_fonts }),
    colors: over(current.colors, read.colors), voice: over(current.voice, read.voice), contact: { ...over(current.contact, read.contact), socials: { ...current.contact.socials, ...read.contact.socials } },
    logo: read.logo, logo_saved: current.logo_saved, logo_removed: false };
}

export async function viewIdentity(root) {
  const saved = await api('GET', `/api/brand-identity${acct()}`);
  if (!root.isConnected) return;
  const form = h('div');
  root.append(
    h('a', { class: 'breadcrumb', href: '#/ajustes' }, '← Ajustes'),
    h('h1', {}, 'Identidad de tu negocio'),
    h('p', { class: 'help' }, 'Tu logo, tus colores, cómo hablas y tus datos. Se usan en tu chat web, tu página de reservas, tus cotizaciones y lo que escribe tu equipo de agentes.'),
    form);
  draw(form, identityModel(saved.profile, { logo_saved: logoUrl(saved) }), { empty: !Object.values(saved.confirmed).some(Boolean) });
}

function draw(form, m, { empty = false, read = null } = {}) {
  const preview = chatPreview(m);
  const status = h('span', { class: 'small muted', role: 'status' });
  const site = { url: m.website || '' };
  const readButton = h('button', { type: 'button', class: empty ? 'primary' : '', onclick: async () => {
    if (!site.url.trim()) return toast('Pega la dirección de tu página', true);
    readButton.disabled = true;
    status.textContent = 'Leyendo tu página… puede tardar hasta un minuto.';
    const r = await run(() => importFrom(`/api/onboarding/import${acct()}`, { url: site.url }));
    readButton.disabled = false;
    status.textContent = '';
    if (!r) return;
    if (!r.identity) return toast('Esa dirección no es una página web. Pega la de tu negocio.', true);
    if (!form.isConnected) return;
    draw(form, merge(m, await identityFromSite(r.identity)), { read: r.identity.pages.length });
    form.querySelector('[data-read]')?.focus();
  } }, 'Leer mi página');

  const save = h('button', { type: 'button', class: 'primary', onclick: async () => {
    const wrong = form.querySelector('input:invalid');
    if (wrong) { wrong.focus(); return toast('Revisa el correo: no parece una dirección completa.', true); }
    save.disabled = true;
    const done = await run(() => saveIdentity(m, acct()), 'Identidad guardada');
    save.disabled = false;
    if (done) render();
  } }, 'Guardar identidad');

  fill(form,
    h('section', { class: 'card stack' },
      h('h2', {}, 'Tómala de tu página web'),
      h('p', { class: 'muted', style: 'margin:0' }, 'Leemos tu logo, colores, tono y datos de contacto. No cambia nada hasta que lo revises y guardes.'),
      field('Dirección de tu página', text(site, 'url', { type: 'url', placeholder: 'https://www.minegocio.com', autocomplete: 'url' })),
      h('div', { class: 'row' }, readButton, status)),
    read ? h('p', { class: 'banner ok', role: 'status', tabindex: '-1', 'data-read': '' }, read === 1 ? 'Leímos tu página. Revisa lo que encontramos y guárdalo.' : `Leímos ${read} páginas de tu sitio. Revisa lo que encontramos y guárdalo.`) : null,
    settingsSection('Logo y colores', 'El color principal pinta tu chat web y los títulos de tus cotizaciones.',
      logoControl(m, preview.draw), colorFields(m, preview.draw),
      m.web_fonts.length ? h('p', { class: 'small muted' }, `Letra de tu página: ${m.web_fonts.join(', ')}.`) : null,
      preview.box),
    settingsSection('Tu negocio', 'Cómo te presentas.',
      field('Nombre', text(m, 'name', { maxlength: 120, oninput: preview.draw })),
      field('Descripción', area(m, 'description', { maxlength: 1000 }), 'Una o dos frases.')),
    settingsSection('Cómo hablas', 'Tu equipo de agentes escribe con esta voz. El trato de cada agente del chat se cambia en sus instrucciones.', voiceFields(m, preview.draw)),
    settingsSection('Lineamientos de tu marca', 'Los siguen tus campañas, anuncios, fotos, videos y tu equipo de agentes.', guidelinesField(m)),
    settingsSection('Datos de contacto', 'Llenan los datos que falten en tus cotizaciones.', contactFields(m)),
    h('div', { class: 'row form-end' }, save));
}
