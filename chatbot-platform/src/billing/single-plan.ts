/**
 * Plan único de Riverrun: un solo plan mensual con dos precios, 2,500 MXN + IVA (México) y 149 USD sin IVA (Estados
 * Unidos). Lo aplica `./riverrun plan-unico` (src/cli/single-plan.ts): crea o actualiza los dos y apaga los demás planes
 * sin borrarlos (quien ya pagaba uno lo conserva hasta cambiarse).
 *
 * Lo que paga la plataforma por cada negocio: Zernio cobra por red conectada (6 USD al mes en su tarifa más alta) y por
 * mensaje enviado (0.0001 USD), y la IA se corta en `ai_usd_per_month`. Las redes no tienen límite: el precio incluye 5 y
 * cada red de más se cobra aparte (120 MXN + IVA o 7 USD, más que los 6 USD de Zernio; src/billing/social-extras.ts).
 * Los mensajes tampoco tienen límite: con las 5 redes, la IA al tope y 100,000 mensajes enviados cuesta 60 USD de los
 * 149; ver monthCostUsd y docs/plan-unico.md.
 *
 * El Equipo de agentes es un complemento aparte (`team_addon_cents`, sin IVA) que suma `team_ai_usd_per_month` al tope
 * de IA mientras está encendido (src/billing/social-extras.ts › setTeamAddon).
 */
import { withTransaction } from '../db.js';
import type { Limits } from './limits.js';

/** Tarifas de Zernio (zernio.com/pricing, noviembre de 2026): la más alta por red conectada y la de cada mensaje enviado. */
export const ZERNIO_USD_PER_SOCIAL_ACCOUNT = 6;
export const ZERNIO_USD_PER_MESSAGE = 0.0001;

// Sin límite de mensajes ni de redes (decisión de Diego): el tope de IA frena al asistente y las redes de más se cobran.
const LIMITS: Limits = { channels: 10, users: 10, chatbots: 5, storage_mb: 5120 };
const SOCIAL_ACCOUNTS_INCLUDED = 5;
// Con DeepSeek V4 Flash 0731 (unos 0.0007 USD por respuesta), 20 USD alcanzan unas 25,000 respuestas al mes.
const AI_USD_PER_MONTH = 20;
// Equipo de agentes (complemento). PRECIOS PROVISIONALES: el dueño decide el precio final; cambiarlos aquí y volver a
// correr `./riverrun plan-unico`. 1,200 MXN + IVA (1,392 con IVA) o 69 USD al mes, con 15 USD más de IA al mes: aun con el
// Equipo gastando todo su tope cuesta 15 USD de 69 (en pesos, unos 300 de 1,200).
export const TEAM_ADDON_MXN_CENTS = 120_000;
export const TEAM_ADDON_USD_CENTS = 6_900;
export const TEAM_AI_USD_PER_MONTH = 15;
const DESCRIPTION = 'Todo Riverrun para tu negocio: asistente en WhatsApp y redes sociales, cotizaciones, agenda y cobros.';

export interface SinglePlan {
  key: string;
  name: string;
  description: string;
  price: number;
  currency: 'MXN' | 'USD';
  interval: 'month';
  public: boolean;
  limits: Limits;
  ai_usd_per_month: number;
  /** Redes de Zernio incluidas; cada una de más cuesta `social_account_extra_cents` (sin IVA) al mes. */
  social_accounts_included: number;
  social_account_extra_cents: number;
  /** Equipo de agentes: precio del complemento (sin IVA) y la IA que suma al tope mientras está encendido. */
  team_addon_cents: number;
  team_ai_usd_per_month: number;
}

/** Los dos precios del plan. El de dólares queda privado hasta que la versión en inglés lo publique (`usdPublic`). */
export function singlePlans(o: { usdPublic?: boolean } = {}): [SinglePlan, SinglePlan] {
  const base = { name: 'Riverrun', description: DESCRIPTION, interval: 'month' as const, limits: { ...LIMITS }, ai_usd_per_month: AI_USD_PER_MONTH, social_accounts_included: SOCIAL_ACCOUNTS_INCLUDED, team_ai_usd_per_month: TEAM_AI_USD_PER_MONTH };
  return [
    { ...base, key: 'riverrun', price: 2500, currency: 'MXN', public: true, social_account_extra_cents: 12_000, team_addon_cents: TEAM_ADDON_MXN_CENTS },
    { ...base, key: 'riverrun-usd', price: 149, currency: 'USD', public: !!o.usdPublic, social_account_extra_cents: 700, team_addon_cents: TEAM_ADDON_USD_CENTS },
  ];
}

/**
 * Cuánto le cuesta a la plataforma un negocio en un mes, en USD (sin contar el servidor): las redes incluidas a la tarifa
 * más alta de Zernio, los mensajes que envía y la IA en su tope. Las redes extra no cuentan: cada una se cobra aparte
 * por más de lo que cuesta. Sin límite de mensajes, el costo crece 1 USD por cada 10,000 mensajes enviados.
 */
export function monthCostUsd(includedSocialAccounts: number, aiUsd: number, messages: number): number {
  return includedSocialAccounts * ZERNIO_USD_PER_SOCIAL_ACCOUNT + messages * ZERNIO_USD_PER_MESSAGE + aiUsd;
}

/**
 * Crea o actualiza los dos precios del plan y apaga los demás planes activos. Devuelve las claves que apagó. Borra el ID
 * de precio de Stripe que tuvieran: Stripe cobra el monto de este archivo (con IVA si es en pesos), no uno viejo.
 */
export async function applySinglePlan(o: { usdPublic?: boolean } = {}): Promise<{ plans: string[]; deactivated: string[] }> {
  const plans = singlePlans(o);
  return withTransaction(async (c) => {
    for (const [i, p] of plans.entries()) {
      await c.query(
        `INSERT INTO plans (key, name, description, price_cents, currency, active, sort_order, limits, billing_interval, ai_usd_per_month, public,
           social_accounts_included, social_account_extra_cents, team_addon_cents, team_ai_usd_per_month)
         VALUES ($1, $2, $3, $4, $5, true, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (key) DO UPDATE SET name = $2, description = $3, price_cents = $4, currency = $5, active = true, sort_order = $6,
           stripe_price_id = '', limits = $7, billing_interval = $8, ai_usd_per_month = $9, public = $10,
           social_accounts_included = $11, social_account_extra_cents = $12, team_addon_cents = $13, team_ai_usd_per_month = $14`,
        [p.key, p.name, p.description, Math.round(p.price * 100), p.currency, i, JSON.stringify(p.limits), p.interval, p.ai_usd_per_month, p.public,
          p.social_accounts_included, p.social_account_extra_cents, p.team_addon_cents, p.team_ai_usd_per_month],
      );
    }
    const off = await c.query<{ key: string }>(`UPDATE plans SET active = false WHERE active AND NOT (key = ANY($1)) RETURNING key`, [plans.map((p) => p.key)]);
    return { plans: plans.map((p) => p.key), deactivated: off.rows.map((r) => r.key) };
  });
}
