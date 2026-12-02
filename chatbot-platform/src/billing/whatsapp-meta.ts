import { queryOne } from '../db.js';

/**
 * Cobro de los mensajes de WhatsApp Business (API oficial, por Zernio). Meta los cobra directo a la cuenta de WhatsApp
 * Business del negocio, con la tarjeta que el negocio puso en Meta; Zernio no los revende y Riverrun no los cobra. Aquí
 * viven los precios que se muestran en el aviso y cómo se reconoce que Meta rechazó un mensaje por falta de pago.
 *
 * Los precios son de lista por mensaje entregado (USD), tomados de la tabla de Zernio vigente desde el 1 de octubre de
 * 2026. Meta los cambia al inicio de cada trimestre: al actualizarlos, cambia también la versión (el aviso se vuelve a
 * aceptar con la versión nueva en la siguiente conexión).
 */

export const META_WHATSAPP_TERMS_VERSION = '2026-10-01';

export interface MetaWhatsappMarket {
  /** País del número del cliente final (Meta cobra según el país de quien recibe). */
  country: 'MX' | 'US';
  /** Plantilla de promoción. */
  marketing: number;
  /** Plantilla de avisos y seguimiento (también autenticación y respuestas después de las gratis). */
  utility: number;
}

export interface MetaWhatsappBilling {
  version: string;
  currency: 'USD';
  markets: readonly MetaWhatsappMarket[];
  /** Respuestas dentro de las 24 h que no se cobran cada mes por número. */
  free_service_per_month: number;
  /** Donde el negocio pone o cambia su tarjeta en Meta. */
  payment_url: string;
  /** Precios oficiales de Meta. */
  rates_url: string;
}

export const META_WHATSAPP_BILLING: Readonly<MetaWhatsappBilling> = Object.freeze({
  version: META_WHATSAPP_TERMS_VERSION,
  currency: 'USD',
  markets: Object.freeze([
    Object.freeze({ country: 'MX', marketing: 0.0397, utility: 0.0085 }),
    Object.freeze({ country: 'US', marketing: 0.025, utility: 0.0034 }),
  ]),
  free_service_per_month: 1000,
  payment_url: 'https://business.facebook.com/billing_hub/payment_settings',
  rates_url: 'https://developers.facebook.com/docs/whatsapp/pricing',
} as const);

/** Código de Meta para "Business eligibility payment issue": la cuenta no tiene un método de pago válido. */
const META_PAYMENT_CODE = '131042';
const PAYMENT_TEXT = /\b131042\b|eligibility payment|payment (method|issue)|m[eé]todo de pago/i;

/** ¿Meta rechazó el mensaje porque la cuenta de WhatsApp Business del negocio no tiene cómo pagar? */
export function isMetaPaymentError(code: unknown, message: unknown): boolean {
  if (code != null && String(code).trim() === META_PAYMENT_CODE) return true;
  return typeof message === 'string' && PAYMENT_TEXT.test(message);
}

/** Registra que el negocio aceptó que Meta le cobra los mensajes (quién, por dónde y qué versión de precios vio). */
export async function recordWhatsappBillingAcceptance(accountId: string, userId: string | null, via: 'panel' | 'link'): Promise<void> {
  await queryOne(`INSERT INTO whatsapp_billing_acceptances (account_id, user_id, via, version) VALUES ($1, $2, $3, $4) RETURNING id`,
    [accountId, userId, via, META_WHATSAPP_TERMS_VERSION]);
}

/** Cuándo aceptó el negocio la versión vigente del aviso (null si no la ha aceptado). */
export async function whatsappBillingAcceptedAt(accountId: string): Promise<string | null> {
  const row = await queryOne<{ at: Date | null }>(
    `SELECT max(accepted_at) AS at FROM whatsapp_billing_acceptances WHERE account_id = $1 AND version = $2`, [accountId, META_WHATSAPP_TERMS_VERSION]);
  return row?.at ? new Date(row.at).toISOString() : null;
}
