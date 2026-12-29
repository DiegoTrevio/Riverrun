import { markDraftSaved, draftModel, draftNotice, draftVersion } from './editing.js';
import { saveBar } from './bot.js';
import { api, area, check, clone, field, fill, fmtPhone, h, lines, run, select, state, text, toast, confirmAction, ask } from './core.js';
import { render } from './main.js';
import { accountLabel, accountName, acct, isSuper, isAdmin } from './session.js';
import { metaChannelPanel } from './meta.js';
import { socialConnector } from './social.js';
import { whatsappConnector } from './whatsapp.js';
import { icon, networkIcon } from './icons.js';

/* ------------------------------ Canales ------------------------------ */

const CHANNEL_ICONS = { whatsapp: 'whatsapp', telegram: 'send', messenger: 'messenger', instagram: 'instagram', webchat: 'globe', email: 'mail', zernio: 'link', playground: 'test' };

export const networkLabel = (platform) => (state.meta.social_networks || []).find((n) => n.id === platform)?.label || platform || 'Red social';

/** Ícono del canal; para redes sociales, el de la red (Instagram, Facebook, Telegram…). */
export function channelIcon(type, platform) {
  if (type === 'zernio' && platform) return h('span', { class: 'channel-icon', title: networkLabel(platform) }, networkIcon(platform));
  return h('span', { class: 'channel-icon', title: type }, icon(CHANNEL_ICONS[type] || 'link'));
}

const STATE_LABEL = {
  open: ['green', 'Conectado'],
  connecting: ['orange', 'Esperando escaneo'],
  close: ['red', 'Desconectado'],
  not_found: ['orange', 'Sin conectar'],
  not_configured: ['orange', 'Falta configurar'],
  error: ['red', 'Error'],
  unknown: ['', 'Sin información'],
};

/** Motivos de caída con los que WhatsApp no vuelve solo (igual que NEEDS_RELINK del servidor). */
const NEEDS_RELINK = ['logged_out', 'banned', 'replaced'];

/** Estado de un WhatsApp para mostrar: un teléfono vinculado que se cayó no está "esperando escaneo". */
function whatsappState(c, s = c.connection_state) {
  if (c.down_since && (s === 'connecting' || s === 'close')) return NEEDS_RELINK.includes(c.disconnect_reason) ? ['red', 'Hay que volver a vincular'] : ['orange', 'Reconectando'];
  return !s || s === 'unknown' ? ['orange', 'Sin conectar'] : STATE_LABEL[s] || ['', 'Sin información'];
}

export function connectionHref(c) {
  return c.chatbot_id ? `#/bot/${c.chatbot_id}/conexiones/${c.id}` : `#/agentes/conexion/${c.id}`;
}

export function connectionBadge(c) {
  let label = c.active ? 'Activo' : 'Inactivo';
  let color = c.active ? 'green' : '';
  if (c.active && c.type === 'whatsapp') [color, label] = whatsappState(c);
  if (c.active && c.config?.connected_via === 'facebook') [color, label] = c.connection_state === 'close' ? ['red', 'Desconectado'] : ['green', 'Conectado'];
  if (c.active && c.type === 'zernio') [color, label] = !c.config?.connected ? ['orange', 'Pendiente de conectar'] : c.connection_state === 'close' ? ['red', 'Desconectado'] : ['green', 'Conectado'];
  return h('span', { class: `badge ${color}` }, label);
}

export function channelStatusCell(c) {
  const needsConnection = c.type === 'whatsapp' || c.type === 'zernio';
  const connected = c.type === 'whatsapp' ? c.connection_state === 'open' : !!c.config?.connected && c.connection_state !== 'close';
  return h('td', {}, connectionBadge(c), needsConnection ? h('a', { href: connectionHref(c), class: 'btn small', style: 'margin-left:8px' }, connected ? 'Administrar' : c.type === 'whatsapp' ? 'Ver QR / reconectar' : 'Conectar cuenta') : null);
}

/** Enlace público que reparte a los clientes nuevos entre varios números de WhatsApp. */
export async function poolsCard(channels) {
  const wa = channels.filter((c) => c.type === 'whatsapp');
  const pools = await api('GET', `/api/wa-pools${acct()}`);
  const n = { name: '', strategy: 'least_busy', message: '', channel_ids: wa.map((c) => c.id) };
  const copy = (v) => h('button', { class: 'small', onclick: async () => { try { await navigator.clipboard.writeText(v); toast('Copiado'); } catch { toast('Cópialo a mano', true); } } }, 'Copiar');
  const chName = (id) => wa.find((c) => c.id === id)?.name || '—';
  const picker = (obj) => h('div', { class: 'field' }, h('span', {}, 'Números que reciben clientes'), wa.map((c) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: obj.channel_ids.includes(c.id), onchange: (e) => { obj.channel_ids = e.target.checked ? [...obj.channel_ids, c.id] : obj.channel_ids.filter((x) => x !== c.id); } }), `${c.name}${c.config?.number ? ` (+${c.config.number})` : ' (sin conectar)'}`)));
  return h('div', { class: 'card' },
    h('h2', { style: 'margin-top:0' }, 'Enlace que reparte clientes entre tus números'),
    h('p', { class: 'muted' }, 'Ponlo en tu web, redes o anuncios: abre el chat con uno de tus WhatsApp conectados y tu mensaje listo para enviar.'),
    pools.map((p) => h('div', { class: 'list-item' },
      h('div', { class: 'row between' }, h('strong', {}, p.name, ' ', h('span', { class: `badge ${p.active ? 'green' : ''}` }, p.active ? 'activo' : 'pausado')),
        h('div', { class: 'row' },
          h('button', { class: 'small', onclick: async () => { if (!(await run(() => api('PUT', `/api/wa-pools/${p.id}`, { active: !p.active })))) return; render(); } }, p.active ? 'Pausar' : 'Activar'),
          h('button', { class: 'small danger', onclick: async () => { if (await confirmAction('¿Borrar este enlace? Dejará de funcionar donde lo hayas publicado.')) { if (!(await run(() => api('DELETE', `/api/wa-pools/${p.id}`), 'Eliminado'))) return; render(); } } }, 'Borrar'))),
      h('div', { class: 'row' }, h('code', { style: 'word-break:break-all' }, p.url), copy(p.url)),
      h('div', { class: 'small muted' }, `${p.strategy === 'round_robin' ? 'Por turnos' : 'Al que menos clientes lleva hoy'} · `, p.channel_ids.map((id) => `${chName(id)}: ${p.hits.find((x) => x.channel_id === id)?.today ?? 0} hoy`).join(' · ')))),
    h('details', { open: !pools.length },
      h('summary', {}, '+ Crear un enlace'),
      h('div', { class: 'grid' },
        field('Nombre', text(n, 'name', { placeholder: 'Anuncios de octubre' })),
        field('Cómo repartir', select(n, 'strategy', [['least_busy', 'Al número que menos clientes lleva hoy'], ['round_robin', 'Por turnos, uno y uno']]))),
      field('Mensaje con el que se abre el chat (opcional)', text(n, 'message', { placeholder: 'Hola, vi su anuncio y quiero información' })),
      picker(n),
      h('button', { class: 'primary', onclick: async () => {
        if (!n.name.trim()) return toast('Ponle un nombre', true);
        if (await run(() => api('POST', '/api/wa-pools', { ...n, account_id: state.accountId || undefined }), 'Enlace creado')) render();
      } }, 'Crear enlace')));
}

export async function viewChannels(root, params) {
  const [channels, bots] = await Promise.all([api('GET', `/api/channels${acct()}`), api('GET', `/api/chatbots${acct()}`)]);
  const types = state.meta.channel_types;
  const n = { type: 'whatsapp', name: '', chatbot_id: params.get('chatbot_id') || '' };
  const botOptions = () => [['', '— Sin chatbot (solo guarda mensajes) —'], ...bots.filter((b) => !isSuper() || !n.account_id || b.account_id === n.account_id).map((b) => [b.id, b.name])];
  const botSelect = h('div');
  const drawBots = () => fill(botSelect, field('Asistente que responde', select(n, 'chatbot_id', botOptions()), 'Puedes elegir el mismo asistente para varios teléfonos.'));
  const createBox = h('div', { class: 'card', hidden: params.get('new') !== '1' });
  const picker = isSuper() ? (() => {
    if (!n.account_id) n.account_id = bots.find((b) => b.id === n.chatbot_id)?.account_id || state.accountId || state.accounts[0]?.id || '';
    return field('Cuenta', select(n, 'account_id', state.accounts.map((a) => [a.id, accountLabel(a)]), () => { n.chatbot_id = ''; drawBots(); }));
  })() : null;
  drawBots();
  fill(createBox,
    h('h2', { style: 'margin-top:0' }, 'Nuevo canal'),
    h('div', { class: 'grid' },
      field('Plataforma', select(n, 'type', types.map((t) => [t.type, t.label]))),
      field('Nombre', text(n, 'name', { placeholder: 'WhatsApp ventas, Instagram @hotel…' }))),
    picker,
    botSelect,
    h('button', { class: 'primary', onclick: async () => {
      const body = { ...n, name: n.name || types.find((t) => t.type === n.type).label, chatbot_id: n.chatbot_id || null };
      const ch = await run(() => api('POST', '/api/channels', body), 'Canal creado');
      if (ch) location.hash = `#/channel/${ch.id}`;
    } }, 'Crear y configurar'));

  const botName = Object.fromEntries(bots.map((b) => [b.id, b.name]));
  const limit = state.meta.max_whatsapp_profiles;
  const selectedAccount = state.accountId || state.me.account?.id;
  const profileCount = channels.filter((c) => c.type === 'whatsapp' && (!selectedAccount || c.account_id === selectedAccount)).length;
  root.append(
    h('div', { class: 'row between' }, h('h1', {}, 'WhatsApp y otros canales'), h('button', { class: 'primary', onclick: () => (createBox.hidden = !createBox.hidden) }, '+ Nuevo canal')),
    h('div', { class: 'card' }, h('p', { class: 'muted', style: 'margin:0' },
      'Cada canal conecta una plataforma: WhatsApp, Telegram, Facebook, Instagram o el chat de tu sitio. ',
      'Hasta cuatro WhatsApp por cuenta, cada uno con su QR y su asistente (o uno compartido); sus conversaciones van por separado.')),
    !state.meta.public_https ? h('div', { class: 'card' }, h('span', { class: 'badge orange' }, 'Aviso'), ' ',
      `La URL pública (${state.meta.public_base_url}) no es HTTPS. Telegram, Messenger e Instagram exigen HTTPS: define PUBLIC_BASE_URL con tu dominio.`) : null,
    h('p', { class: 'muted small' }, selectedAccount ? `${profileCount} de ${limit} perfiles de WhatsApp. Los perfiles desconectados también ocupan un lugar.` : `Hasta ${limit} perfiles de WhatsApp por cuenta.`),
    createBox,
    h('div', { class: 'card' },
      channels.length
        ? h('table', {},
            h('thead', {}, h('tr', {}, h('th', {}, 'Canal'), h('th', {}, 'Plataforma'), h('th', {}, 'Chatbot'), isSuper() && !state.accountId ? h('th', {}, 'Cuenta') : null, h('th', {}, 'Estado'))),
            h('tbody', {}, channels.map((c) => h('tr', { class: 'click', onclick: () => (location.hash = `#/channel/${c.id}`) },
              h('td', {}, channelIcon(c.type, c.config?.platform), ' ', h('strong', {}, c.name), c.type === 'whatsapp' && c.config.number ? h('div', { class: 'small muted' }, `+${c.config.number}`) : null),
              h('td', {}, c.label),
              h('td', {}, c.chatbot_id ? botName[c.chatbot_id] || '—' : h('span', { class: 'badge orange' }, 'sin chatbot')),
              isSuper() && !state.accountId ? h('td', { class: 'small' }, accountName(c.account_id)) : null,
              channelStatusCell(c)))))
        : h('p', { class: 'muted' }, 'Aún no hay canales.')),
    // Con 2 o más WhatsApp aparece el enlace que reparte clientes (solo para quien administra una cuenta concreta).
    ...((selectedAccount && channels.filter((c) => c.type === 'whatsapp' && c.account_id === selectedAccount).length >= 2 && isAdmin()) ? [await poolsCard(channels.filter((c) => c.account_id === selectedAccount)).catch(() => null)] : []),
  );
}

/** Campos de configuración de cada plataforma. */
function channelConfigFields(ch, cfg) {
  const secret = (key, label, help) => field(label, h('input', { type: 'password', autocomplete: 'off', value: cfg[key] || '', placeholder: cfg[key] ? '' : 'Pega aquí el valor', oninput: (e) => (cfg[key] = e.target.value) }), help);
  switch (ch.type) {
    case 'whatsapp':
      if (!isSuper()) {
        return [field('Número de WhatsApp', text(cfg, 'number', { placeholder: 'Se llena solo al conectar' }), 'Se guarda automáticamente con el número que vincules.')];
      }
      return [
        field('Instancia de Evolution', text(cfg, 'instance', { placeholder: 'Se genera sola' }), 'Nombre único (letras, números, guion y guion bajo). Se genera al crear el canal y se crea en Evolution al conectar.'),
        field('Número de WhatsApp', text(cfg, 'number', { placeholder: '5215512345678' }), 'Con lada de país; opcional, como referencia.'),
        h('details', {}, h('summary', {}, 'Servidor de Evolution distinto al global (solo superadmin)'),
          h('div', { style: 'margin-top:10px' },
            field('URL de Evolution', text(cfg, 'url', { placeholder: 'Vacío = usar EVOLUTION_URL' })),
            secret('api_key', 'API key de Evolution', 'Obligatoria si usas otra URL: la llave global nunca se envía a otro servidor.'))),
      ];
    case 'telegram':
      return [
        secret('bot_token', 'Token del bot', 'Créalo con @BotFather en Telegram (/newbot) y pega el token.'),
        cfg.bot_username ? h('p', {}, 'Bot: ', h('a', { href: `https://t.me/${cfg.bot_username}`, target: '_blank', rel: 'noopener' }, `@${cfg.bot_username}`)) : null,
      ];
    case 'messenger':
      return [
        field('ID de la página de Facebook', text(cfg, 'page_id', { placeholder: '1234567890' }), 'Se completa solo al conectar si lo dejas vacío.'),
        secret('page_access_token', 'Token de acceso de la página', 'Meta for Developers → tu app → Messenger → Tokens de acceso.'),
        secret('app_secret', 'Clave secreta de la app', 'Configuración de la app → Básica. Se usa para verificar que los mensajes vienen de Meta.'),
      ];
    case 'instagram':
      return [
        field('ID de la cuenta de Instagram', text(cfg, 'account_id', { placeholder: '17841400000000000' }), 'Se completa solo al conectar si lo dejas vacío.'),
        secret('page_access_token', 'Token de acceso', 'Token de la página de Facebook vinculada a la cuenta profesional de Instagram.'),
        secret('app_secret', 'Clave secreta de la app', 'Configuración de la app → Básica.'),
      ];
    case 'email': {
      const num = (key, label, help) => field(label, h('input', { type: 'number', value: cfg[key] ?? '', oninput: (e) => (cfg[key] = Number(e.target.value) || 0) }), help);
      const preset = (p) => {
        cfg.provider = p;
        if (p === 'gmail') Object.assign(cfg, { imap_host: 'imap.gmail.com', imap_port: 993, smtp_host: 'smtp.gmail.com', smtp_port: 587 });
        if (p === 'outlook') Object.assign(cfg, { imap_host: 'outlook.office365.com', imap_port: 993, smtp_host: 'smtp.office365.com', smtp_port: 587 });
        render();
      };
      // Un canal nuevo empieza comprobando remitentes (como en el servidor) y por reenvío (no pide contraseñas).
      if (cfg.require_sender_auth === undefined) cfg.require_sender_auth = true;
      if (!cfg.mode) cfg.mode = ch.config.imap_host ? 'imap' : 'forward';
      const modeField = field('Cómo conectar tu correo', h('select', { onchange: (e) => { cfg.mode = e.target.value; render(); } },
        [['forward', 'Reenviar mi correo (recomendado)'], ['imap', 'Con usuario y contraseña (IMAP y SMTP)']].map(([v, l]) => h('option', { value: v, selected: cfg.mode === v }, l))),
        'Reenviar funciona con Gmail, Outlook o cualquier correo y no pide contraseñas.');
      if (cfg.mode === 'forward') return [
        modeField,
        field('Tu correo de atención', text(cfg, 'from_address', { placeholder: 'atencion@tuempresa.com' }), 'El correo que vas a reenviar. Sus propios mensajes no se contestan.'),
        field('Nombre al responder', text(cfg, 'from_name', { placeholder: 'Atención Mi Empresa' })),
        h('p', { class: 'muted small' }, 'Un correo cuyo remitente no se puede comprobar (DMARC) se guarda marcado «[Remitente no verificado]» y no se contesta: así nadie escribe a tu nombre de cliente.'),
      ];
      return [
        modeField,
        field('Proveedor', h('select', { onchange: (e) => preset(e.target.value) }, [['gmail', 'Gmail / Google Workspace'], ['outlook', 'Outlook / Microsoft 365'], ['otro', 'Otro (IMAP y SMTP)']].map(([v, l]) => h('option', { value: v, selected: cfg.provider === v }, l))), 'Elige uno para rellenar los servidores.'),
        field('Correo (usuario)', text(cfg, 'imap_user', { placeholder: 'atencion@tuempresa.com' })),
        secret('imap_password', 'Contraseña de aplicación', 'En Gmail y Microsoft crea una "contraseña de aplicación" (necesitas la verificación en dos pasos); no uses tu contraseña normal.'),
        field('Nombre al responder', text(cfg, 'from_name', { placeholder: 'Atención Mi Empresa' })),
        h('details', {}, h('summary', {}, 'Servidores'),
          h('div', { class: 'grid', style: 'margin-top:10px' },
            field('Servidor IMAP (recibir)', text(cfg, 'imap_host')), num('imap_port', 'Puerto IMAP'),
            field('Servidor SMTP (enviar)', text(cfg, 'smtp_host')), num('smtp_port', 'Puerto SMTP', '465 usa SSL; 587 usa STARTTLS.'),
            field('Usuario SMTP', text(cfg, 'smtp_user'), 'Vacío = el mismo correo.'), secret('smtp_password', 'Contraseña SMTP', 'Vacía = la misma.'),
            field('Dirección de envío', text(cfg, 'from_address'), 'Vacía = el mismo correo.'))),
        h('details', {}, h('summary', {}, 'Remitentes'),
          h('div', { style: 'margin-top:10px' },
            check(cfg, 'require_sender_auth', 'Solo contestar remitentes comprobados (recomendado)'),
            h('p', { class: 'muted small' }, 'Un correo cuyo remitente no se puede comprobar (DMARC o DKIM) se guarda marcado «[Remitente no verificado]» y no se contesta: así nadie escribe a tu nombre de cliente.'),
            field('Servidor que comprueba los correos', text(cfg, 'auth_server_id', { placeholder: 'mx.google.com' }), 'Vacío = el de tu proveedor. Es el primer dato del encabezado «Authentication-Results» de tus correos; con otro proveedor, pídeselo a quien te da el correo.'))),
      ];
    }
    case 'zernio':
      // El negocio solo elige la red; la llave, el perfil y la cuenta los pone el servidor al conectar.
      return [
        cfg.connected
          ? field('Red', h('p', {}, channelIcon('zernio', cfg.platform), ' ', networkLabel(cfg.platform)), 'Para cambiar de red, primero desconecta la cuenta.')
          : field('Red', select(cfg, 'platform', (state.meta.social_networks || []).map((n) => [n.id, n.label]), () => document.dispatchEvent(new CustomEvent('cp-social-platform')))),
        isSuper() ? h('details', {}, h('summary', {}, 'Datos técnicos (solo superadmin)'),
          h('p', { class: 'small muted' }, 'Perfil: ', h('code', {}, cfg.profile_id || '—'), ' · Cuenta: ', h('code', {}, cfg.account_id || '—')),
          secret('api_key', 'API key propia (opcional)', 'Vacía = la de la plataforma (ZERNIO_API_KEY). Solo para canales anteriores.')) : null,
      ];
    case 'webchat':
      return [
        h('div', { class: 'grid' },
          field('Título', text(cfg, 'title')),
          field('Subtítulo', text(cfg, 'subtitle')),
          field('Color', h('input', { type: 'color', value: cfg.color, oninput: (e) => (cfg.color = e.target.value) }))),
        field('Mensaje de bienvenida', area(cfg, 'welcome_message')),
        field('Preguntas rápidas (opcional)', lines(cfg, 'quick_replies', { placeholder: '¿Cuánto cuesta?\n¿Qué horario tienen?\nQuiero agendar una cita' }), 'Hasta 5, una por renglón. El visitante toca una para empezar, sin escribir.'),
        h('details', {}, h('summary', {}, 'Más opciones'),
          h('div', { class: 'grid', style: 'margin-top:12px' },
            field('Texto del botón', text(cfg, 'launcher_text')),
            field('Modo de color', select(cfg, 'theme', [['auto', 'Automático (según el dispositivo del visitante)'], ['light', 'Claro'], ['dark', 'Oscuro']]), 'Fíjalo en claro u oscuro para que combine con tu sitio.')),
          field('Dominios permitidos', lines(cfg, 'allowed_origins', { placeholder: 'hotelpalmas.mx\n*.hotelpalmas.mx' }), 'Vacío = cualquier sitio puede insertar el chat.')),
      ];
    default:
      return [];
  }
}

export async function viewChannel(root, id, parentId = null) {
  const [ch, bots] = await Promise.all([api('GET', `/api/channels/${id}`), api('GET', '/api/chatbots')]);
  if (parentId && parentId !== ch.chatbot_id) { location.replace(connectionHref(ch)); return; }
  const parent = bots.find((b) => b.id === ch.chatbot_id);
  const back = parent ? `#/bot/${parent.id}/conexiones` : '#/agentes?connections=1';
  const m = draftModel(`channel:${id}`, { name: ch.name, active: ch.active, chatbot_id: ch.chatbot_id || '' }, false);
  const cfg = draftModel(`channel-config:${id}`, ch.config, false);
  root.append(draftNotice([`channel:${id}`, `channel-config:${id}`], render));
  const accountBots = bots.filter((b) => b.account_id === ch.account_id);
  const status = h('span', { class: 'badge' }, 'consultando…');
  const result = h('div');
  const refresh = async () => {
    try {
      const s = await api('GET', `/api/channels/${id}/status`);
      const [cls, label] = ch.type === 'whatsapp' ? whatsappState(ch, s.state) : STATE_LABEL[s.state] || ['', s.state];
      status.textContent = label + (s.details?.error ? `: ${s.details.error}` : s.details?.last_error ? `: ${s.details.last_error}` : '');
      status.className = `badge ${cls}`;
    } catch (e) {
      status.textContent = e.message;
      status.className = 'badge red';
    }
  };
  const persist = async () => {
    const versions = [`channel:${id}`, `channel-config:${id}`].map((key) => [key, draftVersion(key)]);
    const updated = await run(() => api('PUT', `/api/channels/${id}`, { ...m, chatbot_id: m.chatbot_id || null, config: cfg }), 'Configuración guardada');
    if (updated) versions.forEach(([key, version]) => markDraftSaved(key, version, key.startsWith('channel-config:') ? updated.config : { name: updated.name, active: updated.active, chatbot_id: updated.chatbot_id || '' }));
    return updated;
  };
  const save = async () => {
    const updated = await persist();
    if (updated) { const target = connectionHref(updated); if (location.hash !== target) location.hash = target; else render(); }
  };
  let connecting = false;
  const setup = async () => {
    if (connecting) return; connecting = true;
    const snapshot = JSON.stringify(cfg);
    // Se reconoce por el elemento, no por su texto: en inglés el texto ya viene traducido.
    const pending = h('p', { role: 'status' }, 'Guardando y verificando la conexión…');
    try {
      fill(result, pending);
      if (!(await persist())) return;
      if (JSON.stringify(cfg) !== snapshot) return toast('Cambiaste los datos mientras se guardaban. Vuelve a verificar la conexión.', true);
      const r = await run(() => api('POST', `/api/channels/${id}/setup`));
      if (!r) return;
      fill(result, h('p', { role: 'status' }, h('span', { class: `badge ${r.ok ? 'green' : 'orange'}` }, r.ok ? 'Listo' : 'Atención'), ' ', r.message));
      await refresh();
    } finally { connecting = false; if (pending.isConnected) fill(result, h('p', { role: 'status' }, 'Verificación no completada. Revisa los datos y vuelve a intentar.')); }
  };
  const copyBtn = (value) => h('button', { class: 'small', onclick: async () => { try { await navigator.clipboard.writeText(value); toast('Copiado'); } catch { toast('No se pudo copiar', true); } } }, 'Copiar');
  const connection = [];
  // Conectado con «Conectar con Facebook»: no hay tokens que copiar ni webhook que configurar.
  const viaFacebook = (ch.type === 'messenger' || ch.type === 'instagram') && ch.config.connected_via === 'facebook';
  if (viaFacebook) {
    connection.push(metaChannelPanel(ch, { onChange: render }));
  } else if (ch.type === 'whatsapp') {
    const test = { number: state.me.user.phone || '', text: 'Mensaje de prueba ✅' }; // taste-skill-ignore: texto que llega al WhatsApp del cliente o del equipo
    const box = h('div');
    const setStatus = (s, r) => { const [cls, label] = r?.reconnecting ? ['orange', 'Reconectando'] : STATE_LABEL[s] || ['', s]; status.textContent = label; status.className = `badge ${cls}`; };
    const showConnector = () => fill(box, whatsappConnector(id, { onState: setStatus, onConnected: () => { const nav = state.navigation; const timer = setTimeout(() => { if (nav === state.navigation && root.isConnected) render(); }, 2500); state.timers.push(timer); } }));
    // Por qué se desconectó (si estaba conectado): dice si se reconecta solo o hay que volver a escanear el QR.
    const reasons = {
      logged_out: 'Se cerró la sesión desde el teléfono (se quitó el dispositivo vinculado, o el teléfono estuvo sin internet más de 14 días). Escanea el código QR de nuevo.',
      banned: 'WhatsApp bloqueó o restringió este número. Revisa el teléfono antes de volver a vincularlo.',
      replaced: 'La sesión se abrió en otro lugar (WhatsApp Web u otro servidor). Ciérrala allá y vuelve a vincularlo aquí.',
      connection_lost: 'Se perdió la conexión. Se está intentando recuperar sola; si no vuelve en unos minutos, vincúlalo de nuevo.',
    };
    const downNote = ch.connection_state !== 'open' && ch.down_since
      ? h('p', { class: 'banner warn', role: 'status' }, h('strong', {}, `Desconectado desde ${new Date(ch.down_since).toLocaleString()}. `), reasons[ch.disconnect_reason] || reasons.connection_lost)
      : null;
    if (ch.connection_state === 'open') {
      fill(box,
        h('p', {}, h('span', { class: 'badge green' }, 'Conectado'), ' ',
          ch.config.profile_name ? h('strong', {}, ch.config.profile_name) : null, ch.config.number ? ` · ${fmtPhone(ch.config.number)}` : ''),
        h('div', { class: 'row' },
          h('button', { onclick: async () => { if (await confirmAction('¿Vincular otro número? Se desconecta el actual.')) { if (!(await run(() => api('POST', `/api/channels/${id}/whatsapp/logout`)))) return; showConnector(); } } }, 'Cambiar de número'),
          h('button', { class: 'danger', onclick: async () => { if (await confirmAction('¿Desconectar este WhatsApp? El asistente dejará de responder por aquí.')) { if (!(await run(() => api('POST', `/api/channels/${id}/whatsapp/logout`), 'Desconectado'))) return; render(); } } }, 'Desconectar')));
    } else {
      showConnector();
      if (downNote) box.prepend(downNote);
    }
    connection.push(
      box,
      h('details', { style: 'margin-top:12px' }, h('summary', {}, 'Enviar un mensaje de prueba'),
        h('div', { class: 'grid', style: 'margin-top:10px' }, field('Número (con lada)', text(test, 'number', { placeholder: '5215512345678' })), field('Texto', text(test, 'text'))),
        h('button', { onclick: () => run(() => api('POST', `/api/channels/${id}/whatsapp/test`, test), 'Enviado') }, 'Enviar')),
      h('details', {}, h('summary', {}, 'Opciones avanzadas'),
        h('p', { class: 'small muted' }, 'Si los mensajes no llegan aunque esté conectado, vuelve a registrar el webhook.'),
        h('button', { class: 'small', onclick: setup }, 'Reconfigurar webhook')),
    );
  } else if (ch.type === 'telegram') {
    connection.push(
      h('p', { class: 'muted small' }, 'Al conectar se valida el token y se registra el webhook en Telegram automáticamente.'),
      h('button', { class: 'primary', onclick: setup }, 'Guardar y conectar con Telegram'),
    );
  } else if (ch.type === 'zernio') {
    connection.push(socialConnector(ch, { persist, setup, cfg }));
  } else if (ch.type === 'messenger' || ch.type === 'instagram') {
    connection.push(
      h('ol', { class: 'small' },
        h('li', {}, 'En Meta for Developers, abre tu app → ', ch.type === 'messenger' ? 'Messenger' : 'Instagram', ' → Webhooks.'),
        h('li', {}, 'URL de devolución de llamada: ', h('code', {}, ch.webhook_url), ' ', copyBtn(ch.webhook_url)),
        h('li', {}, 'Token de verificación: ', h('code', {}, ch.config.verify_token), ' ', copyBtn(ch.config.verify_token)),
        h('li', {}, 'Suscríbete a los campos ', h('code', {}, 'messages'), ', ', h('code', {}, 'messaging_postbacks'), ' y ', h('code', {}, 'message_echoes'), '.'),
        h('li', {}, 'Guarda aquí el token y la clave secreta, y pulsa el botón:')),
      h('button', { class: 'primary', onclick: setup }, ch.type === 'messenger' ? 'Guardar, verificar y suscribir la página' : 'Guardar y verificar token'),
    );
  } else if (ch.type === 'email' && (ch.config.mode || 'imap') === 'forward') {
    const addr = ch.config.forward_address;
    connection.push(
      addr
        ? h('div', {},
          h('p', {}, 'Reenvía tu correo a esta dirección:'),
          h('div', { class: 'row' }, h('code', { translate: 'no' }, addr), copyBtn(addr)),
          h('ul', { class: 'small' },
            h('li', {}, 'Gmail: Configuración → Ver todos los ajustes → Reenvío y correo POP/IMAP → Agregar una dirección de reenvío. Gmail manda un código de confirmación: aparecerá aquí abajo en un minuto. Después elige «Reenviar una copia del correo entrante».'),
            h('li', {}, 'Outlook: Configuración → Correo → Reenvío → Habilitar el reenvío, pega la dirección y guarda.'),
            h('li', {}, 'Otro proveedor: busca «reenvío automático» en su configuración.')),
          ch.config.forward_confirmation
            ? h('div', { class: 'banner', role: 'status' }, h('strong', {}, 'Confirmación de Gmail'), h('pre', { class: 'small pre', translate: 'no' }, ch.config.forward_confirmation))
            : null,
          h('p', { class: 'muted small' }, 'El asistente contesta desde esta dirección con tu nombre. Los avisos automáticos, las listas y tus propios correos no se contestan.'))
        : h('p', { class: 'muted small' }, 'Pulsa el botón para crear la dirección a la que reenviarás tu correo.'),
      h('button', { class: 'primary', onclick: setup }, addr ? 'Guardar' : 'Crear la dirección de reenvío'),
    );
  } else if (ch.type === 'email') {
    connection.push(
      h('p', { class: 'muted small' }, 'Al conectar se prueba leer y enviar. Solo se contestan correos nuevos (no los avisos automáticos ni las listas); el buzón se revisa cada minuto.'),
      h('button', { class: 'primary', onclick: setup }, 'Guardar, probar y conectar el correo'),
    );
  } else if (ch.type === 'webchat') {
    connection.push(
      h('p', {}, 'Pega este código antes de ', h('code', {}, '</body>'), ' en el sitio web:'),
      h('pre', { class: 'small pre', style: 'background:var(--bg);padding:10px;border-radius:8px' }, ch.embed_code),
      h('div', { class: 'row' }, copyBtn(ch.embed_code), h('a', { class: 'btn', href: `/webchat-demo.html?channel=${encodeURIComponent(ch.webhook_token)}`, target: '_blank', rel: 'noopener' }, 'Vista previa')),
    );
  }

  root.append(
    h('nav', { class: 'breadcrumb', 'aria-label': 'Ubicación' }, h('a', { href: '#/agentes' }, 'Agentes'), ' / ', h('a', { href: back }, parent?.name || 'Conexiones pendientes de asignar'), ' / ', h('span', {}, ch.name)),
    h('div', { class: 'row between' },
      h('h1', {}, channelIcon(ch.type, ch.config?.platform), ' ', ch.name, ' ', h('span', { class: `badge ${ch.active ? 'green' : ''}` }, ch.active ? 'Activo' : 'Inactivo')),
      h('a', { href: `#/conversations?channel_id=${ch.id}` }, 'Ver conversaciones →')),
    h('p', { class: 'muted' }, ch.label, isSuper() ? ` · ${accountName(ch.account_id)}` : ''),
    ch.type === 'whatsapp' ? h('div', { class: 'card' }, h('div', { class: 'row between' }, h('h2', { style: 'margin:0' }, 'Conexión'), h('span', {}, 'Estado: ', status)), connection, result) : '',
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'General'),
      field('Nombre', text(m, 'name')),
      field('Agente que responde', select(m, 'chatbot_id', [['', '— Sin asistente (solo guarda mensajes) —'], ...accountBots.map((b) => [b.id, b.name])]), 'Un agente puede atender varios teléfonos. Cambiar la asignación conserva los contactos y las conversaciones de esta conexión.'),
      check(m, 'active', 'Activo (si se desactiva, los mensajes se guardan pero no se responden)')),
    ch.type === 'whatsapp'
      ? h('details', { class: 'card' }, h('summary', {}, 'Configuración avanzada de WhatsApp'), h('div', { style: 'margin-top:12px' }, channelConfigFields(ch, cfg)))
      : viaFacebook
        ? (isSuper() ? h('details', { class: 'card' }, h('summary', {}, 'Datos técnicos de Meta'), h('div', { style: 'margin-top:12px' }, channelConfigFields(ch, cfg))) : '')
        : h('div', { class: 'card' }, h('h2', { style: 'margin-top:0' }, 'Configuración'), channelConfigFields(ch, cfg)),
    ch.type === 'whatsapp' ? '' : h('div', { class: 'card' },
      h('div', { class: 'row between' }, h('h2', { style: 'margin:0' }, 'Conexión'), h('span', {}, 'Estado: ', status)),
      ch.type !== 'webchat' && !viaFacebook ? h('p', { class: 'muted small' }, 'Completa los datos necesarios. Al verificar o conectar, primero se guardan y después se valida la conexión.') : null,
      connection,
      result,
      ch.type !== 'webchat' && !viaFacebook ? h('details', { style: 'margin-top:12px' }, h('summary', {}, 'URL del webhook'),
        h('p', {}, h('code', {}, ch.webhook_url), ' ', copyBtn(ch.webhook_url)),
        h('button', { class: 'small', onclick: async () => { if (await confirmAction('¿Generar una nueva URL? La anterior dejará de funcionar y tendrás que volver a conectar.')) { if (!(await run(() => api('POST', `/api/channels/${id}/rotate-token`), 'Nueva URL generada'))) return; render(); } } }, 'Regenerar URL secreta')) : null),
    saveBar(save, h('span', { class: 'row', style: 'margin-left:auto' },
      h('button', { class: 'danger', onclick: async () => {
        if (await ask(`Escribe "${ch.name}" para eliminar el canal y todas sus conversaciones`) === ch.name) {
          if (!(await run(() => api('DELETE', `/api/channels/${id}`), 'Canal eliminado'))) return;
          location.hash = back;
        }
      } }, 'Eliminar canal'))),
  );
  if (ch.type !== 'whatsapp' || ch.connection_state === 'open') refresh();
  else status.textContent = 'preparando…';
}
