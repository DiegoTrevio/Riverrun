/**
 * Aviso del cobro de Meta en el enlace de conexión de WhatsApp (sin sesión): quien abre el enlace lo lee, marca la casilla
 * y solo entonces sigue a autorizar su número. En español o en inglés, según el navegador.
 */
import { META_WHATSAPP_BILLING } from '../billing/whatsapp-meta.js';
import type { Lang } from '../locale.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const price = (n: number) => `$${n.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')} USD`;

const TEXT = {
  es: {
    title: 'Antes de conectar WhatsApp Business',
    ready: 'Ten a la mano',
    items: [
      'El celular con el número que vas a conectar.',
      'Tu Facebook, con acceso de administrador a la cuenta de Meta Business de tu negocio (o se crea una en el proceso).',
      'Una tarjeta para pagarle a Meta los mensajes.',
      'Si usas la app WhatsApp Business: actualízala y, si tienes activo el agente de IA de Meta, apágalo antes.',
    ],
    app: '¿Quieres seguir usando este número en la app WhatsApp Business de tu celular?',
    keep: 'Sí, sigo usándola', keepHelp: 'El número debe estar ya en la app WhatsApp Business (no en el WhatsApp normal). Ábrela al menos una vez cada 14 días para que no se desconecte.',
    move: 'No, o es un número nuevo', moveHelp: 'El número queda solo en la plataforma y deja de funcionar en la app del celular.',
    intro: 'Meta cobra los mensajes de WhatsApp directamente a la tarjeta que tu negocio tenga en su cuenta de WhatsApp Business (en Meta). Es un cobro aparte de tu plan y no lo cobramos nosotros.',
    table: 'Precio aproximado por mensaje entregado, según el país de tu cliente',
    country: 'País', marketing: 'Promoción', utility: 'Avisos y seguimiento',
    countries: { MX: 'México', US: 'Estados Unidos' },
    free: (n: string) => `Las primeras ${n} respuestas de cada mes dentro de las 24 horas desde el último mensaje de tu cliente no se cobran (por número).`,
    noCard: 'Sin una tarjeta válida en Meta, WhatsApp deja de enviar tus plantillas y, después de las respuestas gratis, también tus respuestas.',
    rates: 'Precios oficiales de Meta', pay: 'Poner tu tarjeta en Meta',
    accept: 'Entiendo y acepto que Meta cobra estos mensajes a la tarjeta de mi negocio.',
    go: 'Aceptar y continuar', must: 'Marca la casilla para continuar.',
    next: 'Listo. Te llevamos a Meta para autorizar tu número.', link: 'Si no avanza sola, toca aquí para continuar',
  },
  en: {
    title: 'Before you connect WhatsApp Business',
    ready: 'Have this ready',
    items: [
      'The phone with the number you are connecting.',
      "Your Facebook login, with admin access to your business's Meta Business account (or one is created along the way).",
      'A card to pay Meta for messages.',
      "If you use the WhatsApp Business app: update it and, if Meta's AI agent is on, turn it off first.",
    ],
    app: 'Do you want to keep using this number in the WhatsApp Business app on your phone?',
    keep: 'Yes, I still use it', keepHelp: 'The number must already be in the WhatsApp Business app (not regular WhatsApp). Open it at least once every 14 days so it stays connected.',
    move: "No, or it's a new number", moveHelp: 'The number works only on the platform and stops working in the phone app.',
    intro: 'Meta charges WhatsApp messages directly to the card your business has on its WhatsApp Business account (at Meta). This is separate from your plan, and we do not collect it.',
    table: "Approximate price per delivered message, by your customer's country",
    country: 'Country', marketing: 'Marketing', utility: 'Updates and follow-ups',
    countries: { MX: 'Mexico', US: 'United States' },
    free: (n: string) => `The first ${n} replies each month within 24 hours of your customer's last message are free (per number).`,
    noCard: 'Without a valid card at Meta, WhatsApp stops sending your templates and, after the free replies, your replies too.',
    rates: "Meta's official prices", pay: 'Add your card at Meta',
    accept: 'I understand and agree that Meta charges these messages to my business card.',
    go: 'Agree and continue', must: 'Check the box to continue.',
    next: 'Done. Taking you to Meta to authorize your number.', link: "If it doesn't move on its own, tap here to continue",
  },
} as const;

/** Página del aviso con el formulario de aceptación (se envía a la misma dirección del enlace). */
export function whatsappBillingNotice(lang: Lang, opts: { missing?: boolean; onboarding?: 'api' | 'business_app' } = {}): string {
  const t = TEXT[lang];
  const b = META_WHATSAPP_BILLING;
  const rows = b.markets.map((m) =>
    `<tr><td>${esc(t.countries[m.country])}</td><td>${price(m.marketing)}</td><td>${price(m.utility)}</td></tr>`).join('');
  const option = (value: 'api' | 'business_app', label: string, help: string) =>
    `<p><label style="display:flex;gap:8px;align-items:flex-start"><input type="radio" name="onboarding" value="${value}"${(opts.onboarding ?? 'business_app') === value ? ' checked' : ''} style="margin-top:5px"> `
    + `<span><strong>${esc(label)}</strong><br>${esc(help)}</span></label></p>`;
  const free = b.free_service_per_month.toLocaleString(lang === 'en' ? 'en-US' : 'es-MX');
  return `<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>${esc(t.title)}</title>`
    + `<body style="font:16px/1.5 system-ui;max-width:560px;margin:8vh auto;padding:0 20px">`
    + `<h1 style="font-size:1.4em">${esc(t.title)}</h1>`
    + `<h2 style="font-size:1.1em">${esc(t.ready)}</h2><ul>${t.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`
    + `<p>${esc(t.intro)}</p>`
    + `<table style="border-collapse:collapse;width:100%;margin:12px 0" cellpadding="6"><caption style="text-align:left;font-weight:600">${esc(t.table)}</caption>`
    + `<thead><tr><th scope="col" style="text-align:left">${esc(t.country)}</th><th scope="col" style="text-align:left">${esc(t.marketing)}</th><th scope="col" style="text-align:left">${esc(t.utility)}</th></tr></thead>`
    + `<tbody>${rows}</tbody></table>`
    + `<p>${esc(t.free(free))}</p><p>${esc(t.noCard)}</p>`
    + `<p><a href="${esc(b.rates_url)}" target="_blank" rel="noopener noreferrer">${esc(t.rates)}</a> · <a href="${esc(b.payment_url)}" target="_blank" rel="noopener noreferrer">${esc(t.pay)}</a></p>`
    + `<form method="post">`
    + (opts.missing ? `<p role="alert" style="color:#b42318">${esc(t.must)}</p>` : '')
    + `<fieldset style="border:1px solid #bbb;border-radius:8px;margin:16px 0"><legend style="font-weight:600">${esc(t.app)}</legend>${option('business_app', t.keep, t.keepHelp)}${option('api', t.move, t.moveHelp)}</fieldset>`
    + `<p><label style="display:flex;gap:8px;align-items:flex-start"><input type="checkbox" name="accept" value="1" required style="margin-top:5px"> <span>${esc(t.accept)}</span></label></p>`
    + `<button type="submit" style="font:inherit;padding:10px 18px">${esc(t.go)}</button></form>`;
}

/** Después de aceptar: lleva sola a la autorización (y deja el enlace por si el navegador no avanza). */
export function continueToMeta(lang: Lang, url: string): string {
  const t = TEXT[lang];
  const u = esc(url);
  return `<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta http-equiv="refresh" content="0;url=${u}"><title>${esc(t.title)}</title>`
    + `<body style="font:16px/1.5 system-ui;max-width:440px;margin:15vh auto;padding:0 20px;text-align:center">`
    + `<p>${esc(t.next)}</p><p><a href="${u}">${esc(t.link)}</a></p>`;
}
