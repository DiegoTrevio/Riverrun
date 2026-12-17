/**
 * Aviso de pago o precio: lo dispara el Auditor (reglas, cada hora), sin IA y sin escribirle a ningún cliente. Solo le
 * avisa al dueño en el momento (urgencia `pago_o_precio` de src/team/contracts.ts) para que lo revise él.
 *
 * - Precio: un anuncio publicado cuya pieza es de un producto traído del inventario, y el precio de ese concepto en el
 *   inventario hoy ya no es el que tenía el producto cuando se publicó el anuncio (`ad_whatsapp_drafts.launch_price`;
 *   en los anuncios publicados antes de guardarlo, el precio que tiene hoy el producto de Contenido). Un aviso por
 *   anuncio y precio: si el precio vuelve a cambiar, avisa otra vez; si sigue igual, no repite.
 * - Pago: un cliente escribe en su chat que su pago no pasó, que le cobraron doble, que desconoce un cargo o que le
 *   dieron otro precio (reglas fijas en PAYMENT_TROUBLE). Un aviso por chat cada 20 horas, a lo más
 *   MAX_CHAT_ALERTS por turno. El aviso no copia lo que escribió el cliente: dice qué chat revisar.
 *
 * Corre solo si el Auditor está encendido (los agentes vienen apagados). Todo va por `account_id`.
 */
import { query, queryOne } from '../db.js';
import { inventoryPrice } from '../creative/service.js';
import { getQuoteSettings } from '../store/quotes.js';
import { tellOwner } from './digest.js';

/** Lo más que avisa de chats en un turno (lo demás espera al siguiente). */
export const MAX_CHAT_ALERTS = 5;
/** Lo más que avisa de anuncios en un turno. */
export const MAX_PRICE_ALERTS = 10;

/** Lo que un cliente escribe cuando tuvo un problema de pago o vio otro precio. Cada regla dice qué detecta. */
/** Borde de palabra que cuenta letras con acento («falló», «pasó»): en JavaScript `\b` y `\w` solo ven a-z. */
const EDGE = String.raw`(?:(?<=[\p{L}\d])(?![\p{L}\d])|(?<![\p{L}\d])(?=[\p{L}\d]))`;
/** Una regla escrita con `\b` y `\w` como de costumbre, convertida para que entienda acentos. */
const es = (src: string) => new RegExp(src.replaceAll(String.raw`\b`, EDGE).replaceAll(String.raw`\w`, String.raw`[\p{L}\d]`), 'iu');

export const PAYMENT_TROUBLE: { re: RegExp; que: 'pago' | 'precio' }[] = [
  // «me rechazaron la tarjeta», «la tarjeta no pasa», «no me acepta la tarjeta»
  { re: es(String.raw`\btarjeta\b.{0,40}\b(rechaz\w*|declin\w*|no (me |se )?(pas[oóa]\w*|acept\w*|dej\w*|funcion\w*|entr[oóa]\w*))`), que: 'pago' },
  { re: es(String.raw`\b(rechaz\w*|declin\w*)\b.{0,40}\b(tarjeta|pago|cargo|cobro|transferencia)\b`), que: 'pago' },
  { re: es(String.raw`\bno (me |se )?(pas[oóa]|acept[oóa]\w*|dej[oóa])\b.{0,20}\b(el |mi |la )?(pago|tarjeta|cobro|cargo)\b`), que: 'pago' },
  // «el pago no se refleja», «la transferencia no llegó», «falló el pago»
  { re: es(String.raw`\b(pago|transferencia|dep[oó]sito)\b.{0,40}\b(no (se )?(pas[oóa]|refleja|aparece|lleg[oóa]|ha llegado|ha pasado)|fall[oóa]\w*|rebot\w*)`), que: 'pago' },
  { re: es(String.raw`\bfall[oóa]\w*\b.{0,20}\b(el |mi |la )?(pago|cobro|cargo|transferencia)\b`), que: 'pago' },
  // «me cobraron doble», «cargo duplicado»
  { re: es(String.raw`\b(me|nos) (cobraron|cobr[oó]|cargaron|carg[oó]|descontaron|descont[oó])\b.{0,30}\b(doble|dos veces|de m[aá]s|otra vez|dos cargos)\b`), que: 'pago' },
  { re: es(String.raw`\b(cobros?|cargos?) (doble|duplicad\w*|repetid\w*)\b`), que: 'pago' },
  // «contracargo», «no reconozco el cargo», «abrí una disputa»
  { re: es(String.raw`\bcontracargo|\b(desconozco|no reconozco) (el|este|un|ese) (cargo|cobro)\b|\b(abr[ií]|levant[eé]|met[ií]|pondr[eé]) (una )?(disputa|aclaraci[oó]n)\b`), que: 'pago' },
  // «me dieron otro precio», «el anuncio decía otro precio»
  { re: es(String.raw`\b(otro precio|precio (diferente|distinto)|(diferente|distinto) precio)\b`), que: 'precio' },
  { re: es(String.raw`\b(anuncio|publicaci[oó]n)\b.{0,60}\b(dec[ií]a|ven[ií]a|sal[ií]a|pon[ií]a)\b.{0,40}\b(m[aá]s barato|menos|otro)\b`), que: 'precio' },
];

/** Qué problema describe el mensaje de un cliente: de pago, de precio o ninguno. */
export function paymentTrouble(text: string): 'pago' | 'precio' | null {
  const t = (text ?? '').replace(/\s+/g, ' ').slice(0, 2000);
  if (t.length < 6) return null;
  for (const r of PAYMENT_TROUBLE) if (r.re.test(t)) return r.que;
  return null;
}

/**
 * Las cifras de un precio como se muestra («$1,200.00» → «120000»; «$1,200 a $1,500» → «120000|150000»). Vacío si no
 * tiene cifras (sin precio fijo): así no se avisa por un cambio de formato ni sin precio con qué comparar.
 */
export function priceKey(shown: string | null | undefined): string {
  const groups = String(shown ?? '').match(/\d[\d,.]*/g) ?? [];
  return groups.map((g) => {
    const clean = g.replace(/[.,]$/, '');
    // Sin centavos escritos, se agregan: «$1,200» y «$1,200.00» son el mismo precio.
    const cents = /[.,]\d{2}$/.test(clean) ? clean : `${clean}.00`;
    return cents.replace(/\D/g, '').replace(/^0+(?=\d)/, '');
  }).join('|');
}

export interface PriceChange { draft_id: string; name: string; item: string; antes: string; ahora: string }

/** Anuncios publicados cuyo precio en el inventario ya no es el que tenían al publicarse. */
export async function priceChanges(accountId: string): Promise<PriceChange[]> {
  const rows = await query<{
    draft_id: string; name: string; item: string; shown: string | null;
    price_mode: 'exact' | 'from' | 'range' | 'tbd'; price_min: string | null; price_max: string | null;
  }>(
    `SELECT d.id::text AS draft_id, d.name, pi.name AS item, coalesce(d.launch_price, p.price) AS shown,
            pi.price_mode, pi.price_min::text, pi.price_max::text
       FROM ad_whatsapp_drafts d
       JOIN creative_assets a ON a.id = d.asset_id AND a.account_id = d.account_id
       JOIN creative_products p ON p.id = a.product_id AND p.account_id = d.account_id AND p.source = 'inventario'
       JOIN price_items pi ON pi.id::text = p.source_ref AND pi.account_id = d.account_id
      WHERE d.account_id = $1 AND d.status = 'launched' AND pi.active
      ORDER BY d.launched_at DESC NULLS LAST LIMIT 200`,
    [accountId],
  );
  if (!rows.length) return [];
  const settings = await getQuoteSettings(accountId);
  const out: PriceChange[] = [];
  for (const r of rows) {
    const ahora = inventoryPrice({ price_mode: r.price_mode, price_min: r.price_min === null ? null : Number(r.price_min), price_max: r.price_max === null ? null : Number(r.price_max) } as any, settings.currency);
    const before = priceKey(r.shown);
    const now = priceKey(ahora);
    if (!before || !now || before === now) continue;
    out.push({ draft_id: r.draft_id, name: r.name, item: r.item, antes: String(r.shown).slice(0, 60), ahora });
  }
  return out;
}

export interface TroubleChat { conversation_id: string; contacto: string; que: 'pago' | 'precio' }

/** Chats donde un cliente escribió, desde `since`, de un problema de pago o de otro precio (el más nuevo primero). */
export async function troubleChats(accountId: string, since: Date): Promise<TroubleChat[]> {
  const rows = await query<{ conversation_id: string; contacto: string; content: string }>(
    `SELECT m.conversation_id::text, coalesce(nullif(ct.name, ''), nullif(ct.push_name, ''), '') AS contacto, m.content
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id AND c.account_id = $1
       JOIN contacts ct ON ct.id = c.contact_id
      WHERE m.direction = 'in' AND m.sender = 'customer' AND m.created_at >= $2 AND length(m.content) BETWEEN 6 AND 2000
      ORDER BY m.id DESC LIMIT 1000`,
    [accountId, since],
  );
  const seen = new Map<string, TroubleChat>();
  for (const r of rows) {
    if (seen.has(r.conversation_id)) continue;
    const que = paymentTrouble(r.content);
    if (que) seen.set(r.conversation_id, { conversation_id: r.conversation_id, contacto: r.contacto.slice(0, 60), que });
  }
  return [...seen.values()];
}

/** ¿Ya se avisó alguna vez con esta clave? (Los avisos de precio no se repiten mientras el precio siga igual.) */
async function alreadyTold(accountId: string, key: string): Promise<boolean> {
  return !!(await queryOne(`SELECT 1 FROM team_digest_items WHERE account_id = $1 AND dedupe_key = $2 LIMIT 1`, [accountId, key]));
}

/** El turno del Auditor: revisa precios y chats desde `since` y avisa al dueño. Devuelve las notas del turno. */
export async function priceAlertPass(accountId: string, since: Date): Promise<string[]> {
  const notes: string[] = [];
  let ads = 0;
  for (const c of (await priceChanges(accountId)).slice(0, MAX_PRICE_ALERTS)) {
    const key = `pago_o_precio:anuncio:${c.draft_id}:${priceKey(c.ahora)}`;
    if (await alreadyTold(accountId, key)) continue;
    const r = await tellOwner(accountId, {
      source: 'auditor', kind: 'hallazgo', urgency: 'pago_o_precio', dedupeKey: key,
      title: `El precio de «${c.item}» cambió y el anuncio «${c.name}» sigue publicado`,
      body: `Cuando se publicó el anuncio costaba ${c.antes}; hoy el inventario dice ${c.ahora || 'sin precio fijo'}. `
        + 'Si el texto o la imagen del anuncio muestran el precio, ya no coincide con lo que contesta el Vendedor. '
        + 'Revisa el anuncio en Anuncios: pausarlo o cambiarlo lo decides tú.',
    });
    if (r === 'sent') ads++;
  }
  if (ads) notes.push(`Avisé al dueño: ${ads} anuncio${ads === 1 ? '' : 's'} con un precio que ya cambió en el inventario.`);

  let chats = 0;
  for (const c of await troubleChats(accountId, since)) {
    if (chats >= MAX_CHAT_ALERTS) break;
    const who = c.contacto ? ` con ${c.contacto}` : '';
    const r = await tellOwner(accountId, {
      source: 'auditor', kind: 'hallazgo', urgency: 'pago_o_precio', dedupeKey: `pago_o_precio:chat:${c.conversation_id}`,
      title: c.que === 'pago' ? `Un cliente dice que tuvo un problema con su pago` : `Un cliente dice que le dieron otro precio`,
      body: `Revisa el chat${who} en Conversaciones. `
        + (c.que === 'pago'
          ? 'Escribió que su pago no pasó, que le cobraron de más o que no reconoce un cargo. Riverrun no cobra ni devuelve nada por su cuenta.'
          : 'Escribió que vio o le dieron un precio distinto. Revisa qué dice el anuncio y qué contestó el Vendedor.'),
    });
    if (r === 'sent') chats++;
  }
  if (chats) notes.push(`Avisé al dueño: ${chats} chat${chats === 1 ? '' : 's'} con un problema de pago o de precio.`);
  return notes;
}
