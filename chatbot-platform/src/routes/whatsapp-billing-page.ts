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
export function whatsappBillingNotice(lang: Lang, opts: { missing?: boolean } = {}): string {
  const t = TEXT[lang];
  const b = META_WHATSAPP_BILLING;
  const rows = b.markets.map((m) =>
    `<tr><td>${esc(t.countries[m.country])}</td><td>${price(m.marketing)}</td><td>${price(m.utility)}</td></tr>`).join('');
  const free = b.free_service_per_month.toLocaleString(lang === 'en' ? 'en-US' : 'es-MX');
  return `<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>${esc(t.title)}</title>`
    + `<body style="font:16px/1.5 system-ui;max-width:560px;margin:8vh auto;padding:0 20px">`
    + `<h1 style="font-size:1.4em">${esc(t.title)}</h1>`
    + `<p>${esc(t.intro)}</p>`
    + `<table style="border-collapse:collapse;width:100%;margin:12px 0" cellpadding="6"><caption style="text-align:left;font-weight:600">${esc(t.table)}</caption>`
    + `<thead><tr><th scope="col" style="text-align:left">${esc(t.country)}</th><th scope="col" style="text-align:left">${esc(t.marketing)}</th><th scope="col" style="text-align:left">${esc(t.utility)}</th></tr></thead>`
    + `<tbody>${rows}</tbody></table>`
    + `<p>${esc(t.free(free))}</p><p>${esc(t.noCard)}</p>`
    + `<p><a href="${esc(b.rates_url)}" target="_blank" rel="noopener noreferrer">${esc(t.rates)}</a> · <a href="${esc(b.payment_url)}" target="_blank" rel="noopener noreferrer">${esc(t.pay)}</a></p>`
    + `<form method="post">`
    + (opts.missing ? `<p role="alert" style="color:#b42318">${esc(t.must)}</p>` : '')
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
