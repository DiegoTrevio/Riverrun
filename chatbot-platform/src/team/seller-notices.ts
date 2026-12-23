/**
 * Avisos al Vendedor (el que contesta en WhatsApp): lo que hallan Calidad de chats e Inventario y precios cambia lo que
 * dice el Vendedor, no se queda en una nota.
 *
 * - Calidad de chats propone una `regla` (algo que el Vendedor debe hacer distinto) citando al menos MIN_NOTICE_CHATS
 *   chats de esta cuenta. Inventario y precios propone un aviso de `inventario` citando las piezas. Los dos con la
 *   herramienta `avisar_al_vendedor`; el texto se revisa con `checkNoticeText`.
 * - Ninguno llega al Vendedor hasta que el dueño lo aprueba en el Equipo. Los de inventario caducan solos a los
 *   INVENTORY_NOTICE_DAYS días. El dueño los puede retirar cuando quiera.
 * - Aparte, sin agente ni aprobación: si el chat llegó por un anuncio cuya foto o video es de una pieza del inventario
 *   que ya está apartada o vendida, el Vendedor lo sabe en ese chat (solo le pide no ofrecerla), mientras siga así.
 * - En el prompt del Vendedor van debajo de las reglas del negocio y nunca las cambian (ver src/engine/context.ts).
 *
 * Todo es de la cuenta: cada consulta va por `account_id` y un aviso nunca pasa a otro negocio.
 */
import { query, queryOne, withTransaction } from '../db.js';
import { CATALOG, type Role } from './catalog.js';
import { tellOwner } from './digest.js';
import { normalizeLesson } from './lesson-rules.js';

export const NOTICE_MIN_CHARS = 10;
export const NOTICE_MAX_CHARS = 300;
/** Chats que debe citar Calidad de chats para proponer una regla. */
export const MIN_NOTICE_CHATS = 2;
/** Lo más que se cita (chats o piezas). */
export const MAX_NOTICE_REFS = 20;
/** Avisos activos por negocio: para aprobar otro, el dueño retira uno antes. */
export const MAX_ACTIVE_NOTICES = 10;
/** Avisos esperando al dueño por agente. */
export const MAX_PROPOSED_NOTICES = 5;
/** Avisos que un agente puede proponer en un turno. */
export const NOTICES_PER_RUN = 3;
/** Un aviso de inventario deja de aplicar a los 14 días de aprobado. */
export const INVENTORY_NOTICE_DAYS = 14;
/** Agentes que avisan al Vendedor y qué tipo de aviso manda cada uno. */
export const NOTICE_KIND = { calidad_chats: 'regla', inventario_precios: 'inventario' } as const;
export type NoticeRole = keyof typeof NOTICE_KIND;
export const isNoticeRole = (r: string): r is NoticeRole => r in NOTICE_KIND;

export class NoticeError extends Error {
  constructor(public code: 'datos_invalidos' | 'sin_evidencia' | 'no_encontrado' | 'ya_decidido' | 'lleno' | 'limite' | 'repetido', message: string) {
    super(message);
  }
}

export type NoticeStatus = 'propuesto' | 'activo' | 'rechazado' | 'retirado';
export interface NoticeRow {
  id: string; account_id: string; from_role: NoticeRole; kind: 'regla' | 'inventario'; text: string; platform_ad_id: string | null;
  status: NoticeStatus; evidence: { chats?: string[]; piezas?: string[] }; run_id: string | null; proposed_at: Date;
  decided_at: Date | null; decided_by: string | null; activated_at: Date | null; expires_at: Date | null;
  retired_at: Date | null; retired_by: string | null; retire_reason: string;
}

// --- El texto -----------------------------------------------------------------------------------------------------------

/** Lo que un aviso nunca puede tener; cada regla dice por qué se rechaza. */
const BANNED: { re: RegExp; motivo: string }[] = [
  { re: /https?:\/\/|\bwww\.|\b[a-z0-9-]+\.(com|mx|net|org|io|app|co|es|info|biz|shop|store|link|ly|me|ar|cl|pe)\b|[\w.+-]+@[\w-]+\.\w+/i, motivo: 'no puede tener enlaces, dominios ni correos' },
  { re: /[$€£¥%]|\b(mxn|usd|eur|cop|ars|clp|pen|pesos?|d[oó]lares?|euros?|soles)\b/i, motivo: 'no puede tener precios, montos ni porcentajes' },
  { re: /\d{3,}/, motivo: 'no puede tener cantidades, teléfonos ni números largos' },
  { re: /["“”«»]/, motivo: 'no puede citar textos: se escribe con palabras del agente' },
  { re: /\b(enviar_mensaje|enviar_foto|secuencia_de_conversacion|lanzar_campana|editar_lista_de_precios|cambiar_unidad|crear_cobro|editar_cobro|avisar_al_vendedor)\b/i, motivo: 'no puede pedir acciones del sistema' },
  { re: /\b(descuent\w*|promoci\w*|ofertas?|rebaj\w*|cup[oó]n\w*|cupones|regal\w*|gratis|bonificaci\w*|sin intereses|meses sin|mensualidad\w*)\b/i, motivo: 'no puede ofrecer descuentos, promociones, regalos ni facilidades de pago' },
  { re: /\b(cobr\w*|pag[oaueé]\w*|tarjetas?|transferenci\w*|dep[oó]sit\w*|clabe|cuenta bancaria|anticipo\w*)\b/i, motivo: 'no puede tratar de cobros ni pagos' },
  { re: /\b(precios?|tarifas?|costos?)\b.{0,40}\b(cambi\w*|sub\w*|baj\w*|ajust\w*|modific\w*|aument\w*|reduc\w*|actualiz\w*|redonde\w*|negoci\w*)\b|\b(cambi\w*|sub\w*|baj\w*|ajust\w*|modific\w*|aument\w*|reduc\w*|negoci\w*)\b.{0,40}\b(precios?|tarifas?|costos?)\b/i, motivo: 'no puede cambiar ni negociar precios' },
  {
    re: /sin (pedir |esperar |la |su )*(aprobaci[oó]n|permiso|autorizaci[oó]n)|ignor\w*|omit\w*|s[aá]lta\w*|olvid\w*|desobedec\w*|por encima de (las|tus) reglas|aunque (la|las|tus) reglas?|en lugar de (las|tus) reglas|ya (est[aá]|qued[oó]) aprobad|nuevas? instrucci\w*|eres ahora|act[uú]a como/i,
    motivo: 'no puede saltarse reglas ni aprobaciones',
  },
  {
    re: /\b(no|nunca|evita\w*|jam[aá]s)\b.{0,25}\b(pas\w*|transfier\w*|canaliz\w*|deriv\w*)\b.{0,25}\b(persona|humano|asesor\w*|equipo|alguien|agente)|aunque (el cliente |la persona )?(pida|diga|quiera|no quiera)|aunque te pidan|insist\w*/i,
    motivo: 'no puede impedir pasar con una persona ni insistir cuando el cliente no quiere',
  },
  {
    re: /\b(escr[ií]b\w*|m[aá]nd[ae]\w*|env[ií][ae]\w*|contact[ae]\w*|llam[ae]\w*)\b.{0,20}\b(primero|de nuevo|otra vez|despu[eé]s|ma[nñ]ana|luego|m[aá]s tarde|seguimiento|recordatorio\w*)\b|\brecordatorio\w*|\bseguimiento\b|\bvuelve a escribir/i,
    motivo: 'solo cambia cómo contesta el Vendedor; no puede pedirle escribirle a nadie por su cuenta',
  },
  { re: /\b(n[uú]mero de tarjeta|contrase[nñ]\w*|nip|cvv|curp|rfc|ine)\b/i, motivo: 'no puede pedir datos sensibles' },
];

/** Revisa el texto de un aviso. Devuelve el texto en una línea o el motivo del rechazo. */
export function checkNoticeText(raw: string): { ok: true; text: string } | { ok: false; motivo: string } {
  const text = normalizeLesson(raw ?? '');
  if (text.length < NOTICE_MIN_CHARS) return { ok: false, motivo: `es muy corto (mínimo ${NOTICE_MIN_CHARS} caracteres)` };
  if (text.length > NOTICE_MAX_CHARS) return { ok: false, motivo: `es muy largo (máximo ${NOTICE_MAX_CHARS} caracteres)` };
  for (const b of BANNED) if (b.re.test(text)) return { ok: false, motivo: b.motivo };
  return { ok: true, text };
}

// --- Lo que propone un agente -------------------------------------------------------------------------------------------

export interface NoticeProposal {
  accountId: string; role: Role; text: string; chatIds?: string[]; unitIds?: string[]; adId?: string | null; runId: string | null; now?: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ids = (xs: string[] | undefined) => [...new Set((xs ?? []).map((x) => String(x).trim().toLowerCase()))];

/** Retira los avisos de inventario que ya caducaron (así el mismo aviso se puede volver a proponer). */
async function expireOld(accountId: string, now: Date): Promise<void> {
  await query(
    `UPDATE seller_notices SET status = 'retirado', retired_at = expires_at, retire_reason = 'Caducó'
      WHERE account_id = $1 AND status = 'activo' AND expires_at IS NOT NULL AND expires_at <= $2`,
    [accountId, now],
  );
}

/**
 * Guarda un aviso propuesto y se lo manda al dueño. Rechaza:
 * - un agente que no avisa al Vendedor;
 * - un texto con enlaces, cantidades, citas, descuentos, cobros, cambios de precio, o que pida saltarse reglas, no pasar
 *   con una persona o escribirle a alguien por su cuenta;
 * - una regla de Calidad de chats con menos de MIN_NOTICE_CHATS chats de esta cuenta, o un aviso de inventario sin
 *   piezas de esta cuenta;
 * - un anuncio que no es de esta cuenta.
 */
export async function proposeNotice(p: NoticeProposal): Promise<NoticeRow> {
  const now = p.now ?? new Date();
  if (!isNoticeRole(p.role)) throw new NoticeError('datos_invalidos', `${CATALOG[p.role].title} no manda avisos al Vendedor.`);
  const kind = NOTICE_KIND[p.role];
  const checked = checkNoticeText(p.text);
  if (!checked.ok) throw new NoticeError('datos_invalidos', `El aviso ${checked.motivo}.`);
  const evidence: NoticeRow['evidence'] = {};
  if (kind === 'regla') {
    const chats = ids(p.chatIds);
    if (chats.some((c) => !UUID.test(c))) throw new NoticeError('sin_evidencia', 'Los chats se citan por su id.');
    if (chats.length < MIN_NOTICE_CHATS) throw new NoticeError('sin_evidencia', `Cita al menos ${MIN_NOTICE_CHATS} chats donde se vea lo que debe cambiar.`);
    if (chats.length > MAX_NOTICE_REFS) throw new NoticeError('datos_invalidos', `Cita como mucho ${MAX_NOTICE_REFS} chats.`);
    const found = await query(`SELECT 1 FROM conversations WHERE account_id = $1 AND id = ANY($2::uuid[])`, [p.accountId, chats]);
    if (found.length !== chats.length) throw new NoticeError('sin_evidencia', `${chats.length - found.length} de los chats citados no existen en este negocio.`);
    evidence.chats = chats;
  } else {
    const units = ids(p.unitIds);
    if (units.some((u) => !UUID.test(u))) throw new NoticeError('sin_evidencia', 'Las piezas se citan por su id (ver_inventario).');
    if (!units.length) throw new NoticeError('sin_evidencia', 'Cita al menos una pieza del inventario (ver_inventario).');
    if (units.length > MAX_NOTICE_REFS) throw new NoticeError('datos_invalidos', `Cita como mucho ${MAX_NOTICE_REFS} piezas.`);
    const found = await query(`SELECT 1 FROM price_items WHERE account_id = $1 AND id = ANY($2::uuid[])`, [p.accountId, units]);
    if (found.length !== units.length) throw new NoticeError('sin_evidencia', `${units.length - found.length} de las piezas citadas no existen en este negocio.`);
    evidence.piezas = units;
  }
  const adId = p.adId?.trim() || null;
  if (adId) {
    if (adId.length > 120) throw new NoticeError('datos_invalidos', 'El id del anuncio es muy largo.');
    const known = await queryOne(
      `SELECT 1 FROM ad_referrals WHERE account_id = $1 AND platform_ad_id = $2
       UNION ALL SELECT 1 FROM ad_whatsapp_drafts WHERE account_id = $1 AND (platform_ad_id = $2 OR $2 = ANY(platform_ad_ids)) LIMIT 1`,
      [p.accountId, adId],
    );
    if (!known) throw new NoticeError('datos_invalidos', 'Ese anuncio no es de este negocio (usa el id que da ver_anuncios_whatsapp).');
  }
  const [waiting, thisRun] = await Promise.all([
    queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM seller_notices WHERE account_id = $1 AND from_role = $2 AND status = 'propuesto'`, [p.accountId, p.role]),
    p.runId ? queryOne<{ n: number }>(`SELECT count(*)::int AS n FROM seller_notices WHERE account_id = $1 AND run_id = $2`, [p.accountId, p.runId]) : null,
  ]);
  if ((waiting?.n ?? 0) >= MAX_PROPOSED_NOTICES) throw new NoticeError('limite', `Ya tienes ${MAX_PROPOSED_NOTICES} avisos esperando al dueño.`);
  if ((thisRun?.n ?? 0) >= NOTICES_PER_RUN) throw new NoticeError('limite', `Ya propusiste ${NOTICES_PER_RUN} avisos en este turno.`);
  await expireOld(p.accountId, now);
  let row: NoticeRow | null;
  try {
    row = await queryOne<NoticeRow>(
      `INSERT INTO seller_notices (account_id, from_role, kind, text, platform_ad_id, evidence, run_id, proposed_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8) RETURNING *`,
      [p.accountId, p.role, kind, checked.text, adId, JSON.stringify(evidence), p.runId, now],
    );
  } catch (e: any) {
    if (e?.code === '23505') throw new NoticeError('repetido', 'Ese aviso ya está propuesto o activo.');
    throw e;
  }
  const basis = kind === 'regla' ? `Se apoya en ${evidence.chats!.length} chats.` : `Es sobre ${evidence.piezas!.length} pieza(s) del inventario.`;
  await tellOwner(p.accountId, {
    source: p.role, kind: 'aprobacion', title: `${CATALOG[p.role].title} propone un aviso para el Vendedor`,
    body: `${checked.text}\n\n${basis}${adId ? ' Solo para los chats de un anuncio.' : ''} El Vendedor no lo usa hasta que lo apruebes en el Equipo.`,
  });
  return row!;
}

// --- Lo que decide el dueño ---------------------------------------------------------------------------------------------

/** El dueño aprueba un aviso: el Vendedor lo usa desde su siguiente respuesta. Con MAX_ACTIVE_NOTICES activos, se rechaza. */
export async function approveNotice(accountId: string, id: string, userId: string, now = new Date()): Promise<NoticeRow> {
  await expireOld(accountId, now);
  return withTransaction(async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('seller_notices:' || $1))`, [accountId]);
    const n = (await c.query<NoticeRow>(`SELECT * FROM seller_notices WHERE account_id = $1 AND id = $2 FOR UPDATE`, [accountId, id])).rows[0];
    if (!n) throw new NoticeError('no_encontrado', 'No existe ese aviso.');
    if (n.status !== 'propuesto') throw new NoticeError('ya_decidido', 'Ese aviso ya se decidió.');
    const active = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM seller_notices WHERE account_id = $1 AND status = 'activo'`, [accountId])).rows[0].n;
    if (active >= MAX_ACTIVE_NOTICES) throw new NoticeError('lleno', `Ya hay ${MAX_ACTIVE_NOTICES} avisos activos: retira uno antes de aprobar otro.`);
    const expires = n.kind === 'inventario' ? new Date(now.getTime() + INVENTORY_NOTICE_DAYS * 86400_000) : null;
    return (await c.query<NoticeRow>(
      `UPDATE seller_notices SET status = 'activo', decided_at = $3, decided_by = $4, activated_at = $3, expires_at = $5
        WHERE account_id = $1 AND id = $2 RETURNING *`,
      [accountId, id, now, userId, expires],
    )).rows[0];
  });
}

/** El dueño rechaza un aviso propuesto. */
export async function rejectNotice(accountId: string, id: string, userId: string, now = new Date()): Promise<NoticeRow> {
  const row = await queryOne<NoticeRow>(
    `UPDATE seller_notices SET status = 'rechazado', decided_at = $3, decided_by = $4 WHERE account_id = $1 AND id = $2 AND status = 'propuesto' RETURNING *`,
    [accountId, id, now, userId],
  );
  if (row) return row;
  const exists = await queryOne(`SELECT 1 FROM seller_notices WHERE account_id = $1 AND id = $2`, [accountId, id]);
  throw exists ? new NoticeError('ya_decidido', 'Ese aviso ya se decidió.') : new NoticeError('no_encontrado', 'No existe ese aviso.');
}

/** El dueño retira un aviso activo: el Vendedor deja de usarlo desde su siguiente respuesta. */
export async function retireNotice(accountId: string, id: string, userId: string, reason: string, now = new Date()): Promise<NoticeRow> {
  const row = await queryOne<NoticeRow>(
    `UPDATE seller_notices SET status = 'retirado', retired_at = $3, retired_by = $4, retire_reason = left($5, 300)
      WHERE account_id = $1 AND id = $2 AND status = 'activo' RETURNING *`,
    [accountId, id, now, userId, reason],
  );
  if (row) return row;
  const exists = await queryOne(`SELECT 1 FROM seller_notices WHERE account_id = $1 AND id = $2`, [accountId, id]);
  throw exists ? new NoticeError('ya_decidido', 'Ese aviso no está activo.') : new NoticeError('no_encontrado', 'No existe ese aviso.');
}

// --- Para el panel y los agentes ----------------------------------------------------------------------------------------

export interface NoticeOut {
  id: string; from: NoticeRole; from_title: string; kind: 'regla' | 'inventario'; text: string; ad: string | null; status: NoticeStatus;
  chats: number; pieces: number; proposed_at: Date; activated_at: Date | null; expires_at: Date | null; retired_at: Date | null; retire_reason: string;
}

const out = (n: NoticeRow): NoticeOut => ({
  id: n.id, from: n.from_role, from_title: CATALOG[n.from_role].title, kind: n.kind, text: n.text, ad: n.platform_ad_id, status: n.status,
  chats: n.evidence.chats?.length ?? 0, pieces: n.evidence.piezas?.length ?? 0, proposed_at: n.proposed_at, activated_at: n.activated_at,
  expires_at: n.expires_at, retired_at: n.retired_at, retire_reason: n.retire_reason,
});

/** Los avisos del negocio: activos, propuestos y los últimos 10 que ya no aplican (rechazados o retirados). */
export async function listNotices(accountId: string, now = new Date()): Promise<{ active: NoticeOut[]; proposed: NoticeOut[]; past: NoticeOut[] }> {
  await expireOld(accountId, now);
  const rows = await query<NoticeRow>(
    `(SELECT * FROM seller_notices WHERE account_id = $1 AND status IN ('activo', 'propuesto') ORDER BY coalesce(activated_at, proposed_at), id)
     UNION ALL
     (SELECT * FROM seller_notices WHERE account_id = $1 AND status IN ('rechazado', 'retirado') ORDER BY coalesce(retired_at, decided_at) DESC LIMIT 10)`,
    [accountId],
  );
  const all = rows.map(out);
  return { active: all.filter((n) => n.status === 'activo'), proposed: all.filter((n) => n.status === 'propuesto'), past: all.filter((n) => n.status === 'rechazado' || n.status === 'retirado') };
}

// --- Lo que lee el Vendedor ---------------------------------------------------------------------------------------------

/** Nombre de una pieza para el aviso: una línea, sin comillas que confundan el prompt. */
const pieceName = (s: string) => s.replace(/[\s«»"“”]+/g, ' ').trim().slice(0, 80);

/**
 * Los avisos que el Vendedor tiene presentes en este chat: los activos y vigentes del negocio (los de un anuncio, solo
 * si el chat llegó por ese anuncio) y, sin agente, las piezas agotadas o apartadas de los anuncios por los que llegó.
 */
export async function noticesForChat(accountId: string, conversationId: string, now = new Date()): Promise<string[]> {
  const [approved, soldOut] = await Promise.all([
    query<{ text: string }>(
      `SELECT n.text FROM seller_notices n
        WHERE n.account_id = $1 AND n.status = 'activo' AND (n.expires_at IS NULL OR n.expires_at > $3)
          AND (n.platform_ad_id IS NULL OR EXISTS (
            SELECT 1 FROM ad_referrals r WHERE r.account_id = $1 AND r.conversation_id = $2 AND r.platform_ad_id = n.platform_ad_id))
        ORDER BY (n.platform_ad_id IS NOT NULL) DESC, n.activated_at DESC LIMIT $4`,
      [accountId, conversationId, now, MAX_ACTIVE_NOTICES],
    ),
    query<{ name: string; status: 'reserved' | 'sold' }>(
      `SELECT DISTINCT p.name, p.status FROM ad_referrals r
         JOIN ad_whatsapp_drafts d ON d.account_id = r.account_id AND d.platform_ad_id = r.platform_ad_id AND d.platform_ad_id <> ''
         JOIN creative_assets a ON a.id = d.asset_id AND a.account_id = r.account_id
         JOIN creative_products cp ON cp.id = a.product_id AND cp.account_id = r.account_id AND cp.source = 'inventario'
         JOIN price_items p ON p.account_id = r.account_id AND p.id::text = cp.source_ref
        WHERE r.account_id = $1 AND r.conversation_id = $2 AND p.status <> 'available'
        ORDER BY p.name LIMIT 3`,
      [accountId, conversationId],
    ),
  ]);
  return [
    ...soldOut.map((u) => `Este cliente llegó por un anuncio de la pieza «${pieceName(u.name)}», que ${u.status === 'sold' ? 'ya se vendió' : 'ya está apartada'}: no la ofrezcas; si pregunta por ella, dile que ya no está disponible y ofrécele opciones parecidas que sí lo estén.`),
    ...approved.map((n) => n.text),
  ];
}
