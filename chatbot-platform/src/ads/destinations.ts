import { safeAdUrl } from './referral.js';

/**
 * A dónde lleva un anuncio pagado de Facebook e Instagram: a platicar (WhatsApp, Messenger o Instagram) o a una página web.
 * Lo que comparten (foto o video, presupuesto diario, público, revisión de Meta, publicar con código) está en whatsapp.ts;
 * aquí, lo que cambia entre uno y otro. Funciones puras.
 */
export const AD_DESTINATIONS = ['whatsapp', 'messenger', 'instagram', 'web'] as const;
export type AdDestination = (typeof AD_DESTINATIONS)[number];

/** Textos de botón de Meta que se ofrecen para una página web. */
export const WEB_CTAS = ['LEARN_MORE', 'SHOP_NOW', 'BOOK_NOW', 'SIGN_UP', 'CONTACT_US', 'GET_QUOTE', 'APPLY_NOW'] as const;
/** Meta exige declararlas y no deja elegir edades en ellas (desde enero de 2025 crédito va como servicios financieros). */
export const SPECIAL_CATEGORIES = ['', 'EMPLOYMENT', 'HOUSING', 'FINANCIAL_PRODUCTS_SERVICES'] as const;

const META_DESTINATION = { messenger: 'messenger', instagram: 'instagram_direct' } as const;

export interface AdDestinationInput {
  destination: AdDestination;
  link_url: string;
  cta: string;
  special_category: string;
  /** AAAA-MM-DD; null: sigue hasta que alguien lo pausa. */
  ends_on: string | null;
  age_min: number;
  age_max: number;
  welcome_text: string;
  prefill_text: string;
}

/** La dirección escrita de una sola forma (`HTTPS://Tienda.com` → `https://tienda.com/`); vacía si no sirve. */
function cleanLink(v: string): string {
  const url = safeAdUrl(v);
  const href = url ? new URL(url).href : '';
  return href.length <= 500 ? href : '';
}

/** Deja fuera lo que ese destino no usa y pone las edades que Meta obliga en una categoría especial. */
export function normalizeDestination<T extends AdDestinationInput>(i: T): T {
  return {
    ...i,
    ...(i.destination === 'web' ? { welcome_text: '', prefill_text: '', cta: i.cta || WEB_CTAS[0], link_url: cleanLink(i.link_url) } : { link_url: '', cta: '' }),
    ...(i.special_category ? { age_min: 18, age_max: 65 } : {}),
  };
}

/** Qué le falta al destino (null: está completo). `today`: la fecha de hoy en la zona del negocio. */
export function destinationProblem(i: AdDestinationInput, today: string): string | null {
  if (i.destination === 'web' && !i.link_url) return 'Escribe la dirección completa de la página que se abre; debe empezar con https://';
  return endProblem(i.ends_on, today);
}

export const endProblem = (endsOn: string | null, today: string): string | null =>
  (endsOn && endsOn < today ? 'La fecha en que termina el anuncio ya pasó; elige otra o déjala vacía.' : null);

/** La ruta de la API y la parte del cuerpo que depende del destino. */
export function destinationRequest(d: AdDestinationInput): { path: '/ads/messaging' | '/ads/create'; body: Record<string, unknown> } {
  if (d.destination === 'web') return { path: '/ads/create', body: { goal: 'traffic', linkUrl: d.link_url, callToAction: d.cta } };
  return {
    path: '/ads/messaging',
    body: {
      ...(d.destination === 'whatsapp' ? { preset: 'click_to_whatsapp' } : { destination: META_DESTINATION[d.destination] }),
      ...(d.welcome_text ? { welcomeMessage: { text: d.welcome_text, prefillText: d.prefill_text } } : {}),
    },
  };
}
