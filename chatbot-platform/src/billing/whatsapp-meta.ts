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
const PAYMENT_TEXT = /\b131042\b|business eligibility payment|error related to your payment method/i;

/** ¿Meta rechazó el mensaje porque la cuenta de WhatsApp Business del negocio no tiene cómo pagar? */
export function isMetaPaymentError(code: unknown, message: unknown): boolean {
  const c = code == null ? '' : String(code).trim();
  if (c) return c === META_PAYMENT_CODE;
  // Sin código, solo el texto de Meta para ese error (nunca una frase suelta sobre pagos).
  return typeof message === 'string' && PAYMENT_TEXT.test(message);
}

/** De dónde vino la aceptación (para que sirva como constancia). */
export interface AcceptanceOrigin { ip?: string; userAgent?: string }

/**
 * Registra que el negocio aceptó que Meta le cobra los mensajes (quién, por dónde, desde qué IP y navegador y qué versión
 * de precios vio). Con el enlace de conexión basta una por negocio y versión: volver a enviar el formulario no la repite.
 */
export async function recordWhatsappBillingAcceptance(accountId: string, userId: string | null, via: 'panel' | 'link', origin: AcceptanceOrigin = {}): Promise<void> {
  await queryOne(
    `INSERT INTO whatsapp_billing_acceptances (account_id, user_id, via, version, ip, user_agent)
     SELECT $1, $2, $3, $4, $5, $6
      WHERE $3 = 'panel' OR NOT EXISTS (SELECT 1 FROM whatsapp_billing_acceptances WHERE account_id = $1 AND via = 'link' AND version = $4)
     RETURNING id`,
    [accountId, userId, via, META_WHATSAPP_TERMS_VERSION, String(origin.ip ?? '').slice(0, 64), String(origin.userAgent ?? '').slice(0, 300)]);
}

/** Cuándo aceptó el negocio la versión vigente del aviso (null si no la ha aceptado). */
export async function whatsappBillingAcceptedAt(accountId: string): Promise<string | null> {
  const row = await queryOne<{ at: Date | null }>(
    `SELECT max(accepted_at) AS at FROM whatsapp_billing_acceptances WHERE account_id = $1 AND version = $2`, [accountId, META_WHATSAPP_TERMS_VERSION]);
  return row?.at ? new Date(row.at).toISOString() : null;
}
