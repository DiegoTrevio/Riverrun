import { brand, brandMark, productMark } from './brand.js';
import { limitsText, per, planPrice, totalText } from './billing.js';
import { $app, api, field, fill, h, run, select, state, text, toast } from './core.js';
import { LANGS, currentLang, helpUrl, setLang } from './i18n.js';

const GOOGLE_MSG = {
  cancelado: 'Cancelaste el acceso con Google.',
  error: 'No se pudo iniciar sesión con Google. Intenta de nuevo.',
  'sin-correo': 'Google no confirmó tu correo.',
  desactivada: 'Esta cuenta está desactivada.',
  'solo-contrasena': 'Esta cuenta solo entra con correo y contraseña.',
  'otra-cuenta': 'Tu usuario ya entra con otra cuenta de Google: usa esa o entra con tu contraseña.',
  'sin-cuenta': 'No hay una cuenta con ese correo y el registro está cerrado.',
  demasiados: 'Demasiados intentos, espera un poco.',
  'correo-temporal': 'Usa un correo permanente de tu negocio: no aceptamos correos temporales.',
  off: 'El acceso con Google no está activado.',
};

export function renderLogin() {
  const flash = new URLSearchParams((location.hash.split('?')[1] || '')).get('google');
  if (flash && GOOGLE_MSG[flash]) setTimeout(() => toast(GOOGLE_MSG[flash], true), 0);
  let notice = null;
  try { notice = sessionStorage.getItem('login-notice'); sessionStorage.removeItem('login-notice'); } catch { /* sin storage */ }
  if (notice) setTimeout(() => toast(notice), 0);
  const f = { email: '', password: '' };
  const signupLink = h('p', { class: 'auth-signup' });
  const googleSlot = h('div', {});
  const submit = async (e) => {
    e.preventDefault();
    const ok = await run(() => api('POST', '/api/login', f));
    if (ok) afterLogin(ok);
  };
  publicPage(
    h('form', { class: 'card login', onsubmit: submit },
      h('h1', {}, 'Entra a tu cuenta'),
      h('p', { class: 'auth-sub' }, `Con el correo y la contraseña de tu panel de ${productName()}.`),
      field('Correo', text(f, 'email', { type: 'email', autocomplete: 'username', required: true, placeholder: 'tu@correo.com' })),
      field('Contraseña', text(f, 'password', { type: 'password', autocomplete: 'current-password', required: true })),
      h('p', { class: 'auth-forgot' }, h('a', { href: '#/olvide' }, '¿Olvidaste tu contraseña?')),
      h('button', { class: 'primary wide', type: 'submit' }, 'Entrar'),
      googleSlot,
      signupLink,
    ),
  );
  api('GET', '/api/signup/info').then((i) => {
    const trial = i.trial_days > 0;
    if (i.google_login) fill(googleSlot, h('p', { class: 'auth-or' }, 'o'), h('a', { class: 'btn wide', href: '/oauth/google/login' }, 'Continuar con Google'), h('p', { class: 'muted small' }, trial ? 'Si aún no tienes cuenta, la creas con tu prueba gratuita después de aceptar los términos del servicio.' : 'Si aún no tienes cuenta, la creas después de aceptar los términos del servicio (la activas al contratar tu plan).'));
    if (i.enabled) fill(signupLink, '¿Aún no tienes cuenta? ', h('a', { href: '#/registro' }, trial ? `Crea una gratis (${i.trial_days} días de prueba)` : 'Crea tu cuenta'));
  }).catch(() => undefined);
}

/* ------------------------------ Registro y recuperación (públicas) ------------------------------ */

/**
 * Después de la contraseña, el registro o la invitación falta el segundo paso (escribir el código o configurar la app).
 * `next` es a dónde sigue al terminarlo (el pago ya no se abre desde el registro: va en Mi plan, con el correo verificado).
 */
export function afterLogin(r, next = '#/') {
  state.me = null;
  if (next === '#/') next = loginReturn() || next;
  try { sessionStorage.setItem('after-mfa', next); } catch { /* sin storage */ }
  if (r.mfa === 'verify') location.hash = '#/login/codigo';
  else if (r.mfa === 'enroll') location.hash = '#/login/configurar';
  else location.hash = next;
}

/** A dónde regresar después de entrar (solo la pantalla de conectar un asistente de IA, y solo 10 minutos: lo que dura el pedido). */
function loginReturn() {
  try {
    const saved = JSON.parse(sessionStorage.getItem('login-return') || 'null');
    sessionStorage.removeItem('login-return');
    const fresh = saved && Date.now() - Number(saved.at) < 10 * 60_000;
    return fresh && /^#\/autorizar-ia\?req=[\w-]+$/.test(saved.hash) ? saved.hash : null;
  } catch { return null; }
}

export function publicCard(title, ...kids) {
  publicPage(h('div', { class: 'card login', style: 'max-width:440px' }, h('h1', {}, title), kids));
}

/** El nombre del producto: el de la marca blanca, o Riverrun con la marca de la plataforma. */
const productName = () => (brand.name === 'Panel de Chatbots' ? 'Riverrun' : brand.name);

/** Conversación de ejemplo (no es de un cliente): el asistente cotiza y agenda por WhatsApp. */
const SAMPLE_CHAT = [
  ['in', 'Hola, ¿cuánto cuesta una limpieza dental?', '10:42'],
  ['out', 'Hola, la limpieza cuesta $650 e incluye revisión. ¿Te agendo? Tengo el jueves a las 11:00 o a las 16:30.', '10:42'],
  ['in', 'El jueves a las 4:30 está bien', '10:43'],
  ['out', 'Listo: quedó tu cita el jueves 13 a las 16:30. Un día antes te mando un recordatorio.', '10:43'],
];

/**
 * El campo de color de las pantallas públicas: la marca (logo, o el globo y el nombre), qué hace el producto y una
 * conversación de ejemplo como muestra del producto. En el teléfono queda como franja arriba, sin la conversación.
 */
let chatPlayed = false;
function brandSide() {
  // La conversación se anima la primera vez; al volver a pintar (el registro lo hace al cargar los planes) ya está.
  const played = chatPlayed;
  chatPlayed = true;
  return h('aside', { class: 'auth-brand', 'aria-label': productName() },
    h('div', { class: 'auth-wordmark' }, brand.logo ? h('span', { class: 'auth-logo' }, brandMark(32)) : [productMark(), h('span', {}, productName())]),
    h('div', { class: 'auth-pitch' },
      h('p', { class: 'auth-statement' }, 'Tu WhatsApp atiende solo, de día y de noche.'),
      h('p', { class: 'auth-lede' }, 'Un asistente con la información de tu negocio contesta, cotiza y agenda citas por ti, y te pasa la conversación cuando hace falta una persona.')),
    h('div', { class: `auth-chat${played ? ' played' : ''}`, 'data-ui': '', 'aria-hidden': 'true' },
      h('div', { class: 'auth-chat-head' }, h('strong', {}, 'Consultorio Dental Ávila'), h('span', {}, 'Asistente en línea')),
      SAMPLE_CHAT.map(([side, message, time], i) => h('p', { class: `auth-bubble ${side}`, style: `--i:${i}` }, message, h('time', {}, time)))));
}

/** Las páginas públicas también son un <main>: el título de la pestaña dice dónde estás y el foco empieza en el título. */
function publicPage(card) {
  fill($app, h('main', { id: 'contenido', class: 'auth' }, brandSide(), h('div', { class: 'auth-pane' }, h('div', { class: 'auth-stack' }, card, legalLinks()))));
  const title = card.querySelector('h1');
  if (!title) return;
  document.title = title.textContent === brand.name ? brand.name : `${title.textContent} · ${brand.name}`;
  title.tabIndex = -1;
  title.focus({ preventScroll: true });
}

/** Enlaces a los avisos debajo de cada pantalla pública (entrar, registro, recuperar contraseña). */
function legalLinks() {
  return h('nav', { class: 'auth-legal', 'aria-label': 'Avisos y ayuda' },
    h('a', { href: currentLang() === 'en' ? '/privacy' : '/privacidad' }, 'Aviso de privacidad'), h('a', { href: currentLang() === 'en' ? '/data-protection' : '/proteccion-de-datos' }, 'Protección de datos'), h('a', { href: helpUrl() }, 'Ayuda'),
    langLinks());
}

/** Español · English: cada idioma escrito en su propio idioma (sin traducir), para que lo encuentre quien no lee el otro. */
export function langLinks() {
  return h('span', { class: 'lang-links', translate: 'no' }, LANGS.map(([code, name]) => (code === currentLang()
    ? h('strong', { lang: code, 'aria-current': 'true' }, name)
    : h('a', { href: '#', lang: code, hreflang: code, onclick: (e) => { e.preventDefault(); setLang(code); } }, name))));
}

/**
 * Casilla de aceptación de términos y aviso de privacidad (se guarda como constancia al crear la cuenta), con el aviso
 * simplificado: para qué usamos los datos y dónde está el aviso completo.
 */
function termsCheck(info, f) {
  const privacy = info.privacy_url || (currentLang() === 'en' ? '/privacy' : '/privacidad');
  return h('div', {},
    h('label', { class: 'check small' }, h('input', { type: 'checkbox', onchange: (e) => (f.accept_terms = e.target.checked) }),
      [info.terms_url ? ['Acepto los ', h('a', { href: info.terms_url, target: '_blank', rel: 'noopener' }, 'términos del servicio')] : 'Acepto los términos del servicio',
        ' y el ', h('a', { href: privacy, target: '_blank', rel: 'noopener' }, 'aviso de privacidad'),
        '. Entiendo que WhatsApp se conecta como "dispositivo vinculado" (no es la API oficial) y que los envíos masivos pueden provocar el bloqueo del número.']),
    h('p', { class: 'small muted auth-privacy-note' }, 'Usamos tus datos para crear tu cuenta, darte el servicio, cobrarte y darte soporte. No los usamos para publicidad ni los vendemos. ',
      h('a', { href: privacy, target: '_blank', rel: 'noopener' }, 'Lee el aviso completo'), ' para saber con quién los compartimos y cómo ejercer tus derechos.'));
}

/** Captcha de Cloudflare (solo si el servidor lo activa): guarda su respuesta en f.turnstile_token. */
function captcha(siteKey, f) {
  if (!siteKey) return null;
  const box = h('div', { class: 'captcha' });
  const draw = () => window.turnstile.render(box, { sitekey: siteKey, language: currentLang(), callback: (t) => (f.turnstile_token = t), 'expired-callback': () => (f.turnstile_token = '') });
  if (window.turnstile) setTimeout(draw, 0);
  else {
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.onload = draw;
    document.head.append(s);
  }
  return box;
}

/** Quien entra por primera vez con Google: acepta los términos y nombra su negocio antes de crear la cuenta. */
export async function renderGoogleSignup(token) {
  const navigation = state.navigation;
  let info;
  try {
    info = await api('POST', '/api/signup/google/peek', { token });
  } catch (e) {
    if (navigation !== state.navigation) return;
    return publicCard('Registro con Google', h('p', {}, e?.message || 'El enlace de registro venció.'), h('a', { class: 'btn primary', href: '/oauth/google/login' }, 'Volver a entrar con Google'));
  }
  if (navigation !== state.navigation) return;
  const f = { token, company: info.name ? `Negocio de ${info.name}` : '', business_type: 'otro', accept_terms: false };
  let sending = false;
  const button = h('button', { class: 'primary', type: 'submit' }, 'Crear mi cuenta');
  const submit = async (e) => {
    e.preventDefault();
    if (sending) return;
    if (!f.accept_terms) return toast('Acepta los términos para continuar', true);
    sending = true;
    button.disabled = true;
    const r = await run(() => api('POST', '/api/signup/google', f));
    if (!r) { sending = false; button.disabled = false; return; }
    afterLogin(r, r.account?.status === 'paused' ? '#/plan' : '#/agentes/nuevo');
  };
  publicCard('Termina tu registro',
    h('p', { class: 'muted', style: 'margin-top:0' }, 'Entraste con Google como ', h('strong', {}, info.email), '. Solo falta el nombre de tu negocio y aceptar los términos.'),
    h('form', { class: 'stack', onsubmit: submit },
      field('Nombre de tu negocio', text(f, 'company', { required: true, autocomplete: 'organization' })),
      field('Tipo de negocio', select(f, 'business_type', info.business_types.map((b) => [b.key, b.label]))),
      termsCheck(info, f),
      captcha(info.turnstile_site_key, f),
      button,
      h('p', { class: 'small', style: 'margin:0' }, '¿No eres tú? ', h('a', { href: '#/login' }, 'Volver'))));
}

/** Aceptar una invitación de equipo: con el enlace del correo (elige contraseña) o tras entrar con Google. */
export async function renderInvite(params) {
  const navigation = state.navigation;
  const token = params.get('token') || '';
  const google = params.get('google') || '';
  let info;
  try {
    // El token (o el pase de Google) va en el cuerpo, no en la URL de la API.
    info = await api('POST', '/api/invitation/peek', google ? { google } : { token });
  } catch (e) {
    if (navigation !== state.navigation) return;
    return publicCard('Invitación', h('p', {}, e?.message || 'Esta invitación no es válida.'), h('a', { class: 'btn primary', href: '#/login' }, 'Iniciar sesión'));
  }
  if (navigation !== state.navigation) return;
  const f = { ...(google ? { google } : { token }), name: info.name || '', password: '', confirm: '', accept_terms: false };
  let sending = false;
  const button = h('button', { class: 'primary', type: 'submit' }, google ? 'Unirme con Google' : 'Unirme al equipo');
  const submit = async (e) => {
    e.preventDefault();
    if (sending) return;
    if (!google && f.password !== f.confirm) return toast('Las contraseñas no coinciden', true);
    if (!f.accept_terms) return toast('Acepta los términos para continuar', true);
    sending = true;
    button.disabled = true;
    const { confirm: _c, ...body } = f;
    const r = await run(() => api('POST', '/api/invitation/accept', google ? { ...body, password: undefined } : body));
    if (!r) { sending = false; button.disabled = false; return; }
    afterLogin(r);
  };
  const role = info.role === 'admin' ? 'administrador' : 'agente';
  publicCard(`Únete a ${info.account}`,
    h('p', { class: 'muted', style: 'margin-top:0' }, info.invited_by ? `${info.invited_by} te invitó como ${role}. ` : `Te invitaron como ${role}. `,
      google ? ['Entraste con Google como ', h('strong', {}, info.email), '.'] : ['Tu acceso será con ', h('strong', {}, info.email), '.']),
    h('form', { class: 'stack', onsubmit: submit },
      field('Tu nombre', text(f, 'name', { required: true, autocomplete: 'name' })),
      google ? null : field('Elige tu contraseña', text(f, 'password', { type: 'password', autocomplete: 'new-password', minlength: 12, required: true }), 'Mínimo 12 caracteres; una frase de 3 o 4 palabras funciona bien.'),
      google ? null : field('Repítela', text(f, 'confirm', { type: 'password', autocomplete: 'new-password', minlength: 12, required: true })),
      termsCheck(info, f),
      button,
      info.google_login ? h('a', { class: 'btn', href: '/oauth/google/login', style: 'display:block;text-align:center' }, 'Unirme con Google') : null,
      h('p', { class: 'small', style: 'margin:0' }, '¿Ya tienes cuenta? ', h('a', { href: '#/login' }, 'Inicia sesión'))));
}

/** Elegir plan al registrarse: prueba gratis (si hay) o un plan que se paga al crear la cuenta. */
function planPicker(info, f, onChange) {
  const box = h('div');
  const method = h('div');
  const option = (value, title, price, help) => h('label', { class: 'check plan-option' },
    h('input', { type: 'radio', name: 'signup-plan', value, checked: f.plan === value, onchange: () => { f.plan = value; f.provider = ''; drawMethod(); onChange(); } }),
    h('span', {}, h('strong', {}, title), help ? h('div', { class: 'small muted' }, help) : null),
    price ? h('span', { class: 'plan-price' }, price) : null);
  const drawMethod = () => {
    const providers = info.plans.find((p) => p.key === f.plan)?.providers ?? [];
    if (!f.provider || !providers.some((p) => p.name === f.provider)) f.provider = providers[0]?.name ?? '';
    fill(method, providers.length > 1
      ? field('Forma de pago', h('div', {}, providers.map((p) => h('label', { class: 'check', style: 'margin:4px 0' },
        h('input', { type: 'radio', name: 'signup-provider', value: p.name, checked: f.provider === p.name, onchange: () => { f.provider = p.name; } }), p.label))))
      : null);
  };
  fill(box,
    field('Tu plan', h('div', {},
      info.trial_days > 0 ? option('', `Probar gratis ${info.trial_days} ${info.trial_days === 1 ? 'día' : 'días'}`, '', info.card_required ? 'Agregas tu tarjeta en tu panel y no se cobra nada hasta que termine la prueba.' : 'Sin tarjeta. Contratas cuando quieras desde tu panel.') : null,
      info.plans.map((p) => option(p.key, p.name, `${planPrice(p)} / ${per(p)}`, [p.description, limitsText(p.limits), totalText(p)].filter(Boolean).join(' · ') || 'Sin límites de uso')))),
    method);
  drawMethod();
  return box;
}

export async function renderSignup(params = new URLSearchParams()) {
  const navigation = state.navigation;
  let info;
  try { info = await api('GET', '/api/signup/info'); } catch { info = { enabled: false, business_types: [], plans: [] }; }
  if (navigation !== state.navigation) return;
  if (!info.enabled) return publicCard('Registro cerrado', h('p', {}, 'Por ahora el registro no está disponible.'), h('a', { href: '#/login' }, 'Iniciar sesión'));
  if (info.signup_available === false) return publicCard('Registro cerrado', h('p', {}, 'El registro no está disponible por ahora'), h('a', { href: '#/login' }, 'Iniciar sesión'));
  info.plans = info.plans || [];
  const trial = info.trial_days > 0;
  // Un enlace desde tu página de precios puede traer el plan elegido: #/registro?plan=pro
  const wanted = info.plans.find((p) => p.key === params.get('plan'))?.key;
  const f = { name: '', company: '', business_type: 'otro', email: '', password: '', phone: '', accept_terms: false, website: '', plan: wanted || (trial ? '' : info.plans[0]?.key || ''), provider: '' };
  const button = h('button', { class: 'primary', type: 'submit' });
  // El pago no se abre desde aquí: la cuenta se crea y la tarjeta se agrega en Mi plan (con el correo ya verificado).
  const label = () => (button.textContent = 'Crear mi cuenta');
  label();
  let sending = false;
  const submit = async (e) => {
    e.preventDefault();
    if (sending) return;
    if (!f.accept_terms) return toast('Acepta los términos para continuar', true);
    const { plan, provider, ...rest } = f;
    sending = true;
    button.disabled = true;
    const r = await run(() => api('POST', '/api/signup', { ...rest, ...(plan ? { plan, ...(provider ? { provider } : {}) } : {}) }));
    if (!r) { sending = false; button.disabled = false; return; }
    // Primero configura su verificación en dos pasos; al terminar sigue a Mi plan (si la prueba pide tarjeta) o al asistente.
    afterLogin(r, info.card_required ? `#/plan${plan ? `?plan=${encodeURIComponent(plan)}` : ''}` : '#/agentes/nuevo');
  };
  const intro = info.plans.length
    ? (trial ? `Prueba gratis ${info.trial_days} días${info.card_required ? ' (con tarjeta: no se cobra nada hasta que termine)' : ''} o contrata tu plan desde hoy.` : 'Crea tu cuenta y activa tu plan desde tu panel.')
    : (trial ? `Prueba gratis ${info.trial_days} días.` : `Crea tu cuenta; tu asistente se activa al contratar tu plan${info.support_contact ? ` (escríbenos a ${info.support_contact})` : ''}.`);
  publicCard('Crea tu asistente',
    h('p', { class: 'muted', style: 'margin-top:0' }, `${intro} En unos minutos tu asistente responde por WhatsApp.`),
    h('form', { class: 'stack', onsubmit: submit },
      field('Tu nombre', text(f, 'name', { required: true, autocomplete: 'name' })),
      field('Nombre de tu negocio', text(f, 'company', { placeholder: 'Clínica Sonrisa', required: true, autocomplete: 'organization' })),
      field('Tipo de negocio', select(f, 'business_type', info.business_types.map((b) => [b.key, b.label]))),
      field('Correo', text(f, 'email', { type: 'email', required: true, autocomplete: 'email', placeholder: 'tu@negocio.com' }), 'Te enviaremos un enlace para confirmarlo.'),
      field('Contraseña', text(f, 'password', { type: 'password', autocomplete: 'new-password', minlength: 12, required: true }), 'Mínimo 12 caracteres; una frase de 3 o 4 palabras funciona bien.'),
      field('WhatsApp para avisos (opcional)', text(f, 'phone', { type: 'tel', autocomplete: 'tel', placeholder: '5215512345678' }), 'Ahí te avisamos cuando un cliente pida hablar con una persona.'),
      info.plans.length ? planPicker(info, f, label) : null,
      info.plans.length ? h('p', { class: 'muted small', style: 'margin:0' }, 'Después de confirmar tu correo agregas tu tarjeta en Mi plan, en la página segura de Stripe o Mercado Pago; nunca vemos tu tarjeta. Se renueva cada mes y puedes cancelar cuando quieras.') : null,
      // Campo trampa para bots: oculto para las personas.
      h('div', { style: 'position:absolute;left:-9999px', 'aria-hidden': 'true' }, h('input', { tabindex: '-1', autocomplete: 'off', oninput: (e) => (f.website = e.target.value) })),
      termsCheck(info, f),
      captcha(info.turnstile_site_key, f),
      button,
      h('p', { class: 'small', style: 'margin:0' }, '¿Ya tienes cuenta? ', h('a', { href: '#/login' }, 'Inicia sesión'),
        info.plans.length ? [' · ', h('a', { href: '/precios' }, 'Ver precios y planes')] : null)));
}

export function renderForgot() {
  const f = { email: '' };
  const box = h('div');
  publicCard('Recuperar contraseña', box);
  fill(box, h('form', { class: 'stack', onsubmit: async (e) => {
    e.preventDefault();
    const r = await run(() => api('POST', '/api/forgot-password', f));
    if (r) fill(box, h('p', {}, 'Si el correo está registrado, te enviamos un enlace para elegir una contraseña nueva. Vence en 1 hora.'), h('a', { href: '#/login' }, 'Volver a iniciar sesión'));
  } },
    field('Correo', text(f, 'email', { type: 'email', required: true, autocomplete: 'email' })),
    h('button', { class: 'primary', type: 'submit' }, 'Enviar enlace'),
    h('a', { class: 'small', href: '#/login' }, 'Volver')));
}

export function renderReset(token) {
  const f = { token, password: '', confirm: '' };
  const box = h('div');
  publicCard('Nueva contraseña', box);
  if (!token) return fill(box, h('p', {}, 'El enlace no es válido.'), h('a', { href: '#/olvide' }, 'Pedir uno nuevo'));
  fill(box, h('form', { class: 'stack', onsubmit: async (e) => {
    e.preventDefault();
    if (f.password !== f.confirm) return toast('Las contraseñas no coinciden', true);
    const r = await run(() => api('POST', '/api/reset-password', { token: f.token, password: f.password }));
    if (r) fill(box, h('p', {}, 'Listo, ya puedes entrar con tu contraseña nueva.'), h('a', { class: 'btn primary', href: '#/login' }, 'Iniciar sesión'));
  } },
    field('Contraseña nueva', text(f, 'password', { type: 'password', autocomplete: 'new-password', minlength: 12, required: true }), 'Mínimo 12 caracteres; una frase de 3 o 4 palabras funciona bien.'),
    field('Repítela', text(f, 'confirm', { type: 'password', autocomplete: 'new-password', minlength: 12, required: true })),
    h('button', { class: 'primary', type: 'submit' }, 'Guardar')));
}

/** El enlace que llega al correo nuevo (cambiar el correo desde Mi perfil): al abrirlo se aplica el cambio. */
export async function renderEmailChange(token) {
  const box = h('p', {}, 'Cambiando tu correo…');
  publicCard('Cambiar tu correo', box);
  try {
    await api('POST', '/api/email-change/confirm', { token });
    state.me = null;
    fill(box, 'Tu correo cambió. Entra con tu correo nuevo. ', h('a', { href: '#/login' }, 'Iniciar sesión →'));
  } catch (e) {
    fill(box, e.message, ' ', h('a', { href: '#/login' }, 'Iniciar sesión'));
  }
}

export async function renderVerify(token) {
  const box = h('p', {}, 'Confirmando…');
  publicCard('Confirmar correo', box);
  try {
    await api('POST', '/api/verify-email', { token });
    state.me = null;
    fill(box, 'Tu correo quedó confirmado. ', h('a', { href: '#/empezar' }, 'Continuar →'));
  } catch (e) {
    fill(box, e.message, ' ', h('a', { href: '#/empezar' }, 'Ir al panel'));
  }
}
