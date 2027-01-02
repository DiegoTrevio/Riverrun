import { api, ask, confirmAction, dialog, field, h, run, select, state, toast } from './core.js';
import { icon, networkIcon } from './icons.js';
import { render } from './main.js';
import { needAccount } from './admin.js';
import { connectionKeyCard } from './connection-key.js';
import { connectMetaPublish, metaPublishCard } from './meta-publish.js';
import { setupMenu } from './module-setup.js';
import { isAdmin, isSuper, withAcct } from './session.js';

/**
 * «Conexiones»: las redes del negocio (las cuentas conectadas, quién contesta los mensajes de cada una y el botón para
 * conectar otra), a dónde ir por las demás conexiones y, para la cuenta maestra, la llave que las hace funcionar. El
 * negocio nunca ve llaves ni el nombre o los identificadores del proveedor.
 */

const STATUS = { active: ['green', 'Conectada'], needs_reconnect: ['red', 'Hay que reconectarla'], disconnected: ['red', 'Desconectada'], stale: ['orange', 'Hay que volver a conectarla'] };
const RETURN = {
  ok: 'Listo: la red quedó conectada.',
  not_yours: 'Esa cuenta no pertenece a este negocio. Vuelve a pulsar "Conectar" e inicia sesión con la cuenta correcta.',
  in_use: 'Esa cuenta ya está conectada en otro negocio o conexión.',
  cancelled: 'No se terminó la autorización. Puedes intentarlo de nuevo cuando quieras.',
  wa_app: 'WhatsApp no terminó de registrar tu número. Deja abierta la app WhatsApp Business en tu celular, vuelve a pulsar "Conectar" y escanea el código otra vez.',
  wa_rejected: 'Meta no aceptó el número. Revisa que uses la app WhatsApp Business actualizada (no el WhatsApp normal), apaga el agente de IA de Meta si lo tienes activo y desconecta el número de otras plataformas. Luego vuelve a intentarlo.',
  expired: 'El enlace para conectar venció. Vuelve a pulsar "Conectar".',
  limit: 'Tu plan no permite más redes sociales conectadas. Cámbialo en Ajustes → Mi plan y pagos.',
  error: 'No se pudo completar la conexión. Inténtalo de nuevo; si sigue fallando, avísanos.',
};

/** Lo que permite una red, en palabras simples (con "Conectar con Facebook", los mensajes de Facebook e Instagram van por ahí). */
const can = (n, metaDirect) => [n.dm && !(metaDirect && ['facebook', 'instagram'].includes(n.id)) ? 'mensajes' : null, n.comments ? 'comentarios' : null, n.reviews ? 'reseñas' : null, n.posts ? 'publicaciones' : null, n.analytics ? 'estadísticas' : null].filter(Boolean).join(' · ');

/** Lo que se conecta en otra pantalla, para que todo se encuentre desde aquí. */
function otherConnections() {
  const tile = (href, iconName, title, desc) => h('a', { class: 'tile', href },
    icon(iconName), h('span', { class: 'tile-title' }, h('strong', {}, title)), h('span', { class: 'desc' }, desc), h('span', { class: 'chev' }, icon('chevron-right', 16)));
  return [
    h('h2', { class: 'settings-group' }, 'Otras conexiones'),
    h('div', { class: 'settings-index' },
      tile('#/agentes', 'bot', 'WhatsApp con código QR, chat web y correo', 'Se conectan dentro de cada agente, en su pestaña Conexiones.'),
      setupMenu(state.meta, { admin: isAdmin(), superadmin: isSuper() }).anuncios ? tile('#/anuncios', 'chart', 'Cuentas de anuncios', 'Meta, Google, TikTok y las demás donde pagas publicidad.') : null,
      tile('#/integraciones', 'plug', 'Calendarios y otros sistemas', 'Google Calendar, Outlook y tu propio sistema.')),
  ];
}

export async function viewConnections(root, params = new URLSearchParams()) {
  const networks = state.meta.social_capabilities || [];
  const title = h('h1', {}, 'Conexiones');
  const intro = h('p', { class: 'muted' }, 'Conecta las redes de tu negocio. En las que tienen mensajes directos, tu agente puede contestar.');
  const keyCard = isSuper() ? await connectionKeyCard() : null;
  if (!root.isConnected) return;
  // La cuenta maestra con «Todos los perfiles»: la llave es de toda la plataforma; para conectar redes elige un perfil.
  if (isSuper() && !state.accountId) {
    root.append(title, intro, keyCard);
    needAccount(root);
    return;
  }
  if (!state.meta.zernio_enabled) {
    root.append(title, intro, ...(keyCard ? [keyCard] : [h('p', { class: 'banner warn' }, 'Las redes sociales no están activadas en esta instalación. Pide al administrador que active la conexión con las redes.')]), ...otherConnections());
    return;
  }
  // Al volver de Facebook la dirección dice de qué negocio es: la tarjeta lo elige antes de traer sus redes.
  const directCard = await metaPublishCard(params);
  const [data, bots] = await Promise.all([api('GET', withAcct('/api/social-accounts')), api('GET', withAcct('/api/chatbots'))]);
  if (!root.isConnected) return;
  // `zernio`: el nombre anterior del dato, por si alguien vuelve de una conexión empezada antes de actualizar.
  const code = params.get('conexion') || params.get('zernio');
  const notice = RETURN[code] ? h('p', { class: `banner ${code === 'ok' ? '' : 'warn'}`, role: code === 'ok' ? 'status' : 'alert' }, RETURN[code], code === 'ok' ? [' ', h('a', { href: '#/campanas' }, 'Crear una campaña')] : null) : null;
  const byId = Object.fromEntries(networks.map((n) => [n.id, n]));

  /**
   * Aviso del cobro de WhatsApp: Meta cobra los mensajes directo a la tarjeta del negocio (en su cuenta de WhatsApp
   * Business). Precios de lista que manda el servidor; el negocio marca que lo entiende antes de conectar.
   */
  const billing = data.whatsapp_billing;
  const COUNTRY = { MX: 'México', US: 'Estados Unidos' };
  const usd = (n) => h('span', { translate: 'no' }, `$${n} USD`);
  const billingNotice = (check) => h('section', { class: 'banner warn', 'aria-labelledby': 'wa-billing-title' },
    h('strong', { id: 'wa-billing-title' }, 'Meta cobra los mensajes de WhatsApp a tu tarjeta'),
    h('p', { class: 'small' }, 'Meta cobra los mensajes de WhatsApp directamente a la tarjeta que tu negocio tenga en su cuenta de WhatsApp Business (en Meta). Es un cobro aparte de tu plan y no lo cobramos nosotros.'),
    h('table', { class: 'small' },
      h('caption', {}, 'Precio aproximado por mensaje entregado, según el país de tu cliente'),
      h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'País'), h('th', { scope: 'col' }, 'Promoción'), h('th', { scope: 'col' }, 'Avisos y seguimiento'))),
      h('tbody', {}, billing.markets.map((m) => h('tr', {}, h('td', {}, COUNTRY[m.country] || m.country), h('td', {}, usd(m.marketing)), h('td', {}, usd(m.utility)))))),
    h('p', { class: 'small' }, `Las primeras ${billing.free_service_per_month.toLocaleString()} respuestas de cada mes dentro de las 24 horas desde el último mensaje de tu cliente no se cobran (por número). Sin una tarjeta válida en Meta, WhatsApp deja de enviar tus plantillas y, después de las respuestas gratis, también tus respuestas.`),
    h('p', { class: 'small' },
      h('a', { href: billing.rates_url, target: '_blank', rel: 'noopener noreferrer' }, 'Precios oficiales de Meta'), ' · ',
      h('a', { href: billing.payment_url, target: '_blank', rel: 'noopener noreferrer' }, 'Poner tu tarjeta en Meta')),
    h('label', { class: 'check', style: 'align-items:flex-start' }, check, h('span', {}, 'Entiendo y acepto que Meta cobra estos mensajes a la tarjeta de mi negocio.')));

  /**
   * WhatsApp oficial, guiado: qué se necesita, el aviso del cobro de Meta y si el número sigue en la app WhatsApp
   * Business del teléfono (coexistencia) y qué agente contesta. Devuelve lo elegido, o null si se canceló.
   */
  const whatsappSteps = async () => {
    // Con un solo agente, contesta ese (se ve y se puede cambiar): sin agente, los mensajes solo se guardan.
    const choice = { onboarding: 'business_app', chatbot_id: bots.length === 1 ? bots[0].id : '' };
    const option = (value, title, help) => h('label', { class: 'check', style: 'align-items:flex-start;margin:8px 0' },
      h('input', { type: 'radio', name: 'wa-onboarding', value, checked: choice.onboarding === value, onchange: () => (choice.onboarding = value) }),
      h('span', {}, h('strong', {}, title), h('br'), h('span', { class: 'small muted' }, help)));
    const accept = h('input', { type: 'checkbox', required: true, name: 'wa-billing' });
    const ok = await dialog('Conectar WhatsApp Business (API oficial)', h('div', {},
      h('p', {}, 'Vas a iniciar sesión con Facebook y elegir tu número. Ten a la mano:'),
      h('ul', { class: 'small' },
        h('li', {}, 'El celular con el número, para recibir el código de verificación.'),
        h('li', {}, 'Acceso de administrador a la cuenta de Meta Business de tu negocio (o se crea una en el proceso).'),
        h('li', {}, 'Una tarjeta para pagarle a Meta los mensajes (se pone en tu cuenta de Meta).'),
        h('li', {}, 'Si tu número tiene PIN de verificación en dos pasos, tenlo listo: te lo pediremos después.'),
        h('li', {}, 'Si usas la app WhatsApp Business: actualízala y, si tienes activo el agente de IA de Meta, apágalo antes.')),
      billingNotice(accept),
      h('fieldset', { class: 'field' }, h('legend', {}, '¿Quieres seguir usando la app WhatsApp Business en tu teléfono?'),
        option('business_app', 'Sí, sigo usándola', 'Contestas desde el teléfono y tu agente también responde aquí (los mensajes se ven en los dos lados).'),
        option('api', 'No, solo desde aquí', 'El número queda solo en la API oficial; úsalo si ya está en otra plataforma o es un número nuevo.')),
      field('Contesta sus mensajes', select(choice, 'chatbot_id', [['', 'Nadie: solo se guardan'], ...bots.map((b) => [b.id, b.name])]), 'Puedes cambiarlo después en esta pantalla.')), 'Continuar',
      () => accept.reportValidity());
    return ok && accept.checked ? choice : null;
  };

  const connect = async (platform, chatbotId = '', reconnect = '') => {
    let onboarding;
    if (platform === 'whatsapp' && !reconnect) {
      const choice = await whatsappSteps();
      if (!choice) return;
      onboarding = choice.onboarding;
      chatbotId = choice.chatbot_id;
    }
    const r = await run(() => api('POST', withAcct('/api/social-accounts/connect'), { platform, chatbot_id: chatbotId || null, ...(reconnect ? { reconnect } : {}), ...(onboarding ? { onboarding, accept_meta_billing: true } : {}) }));
    if (!r) return;
    // Mensajes directos con Telegram o Bluesky: se termina en su conexión (código para el bot o contraseña de aplicación).
    if (r.kind === 'channel') { location.hash = `#/agentes/conexion/${r.channel_id}`; return; }
    if (r.authUrl) location.href = r.authUrl;
  };

  const accountCard = (a) => {
    const direct = a.via === 'meta';
    const n = direct ? { label: a.platform === 'facebook' ? 'Facebook' : 'Instagram' } : byId[a.platform] || { label: a.platform };
    const [color, label] = STATUS[a.status] || ['', a.status];
    const avatar = /^https:\/\//.test(a.picture || '')
      ? h('img', { src: a.picture, alt: '', width: 44, height: 44, style: 'border-radius:50%;object-fit:cover', referrerpolicy: 'no-referrer' })
      : h('span', { class: 'net-icon' }, networkIcon(a.platform, 26));
    const agent = a.dm ? h('select', {
      'aria-label': `Quién contesta los mensajes de ${n.label}`,
      onchange: async (e) => { if (await run(() => api('PUT', withAcct(`/api/social-accounts/${a.id}`), { chatbot_id: e.target.value || null }), 'Guardado')) render(); },
    }, h('option', { value: '' }, 'Nadie: solo se guardan'), bots.map((b) => h('option', { value: b.id, selected: a.chatbot_id === b.id }, b.name))) : null;
    // Una fila por red (sin cajas dentro de la tarjeta): ícono, nombre con su estado y, a la derecha, sus acciones. En el
    // celular las acciones bajan a su propia línea para que el nombre nunca se parta letra por letra.
    return h('li', { class: 'social-account' },
      h('div', { class: 'social-account-head' }, avatar,
        h('div', { class: 'social-account-name' },
          h('div', { class: 'social-account-title' }, h('strong', {}, a.display_name || a.username || n.label), h('span', { class: `badge ${color}` }, label)),
          h('div', { class: 'small muted' }, n.label, a.username ? ` · @${a.username}` : '', direct ? ' · Publica directo' : ''),
          a.status === 'active' && a.health?.problem ? h('div', { class: 'small stats-warn' }, icon('alert', 14), ' ', a.health.problem) : null,
          a.meta_payment_issue ? h('div', { class: 'small stats-warn', role: 'alert' }, icon('alert', 14), ' ', 'Meta no está enviando mensajes de este número porque falta una tarjeta válida.', ' ',
            h('a', { href: billing.payment_url, target: '_blank', rel: 'noopener noreferrer' }, 'Poner tu tarjeta en Meta')) : null),
        h('div', { class: 'social-account-actions' },
          a.status !== 'active' || a.health?.reconnect ? h('button', { class: 'small primary', onclick: () => (direct ? connectMetaPublish() : connect(a.platform, a.chatbot_id, a.id)) }, 'Reconectar') : null,
          a.platform === 'whatsapp' ? h('a', { class: 'btn small', href: `#/conexiones/whatsapp/${a.id}` }, 'Plantillas') : null,
          a.platform === 'whatsapp' ? h('button', { class: 'small', title: 'Si tu número tiene verificación en dos pasos y no salen los mensajes', onclick: async () => {
            const pin = await ask('PIN de verificación en dos pasos de tu número (6 dígitos)', '', { title: 'PIN de WhatsApp', accept: 'Registrar' });
            if (pin === null) return;
            await run(() => api('POST', withAcct(`/api/social-accounts/${a.id}/whatsapp-pin`), { pin: pin.trim() }), 'Número registrado con tu PIN');
          } }, 'PIN') : null,
          h('button', { class: 'small danger', onclick: async () => {
            if (!(await confirmAction(`¿Desconectar ${n.label}${a.username ? ` (@${a.username})` : ''}? ${direct ? 'Lo que tengas programado para esta cuenta ya no saldrá.' : 'Dejarás de recibir sus mensajes y comentarios aquí.'}`))) return;
            if (await run(() => api('POST', withAcct(`/api/social-accounts/${a.id}/disconnect`)), 'Desconectada')) render();
          } }, 'Desconectar'))),
      a.dm || n.comments || n.reviews ? h('div', { class: 'social-account-body' },
        a.dm ? field('Contesta sus mensajes', agent, a.chatbot_id ? 'Tu agente responde los mensajes directos de esta cuenta.' : 'Elige un agente para que conteste los mensajes directos.') : null,
        n.comments || n.reviews ? commentSettings(a, n) : null) : null);
  };

  /** Comentarios y reseñas de la cuenta: qué hace la IA y cómo avisa al equipo. */
  const commentSettings = (a, n) => {
    const s = { mode: 'suggest', chatbot_id: '', max_per_hour: 10, alerts: 'digest', ...(a.comment_settings || {}) };
    s.chatbot_id = s.chatbot_id || '';
    const what = n.comments && n.reviews ? 'comentarios y reseñas' : n.comments ? 'comentarios' : 'reseñas';
    return h('details', { class: 'social-comments-settings', style: 'margin-top:8px' },
      h('summary', {}, `Respuestas a ${what}`),
      h('div', { class: 'stack', style: 'margin-top:8px' },
        field('La IA', select(s, 'mode', [['suggest', 'Sugiere la respuesta cuando la pides'], ['auto', 'Contesta sola lo positivo (lo demás te lo deja)'], ['off', 'No hace nada: solo se guardan']]),
          'Nunca contesta sola quejas, reseñas de 3 estrellas o menos, mensajes delicados ni lo que lleva más de 7 días.'),
        field('Con la información y el estilo de', select(s, 'chatbot_id', [['', 'El agente de esta cuenta (o el primero)'], ...bots.map((b) => [b.id, b.name])])),
        field('Máximo de respuestas automáticas por hora', h('input', { type: 'number', min: 1, max: 30, value: s.max_per_hour, oninput: (e) => (s.max_per_hour = Number(e.target.value) || 1) })),
        field('Avisos al equipo', select(s, 'alerts', [['digest', 'Un resumen cada 15 minutos con lo nuevo'], ['off', 'Sin resumen (las reseñas malas siempre avisan)']])),
        h('div', { class: 'row' },
          h('button', { class: 'small', onclick: () => run(() => api('PUT', withAcct(`/api/social-accounts/${a.id}/comment-settings`), { ...s, chatbot_id: s.chatbot_id || null }), 'Guardado') }, 'Guardar'),
          h('a', { href: `#/comentarios?red=${encodeURIComponent(a.platform)}`, class: 'small' }, 'Ver comentarios →'))));
  };

  root.append(
    title, intro,
    notice,
    // Al volver de Facebook, lo que falta por hacer va primero.
    params.has('directo') || params.has('directo_error') ? directCard : null,
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Tus redes conectadas'),
      data.accounts.length ? h('ul', { class: 'social-accounts' }, data.accounts.map(accountCard)) : h('p', { class: 'muted' }, 'Todavía no conectas ninguna red. Elige una abajo: se conecta en un minuto, sin copiar llaves.'),
      data.limit?.max ? h('p', { class: 'small muted', style: 'margin-bottom:0' }, `Usas ${data.limit.used} de ${data.limit.max} redes que incluye tu plan.`) : null,
      data.accounts.length ? h('p', { class: 'small', style: 'margin-bottom:0' }, h('a', { href: '#/estadisticas/redes' }, 'Ver sus estadísticas →')) : null),
    h('div', { class: 'card' },
      h('h2', { style: 'margin-top:0' }, 'Conectar otra red'),
      // Todas las redes se conectan aquí. Si la instalación todavía tiene la app de Meta, solo se avisa que sus
      // mensajes de Facebook e Instagram llegan por otro lado (sin mandar a la persona a ese camino).
      data.meta_direct ? h('p', { class: 'small muted' }, 'En esta instalación, los mensajes de Facebook e Instagram todavía llegan por otra conexión; aquí se usan para comentarios, publicaciones y estadísticas.') : null,
      h('div', { class: 'social-catalog' }, networks.map((n) => h('button', { class: 'social-network', onclick: () => connect(n.id) },
        h('span', { class: 'net-icon' }, networkIcon(n.id, 22)),
        h('span', { class: 'social-network-text' }, h('strong', {}, n.label), h('span', { class: 'small muted' }, can(n, data.meta_direct))))))),
    params.has('directo') || params.has('directo_error') ? null : directCard,
    keyCard,
    ...otherConnections(),
  );
  if (code) history.replaceState(null, '', '#/conexiones');
  if (code === 'ok') toast(RETURN.ok);
}
