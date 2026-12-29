import { mpCardKey, mpCardKeyLegacy } from './trial-claims.js';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { platformSecret } from '../platform-secrets.js';
import { credentialAllowed } from '../outbound-guard.js';
import { chargeCents, extraChargeCents, teamChargeCents } from './tax.js';
import { acceptedPriceOf, type AcceptedPrice } from './accepted-price.js';
import { ProviderError, WebhookError, type BillingProvider, type DisputeInfo, type PaymentInfo, type SubStatus, type Plan, type SubscriptionState, type WebhookResult } from './types.js';

const cfg = () => config.billing.mercadopago;
/** Prefijo de las credenciales de prueba de Mercado Pago. Las de producción empiezan por APP_USR-. */
const TEST_TOKENS = ['TEST-'];

async function call(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown): Promise<any> {
  if (!credentialAllowed(cfg().accessToken, TEST_TOKENS)) throw new ProviderError('Mercado Pago: en este entorno (OUTBOUND_MODE=sandbox) solo se usan credenciales de prueba');
  const res = await fetch(cfg().apiUrl + path, {
    method,
    headers: { authorization: `Bearer ${cfg().accessToken}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  }).catch((e) => {
    // Sin respuesta (red, DNS o tiempo agotado): se informa como falla del proveedor, igual que un error HTTP.
    throw new ProviderError(e?.name === 'TimeoutError' ? 'Mercado Pago no respondió a tiempo' : 'No se pudo conectar con Mercado Pago');
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new ProviderError(`Mercado Pago: ${data?.message ?? `HTTP ${res.status}`}`, res.status);
  return data;
}

const STATUS: Record<string, SubStatus> = { authorized: 'active', pending: 'incomplete', paused: 'past_due', cancelled: 'canceled' };

/** La referencia externa lleva cuenta y plan: "cuenta:plan". */

/** Secreto de firma de los avisos: el de la variable de entorno o el que se pegó en Planes y cobro. */
export const mpWebhookSecret = () => cfg().webhookSecret || platformSecret('mercadopago_webhook_secret');
/** Temas a activar en Mercado Pago → Tus integraciones → Webhooks (no se pueden suscribir por la API). */
export const MP_WEBHOOK_TOPICS = [
  ['subscription_preapproval', 'Planes y suscripciones: suscripciones'],
  ['subscription_authorized_payment', 'Planes y suscripciones: pagos autorizados'],
  ['payment', 'Pagos'],
  ['chargebacks', 'Contracargos'],
] as const;

export const reference = (accountId: string, planKey: string) => `${accountId}:${planKey}`;

/** Lo que cobra la suscripción: `centavos:moneda:meses` ('' si Mercado Pago no informa alguno de los tres). */
export function preapprovalPriceRef(p: any): string {
  const ar = p?.auto_recurring ?? {};
  if (ar.transaction_amount === undefined || !ar.currency_id || ar.frequency === undefined) return '';
  const months = Math.round(ar.frequency_type === 'days' ? Number(ar.frequency) / 30 : Number(ar.frequency));
  return `${Math.round(Number(ar.transaction_amount) * 100)}:${String(ar.currency_id).toUpperCase()}:${months}`;
}

/**
 * La referencia externa la puede cambiar quien tenga acceso a la cuenta de Mercado Pago: el plan que dice solo vale si
 * lo que se cobra corresponde (monto no menor al del plan, misma moneda y periodicidad; PAY-7). Si no, queda '' (no
 * cambia el plan) y se anota en `planMismatch`.
 */
export function planFromPreapproval(p: any, planKey: string, plans: Plan[] | undefined, accepted?: AcceptedPrice): { key: string; mismatch: string } {
  if (!planKey || !plans) return { key: planKey, mismatch: '' };
  const plan = plans.find((x) => x.key === planKey);
  if (!plan) return { key: '', mismatch: `el plan ${planKey} no existe` };
  // Quien ya aceptó este mismo cobro (monto, moneda y periodo) conserva su plan aunque el plan haya subido de precio (PAY-28).
  if (accepted?.ref && accepted.planKey === plan.key && preapprovalPriceRef(p) === accepted.ref) return { key: plan.key, mismatch: '' };
  const ar = p.auto_recurring ?? {};
  if (ar.currency_id && String(ar.currency_id).toUpperCase() !== plan.currency.toUpperCase()) return { key: '', mismatch: `la moneda (${ar.currency_id}) no es la del plan ${plan.key}` };
  const months = ar.frequency_type === 'days' ? Number(ar.frequency) / 30 : Number(ar.frequency ?? 0);
  if (ar.frequency !== undefined && Math.round(months) !== (plan.billing_interval === 'year' ? 12 : 1)) return { key: '', mismatch: `la periodicidad (${ar.frequency} ${ar.frequency_type ?? ''}) no es la del plan ${plan.key}` };
  if (ar.transaction_amount !== undefined && Math.round(Number(ar.transaction_amount) * 100) < chargeCents(plan)) return { key: '', mismatch: `el monto (${ar.transaction_amount}) es menor que el del plan ${plan.key}` };
  return { key: plan.key, mismatch: '' };
}

export function stateFromPreapproval(p: any, plans?: Plan[], accepted?: AcceptedPrice): SubscriptionState {
  const [accountId, refPlan] = String(p.external_reference ?? '').split(':');
  const fromRef = planFromPreapproval(p, refPlan ?? '', plans, accepted);
  const next = p.next_payment_date ? new Date(p.next_payment_date) : null;
  const start = p.auto_recurring?.start_date ? new Date(p.auto_recurring.start_date) : null;
  return {
    provider: 'mercadopago',
    accountId: accountId || null,
    customerId: String(p.payer_id ?? ''),
    subscriptionId: String(p.id),
    planKey: fromRef.key,
    ...(preapprovalPriceRef(p) ? { priceRef: preapprovalPriceRef(p) } : {}),
    ...(fromRef.mismatch ? { planMismatch: fromRef.mismatch } : {}),
    status: STATUS[p.status] ?? 'incomplete',
    periodEnd: next && !Number.isNaN(next.getTime()) ? next : null,
    cancelAtPeriodEnd: false,
    trialEnd: p.status === 'authorized' && start && start.getTime() > Date.now() ? start : null,
    cardKey: null,
    collectionPaused: p.status === 'paused',
  };
}

/** La suscripción y, si su primer cobro es a futuro (una prueba), la huella de su tarjeta (para una prueba por tarjeta). */
async function readPreapproval(id: string, plans?: Plan[]): Promise<{ p: any; state: SubscriptionState }> {
  const p = await call('GET', `/preapproval/${encodeURIComponent(id)}`);
  const state = stateFromPreapproval(p, plans, await acceptedPriceOf('mercadopago', String(p.id)));

  if (state.trialEnd && p.card_id && p.payer_id) {
    // Sin la tarjeta no hay prueba (PAY-17): un fallo pasajero de la consulta se reintenta antes de rendirse.
    let card: any = null;
    for (let i = 0; i < 3 && !card; i++) {
      if (i) await new Promise((r) => setTimeout(r, 500 * i));
      card = await call('GET', `/v1/customers/${encodeURIComponent(String(p.payer_id))}/cards/${encodeURIComponent(String(p.card_id))}`).catch(() => null);
    }
    state.cardKey = card ? mpCardKey(card) : null;
    // Se buscan también las marcas del formato anterior (con el documento del titular); solo se guarda `cardKey`.
    state.cardKeys = card && state.cardKey ? [...new Set([state.cardKey, mpCardKeyLegacy(card)!])] : [];
  }
  return { p, state };
}

/** Cobro de un pago autorizado de la suscripción (null si todavía no se cobra o se rechazó). */
export function paymentFromAuthorized(pay: any): PaymentInfo | null {
  const total = Math.round(Number(pay.transaction_amount ?? 0) * 100);
  if (!pay.id || pay.payment?.status !== 'approved' || !(total > 0)) return null;
  const at = new Date(pay.debit_date ?? pay.last_modified ?? pay.date_created ?? Date.now());
  const paidAt = Number.isNaN(at.getTime()) ? new Date() : at;
  return {
    paymentId: String(pay.id),
    chargeRef: String(pay.payment?.id ?? ''),
    subscriptionId: String(pay.preapproval_id ?? ''),
    totalCents: total,
    currency: String(pay.currency_id ?? 'MXN').toUpperCase(),
    paidAt,
    periodStart: paidAt,
    periodEnd: null,
  };
}

/** Contracargo de un pago: status_detail "reimbursed" = se le devolvió el dinero a la plataforma (ganado); "settled" = perdido. */
export function disputeFromPayment(p: any): DisputeInfo | null {
  if (p.status !== 'charged_back') return null;
  const detail = String(p.status_detail ?? '');
  return {
    disputeId: `cb_${p.id}`,
    chargeRefs: [String(p.id ?? '')].filter(Boolean),
    status: detail === 'reimbursed' ? 'won' : detail === 'settled' ? 'lost' : 'open',
    amountCents: Math.round(Number(p.transaction_amount ?? 0) * 100),
    url: 'https://www.mercadopago.com.mx/activities',
  };
}

/** Pagos autorizados de una suscripción, del más reciente al más antiguo. */
async function authorizedPayments(preapprovalId: string): Promise<any[]> {
  const r = await call('GET', `/authorized_payments/search?${new URLSearchParams({ preapproval_id: preapprovalId })}`);
  const list: any[] = r.results ?? r.elements ?? [];
  return list.sort((a, b) => new Date(b.date_created ?? 0).getTime() - new Date(a.date_created ?? 0).getTime());
}

const MP_DAY = 86400_000;
const FAILED = ['rejected', 'cancelled'];

/**
 * ¿Este cobro no se pagó? El estado del cobro no basta: Mercado Pago lo deja en «recycling» mientras reintenta y en
 * «processed» tanto si se cobró como si agotó los intentos. Manda el del pago con la tarjeta.
 */
const chargeFailed = (pay: any): boolean =>
  pay?.payment?.status !== 'approved' && (FAILED.includes(String(pay?.payment?.status)) || FAILED.includes(String(pay?.status)));

/** El último cobro que se intentó (el siguiente, solo programado, no cuenta) no se pagó. */
const lastChargeFailed = (pays: any[]): boolean => chargeFailed(pays.find((x) => x.payment || x.status !== 'scheduled'));

/** Cuándo empezó (o empieza) a cobrar la suscripción; null si Mercado Pago no lo informa. */
const startOf = (p: any): Date | null => validDate(p.auto_recurring?.start_date ?? p.date_created);

/** Mercado Pago confirma que nunca cobró (charged_quantity = 0) y ya pasaron 3 días: antes, el primer cobro puede ir en camino. */
function neverCharged(p: any, pays: any[], now: Date): boolean {
  const start = startOf(p);
  return Number(p.summarized?.charged_quantity) === 0 && !pays.some((x) => x.payment?.status === 'approved')
    && !!start && start.getTime() < now.getTime() - 3 * MP_DAY;
}

function validDate(v: unknown): Date | null {
  const d = v ? new Date(v as string) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
}

/** La fecha más un periodo de la suscripción (31 de enero + 1 mes = 28 de febrero); null si no se sabe cada cuánto cobra. */
function plusPeriod(from: Date, ar: any): Date | null {
  const n = Number(ar?.frequency);
  if (!(n > 0)) return null;
  if (ar.frequency_type === 'days') return new Date(from.getTime() + n * MP_DAY);
  const d = new Date(from);
  d.setUTCMonth(d.getUTCMonth() + n);
  if (d.getUTCDate() !== from.getUTCDate()) d.setUTCDate(0);
  return d;
}

/**
 * Hasta cuándo está pagada una suscripción cancelada. `next_payment_date` es la fecha del siguiente cobro, no la de lo
 * pagado, y Mercado Pago no documenta si avanza cuando uno se rechaza: con el último cobro sin pagar, lo pagado termina
 * un periodo después del último cobro aprobado o, si nunca se aprobó ninguno, cuando empezaron los cobros.
 */
export function paidUntil(p: any, pays: any[], next: Date | null, now: Date): Date | null {
  const start = startOf(p);
  // Al cancelar se puede anular el cobro siguiente, que nadie intentó: eso no es un pago rechazado.
  const tried = pays.filter((x) => x.payment || x.status !== 'cancelled');
  // El primer cobro todavía no llega (prueba, o una sustitución con el periodo anterior ya pagado): no debe nada.
  if (!start || start > now || !(lastChargeFailed(tried) || neverCharged(p, pays, now))) return next;
  const approved = pays.filter((x) => x.payment?.status === 'approved').map((x) => validDate(x.debit_date ?? x.date_created)).filter((d): d is Date => !!d);
  // Mercado Pago dice que sí cobró, pero ese cobro no viene en la lista: sin saber cuándo, no se recorta.
  if (!approved.length && Number(p.summarized?.charged_quantity) > 0) return next;
  const end = approved.length ? plusPeriod(new Date(Math.max(...approved.map((d) => d.getTime()))), p.auto_recurring) : start;
  return end && (!next || end < next) ? end : next;
}

/**
 * Firma de Mercado Pago: x-signature = "ts=...,v1=..."; v1 es HMAC-SHA256 de
 * "id:<data.id>;request-id:<x-request-id>;ts:<ts>;" con la clave secreta del webhook.
 */
export function verifySignature(opts: { signature?: string; requestId?: string; dataId?: string; secret: string; now?: number }) {
  const { signature, requestId, dataId, secret } = opts;
  if (!signature || !secret) throw new WebhookError('Falta la firma de Mercado Pago');
  // El id y el x-request-id van en la firma: sin ellos no hay nada firmado que procesar (PAY-15).
  if (!dataId || !requestId) throw new WebhookError('Firma de Mercado Pago incompleta');
  const parts = Object.fromEntries(signature.split(',').map((p) => p.trim().split('=') as [string, string]));
  if (!parts.ts || !parts.v1) throw new WebhookError('Firma de Mercado Pago inválida');
  const id = dataId && /^[a-z0-9]+$/i.test(dataId) ? dataId.toLowerCase() : dataId ?? '';
  const manifest = `${id ? `id:${id};` : ''}${requestId ? `request-id:${requestId};` : ''}ts:${parts.ts};`;
  const expected = crypto.createHmac('sha256', secret).update(manifest).digest();
  const got = Buffer.from(parts.v1, 'hex');
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) throw new WebhookError('Firma de Mercado Pago inválida');
  const ts = Number(parts.ts);
  // El ts puede venir en milisegundos o segundos; 5 minutos contra reenvíos, como Stripe (PAY-15; antes, 1 hora).
  const ms = ts > 1e12 ? ts : ts * 1000;
  if (Math.abs((opts.now ?? Date.now()) - ms) > 300_000) throw new WebhookError('Firma de Mercado Pago vencida');
}

export const mercadopago: BillingProvider = {
  name: 'mercadopago',
  label: 'Mercado Pago',
  // Con una credencial de producción en sandbox no se ofrece el pago: no se puede completar.
  enabled: () => !!(cfg().accessToken && mpWebhookSecret()) && credentialAllowed(cfg().accessToken, TEST_TOKENS),
  // Mercado Pago México solo cobra en pesos: un plan en dólares se paga con Stripe.
  supportsPlan: (plan) => plan.currency.toUpperCase() === 'MXN',

  async createCheckout({ accountId, email, plan, successUrl, startAt }) {
    const p = await call('POST', '/preapproval', {
      reason: plan.name,
      external_reference: reference(accountId, plan.key),
      payer_email: email,
      back_url: successUrl,
      status: 'pending',
      auto_recurring: {
        frequency: plan.billing_interval === 'year' ? 12 : 1, frequency_type: 'months', transaction_amount: chargeCents(plan) / 100, currency_id: plan.currency,
        // Sustitución: el primer cobro es cuando termina el periodo ya pagado (no se cobra dos veces).
        ...(startAt && startAt.getTime() > Date.now() ? { start_date: startAt.toISOString() } : {}),
      },
    });
    if (!p.init_point) throw new ProviderError('Mercado Pago no devolvió la página de pago');
    return { url: p.init_point, ref: String(p.id ?? '') };
  },

  async checkoutState(ref, plans) {
    return (await readPreapproval(ref, plans)).state;
  },

  async endTrialNow(subscriptionId) {
    await call('PUT', `/preapproval/${encodeURIComponent(subscriptionId)}`, { status: 'cancelled' });
  },

  async setCancelAtPeriodEnd(sub, cancel) {
    // Mercado Pago no tiene "cancelar al final del periodo": se cancela ya y el acceso dura hasta la fecha pagada.
    if (!cancel) throw new ProviderError('Para reanudar, contrata el plan de nuevo.');
    await call('PUT', `/preapproval/${encodeURIComponent(sub.provider_subscription_id)}`, { status: 'cancelled' });
  },

  async changePlan(sub, plan) {
    const path = `/preapproval/${encodeURIComponent(sub.provider_subscription_id)}`;
    // El nuevo monto aplica desde el siguiente cobro; el periodo (mensual o anual) no se puede cambiar aquí.
    await call('PUT', path, {
      reason: plan.name,
      external_reference: reference(sub.account_id, plan.key),
      auto_recurring: { transaction_amount: chargeCents(plan) / 100, currency_id: plan.currency },
    });
    return stateFromPreapproval(await call('GET', path), [plan]);
  },

  async setExtras(sub, plan, want) {
    // El monto nuevo aplica desde el siguiente cobro (Mercado Pago no prorratea). La base es lo que se cobra hoy menos
    // lo que ya se cobraba aparte (redes extra y Equipo): quien aceptó un precio anterior del plan lo conserva (PAY-28).
    const path = `/preapproval/${encodeURIComponent(sub.provider_subscription_id)}`;
    const now = Math.round(Number((await call('GET', path)).auto_recurring?.transaction_amount ?? 0) * 100);
    const each = extraChargeCents(plan);
    const team = teamChargeCents(plan);
    const billed = Number(sub.social_extras ?? 0) * each + (sub.team_addon_billed ? team : 0);
    const base = now > 0 ? now - billed : chargeCents(plan);
    if (base <= 0) throw new ProviderError('Mercado Pago: el monto de la suscripción no cuadra con lo que se cobra aparte');
    const amount = base + Math.max(0, want.social) * each + (want.team ? team : 0);
    await call('PUT', path, { auto_recurring: { transaction_amount: amount / 100, currency_id: plan.currency } });
  },

  /**
   * Además del estado que informa Mercado Pago, se revisan sus cobros: una suscripción sigue "autorizada" mientras
   * reintenta un cobro rechazado, y una recién autorizada puede no haber cobrado nunca. Ambos casos son pago pendiente
   * y, si se cancela así, el acceso termina con lo pagado (`paidUntil`).
   */
  async subscriptionState(subscriptionId, plans, now = new Date()) {
    const { p, state } = await readPreapproval(subscriptionId, plans);
    if (state.status !== 'active' && state.status !== 'canceled') return state;
    const pays = await authorizedPayments(subscriptionId);
    if (state.status === 'canceled') return { ...state, periodEnd: paidUntil(p, pays, state.periodEnd, now) };
    return lastChargeFailed(pays) || neverCharged(p, pays, now) ? { ...state, status: 'past_due' } : state;
  },

  async recentPayments(subscriptionId, since) {
    const pays = await authorizedPayments(subscriptionId);
    return pays.map(paymentFromAuthorized).filter((x): x is PaymentInfo => !!x && x.paidAt >= since);
  },

  async pauseCollection(subscriptionId) {
    await call('PUT', `/preapproval/${encodeURIComponent(subscriptionId)}`, { status: 'paused' });
  },

  async resumeCollection(subscriptionId) {
    await call('PUT', `/preapproval/${encodeURIComponent(subscriptionId)}`, { status: 'authorized' });
  },

  async cancelNow(subscriptionId) {
    try {
      await call('PUT', `/preapproval/${encodeURIComponent(subscriptionId)}`, { status: 'cancelled' });
    } catch (e) {
      if (e instanceof ProviderError && e.status === 404) return;
      throw e;
    }
  },

  async refund(chargeRef) {
    const path = `/v1/payments/${encodeURIComponent(chargeRef)}`;
    // Ya reembolsado (un reintento tras perder la respuesta): no se pide otra vez.
    if ((await call('GET', path)).status === 'refunded') return;
    await call('POST', `${path}/refunds`, {});
  },

  async handleWebhook({ rawBody, headers, query, plans }) {
    let body: any = {};
    try {
      body = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {};
    } catch {
      throw new WebhookError('Cuerpo inválido');
    }
    // Lo que se procesa es el id firmado (el de la dirección): si el cuerpo trae otro, el aviso no es confiable (PAY-15).
    const dataId = String(query['data.id'] ?? '');
    if (body?.data?.id !== undefined && String(body.data.id) !== dataId) throw new WebhookError('El id del aviso no coincide con el firmado');
    const requestId = String(headers['x-request-id'] ?? '');
    verifySignature({ signature: String(headers['x-signature'] ?? ''), requestId, dataId: dataId || undefined, secret: mpWebhookSecret() });
    // El tipo no viene firmado: decide qué recurso se relee, nada más. El aviso se reconoce por lo firmado.
    const type = String(body.type ?? query.type ?? query.topic ?? '');
    const sig = String(headers['x-signature'] ?? '');
    const result: WebhookResult = { eventId: `${dataId}:${sig.match(/ts=(\d+)/)?.[1] ?? ''}:${requestId}`, type, state: null };
    if (!dataId) return result;

    // Reembolso: llega como aviso del pago (tema "payment") con lo reembolsado hasta ahora.
    if (type === 'payment') {
      const p = await call('GET', `/v1/payments/${encodeURIComponent(dataId)}`);
      const refunded = Math.round(Number(p.transaction_amount_refunded ?? 0) * 100);
      if (refunded > 0) result.refund = { paymentId: '', chargeRefs: [String(p.id ?? dataId)], refundedCents: refunded };
      result.dispute = disputeFromPayment(p) ?? undefined;
      return result;
    }

    // Contracargo (tema «chargebacks»): manda el estado del pago, que se relee (PAY-4).
    if (type === 'chargebacks' || type === 'topic_chargebacks_wh') {
      const cb = await call('GET', `/v1/chargebacks/${encodeURIComponent(dataId)}`);
      const payId = String(cb.payments?.[0] ?? cb.payment_id ?? '');
      if (!payId) return result;
      const p = await call('GET', `/v1/payments/${encodeURIComponent(payId)}`);
      result.dispute = disputeFromPayment(p) ?? { disputeId: `cb_${payId}`, chargeRefs: [payId], status: 'open', amountCents: Math.round(Number(p.transaction_amount ?? 0) * 100), url: 'https://www.mercadopago.com.mx/activities' };
      return result;
    }

    let preapprovalId = '';
    let rejectedPayment = false;
    if (type === 'subscription_preapproval') preapprovalId = dataId;
    else if (type === 'subscription_authorized_payment') {
      const pay = await call('GET', `/authorized_payments/${encodeURIComponent(dataId)}`);
      preapprovalId = String(pay.preapproval_id ?? '');
      rejectedPayment = chargeFailed(pay);
      result.payment = paymentFromAuthorized(pay) ?? undefined;
    }
    if (!preapprovalId) return result;
    const { p, state } = await readPreapproval(preapprovalId, plans);
    // Un cobro rechazado deja la suscripción "authorized" mientras reintenta: se trata como pago pendiente.
    if (rejectedPayment && state.status === 'active') state.status = 'past_due';
    if (state.status === 'canceled') state.periodEnd = paidUntil(p, await authorizedPayments(preapprovalId), state.periodEnd, new Date());
    if (result.payment) result.payment.periodEnd = state.periodEnd;
    result.state = state;
    return result;
  },
};
