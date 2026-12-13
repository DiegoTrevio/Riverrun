/**
 * Base compartida de los dos módulos de Riverrun: Atención (el chatbot) y Vendedor (el vendedor automatizado).
 * Cada cuenta enciende uno o los dos. Los módulos no se importan entre sí: se pasan conversaciones y avisos con los
 * mensajes de este archivo, guardados en la base de datos (`module_messages`). Ver docs/modulos.md.
 */
import { HttpError } from '../access.js';
import { query, queryOne, withTransaction } from '../db.js';

export const MODULES = ['support', 'sales'] as const;
export type ModuleId = (typeof MODULES)[number];
export const MODULE_NAMES: Record<ModuleId, string> = { support: 'Atención', sales: 'Vendedor' };

/** Qué se pueden decir los módulos. */
export const MESSAGE_KINDS = ['lead_ready', 'not_sales', 'unit_status', 'appointment'] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export type AccountModules = Record<ModuleId, boolean>;

export interface ModuleMessage {
  id: number;
  account_id: string;
  from_module: ModuleId;
  to_module: ModuleId;
  kind: MessageKind;
  conversation_id: string | null;
  payload: Record<string, unknown>;
  created_at: string;
  claimed_at: string | null;
  handled_at: string | null;
}

const PAYLOAD_MAX_BYTES = 8_000;
const CLAIM_MAX = 100;
/** Un mensaje tomado y no terminado en este tiempo (el proceso se cayó) vuelve a entregarse. */
export const CLAIM_LEASE_MS = 5 * 60_000;
const KIND_SET = new Set<string>(MESSAGE_KINDS);
const MODULE_SET = new Set<string>(MODULES);

const otherModule = (m: ModuleId): ModuleId => (m === 'support' ? 'sales' : 'support');

export async function accountModules(accountId: string): Promise<AccountModules> {
  const r = await queryOne<{ support_enabled: boolean; sales_enabled: boolean }>(
    'SELECT support_enabled, sales_enabled FROM accounts WHERE id = $1', [accountId]);
  return { support: !!r?.support_enabled, sales: !!r?.sales_enabled };
}

/** Para las rutas de un módulo: responde 403 con palabras claras si la cuenta no lo tiene contratado. */
export async function assertModule(accountId: string, module: ModuleId): Promise<void> {
  if (!(await accountModules(accountId))[module]) {
    throw new HttpError(403, `Este negocio no tiene contratado el módulo ${MODULE_NAMES[module]}`);
  }
}

/**
 * Quién contesta una conversación. Su dueño, si su módulo está encendido; si no, el otro módulo encendido. Así, al
 * apagar el Vendedor sus conversaciones vuelven a Atención. `null` = ningún módulo contratado: nadie contesta.
 */
export function whoAnswers(owner: ModuleId, modules: AccountModules): ModuleId | null {
  if (modules[owner]) return owner;
  const other = otherModule(owner);
  return modules[other] ? other : null;
}

/** Revisa módulo, tipo y tamaño. El payload lleva solo lo necesario para atender. */
function checkMessage(from: string, kind: string, payload: unknown): void {
  if (!MODULE_SET.has(from)) throw new HttpError(400, 'Módulo desconocido');
  if (!KIND_SET.has(kind)) throw new HttpError(400, 'Tipo de mensaje entre módulos desconocido');
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) throw new HttpError(400, 'El mensaje entre módulos no es válido');
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > PAYLOAD_MAX_BYTES) throw new HttpError(400, 'El mensaje entre módulos es demasiado grande');
}

/** Un aviso de un módulo al otro, sin cambiar quién atiende (p. ej. una unidad apartada). */
export async function sendModuleMessage(input: {
  accountId: string; from: ModuleId; kind: MessageKind; conversationId?: string | null; payload?: Record<string, unknown>;
}): Promise<ModuleMessage | null> {
  const payload = input.payload ?? {};
  checkMessage(input.from, input.kind, payload);
  const to = otherModule(input.from);
  // Si el otro módulo no está contratado, nadie leería el aviso: no se guarda.
  if (!(await accountModules(input.accountId))[to]) return null;
  return queryOne<ModuleMessage>(
    `INSERT INTO module_messages (account_id, from_module, to_module, kind, conversation_id, payload)
     SELECT $1, $2, $3, $4, $5, $6::jsonb
      WHERE $5::uuid IS NULL OR EXISTS (SELECT 1 FROM conversations WHERE id = $5 AND account_id = $1)
     RETURNING *`,
    [input.accountId, input.from, to, input.kind, input.conversationId ?? null, JSON.stringify(payload)],
  );
}

/**
 * Pasa una conversación al otro módulo con lo que ya se sabe (p. ej. Atención le pasa al Vendedor un prospecto listo
 * para comprar). Cambia el dueño y deja el mensaje en una sola transacción. Devuelve null si la conversación no es de la
 * cuenta, ya era del otro módulo o el otro módulo no está contratado. Si Atención estaba preparando una respuesta, la
 * revisa antes de enviarla (`stillBot` del motor) y no la envía.
 */
export async function handOffConversation(input: {
  accountId: string; conversationId: string; from: ModuleId; kind: MessageKind; payload?: Record<string, unknown>;
}): Promise<ModuleMessage | null> {
  const payload = input.payload ?? {};
  checkMessage(input.from, input.kind, payload);
  const to = otherModule(input.from);
  const column = to === 'sales' ? 'sales_enabled' : 'support_enabled'; // uno de dos nombres fijos
  return withTransaction(async (client) => {
    const acc = await client.query<{ on: boolean }>(`SELECT ${column} AS on FROM accounts WHERE id = $1`, [input.accountId]);
    if (!acc.rows[0]?.on) return null;
    const moved = await client.query(
      `UPDATE conversations SET owner_module = $3 WHERE id = $2 AND account_id = $1 AND owner_module = $4 RETURNING id`,
      [input.accountId, input.conversationId, to, input.from]);
    if (!moved.rowCount) return null;
    const { rows } = await client.query<ModuleMessage>(
      `INSERT INTO module_messages (account_id, from_module, to_module, kind, conversation_id, payload)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING *`,
      [input.accountId, input.from, to, input.kind, input.conversationId, JSON.stringify(payload)]);
    return rows[0];
  });
}

/**
 * Toma los mensajes pendientes de un módulo, en orden. Quien los toma los atiende y llama a `finishModuleMessage`; si se
 * cae antes, el mensaje vuelve a entregarse pasado CLAIM_LEASE_MS (al menos una vez: quien atiende no debe repetir el
 * efecto si ya lo hizo). Varias réplicas pueden pedirlos a la vez sin recibir el mismo (SKIP LOCKED). Lee de todas las
 * cuentas: cada mensaje se atiende solo con su `account_id`.
 */
export async function claimModuleMessages(to: ModuleId, limit = 20): Promise<ModuleMessage[]> {
  const n = Math.max(1, Math.min(CLAIM_MAX, Math.trunc(limit)));
  const rows = await query<ModuleMessage>(
    `UPDATE module_messages SET claimed_at = now()
      WHERE id IN (SELECT id FROM module_messages
                    WHERE to_module = $1 AND handled_at IS NULL
                      AND (claimed_at IS NULL OR claimed_at < now() - $3 * interval '1 millisecond')
                    ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED)
      RETURNING *`,
    [to, n, CLAIM_LEASE_MS],
  );
  return rows.sort((a, b) => Number(a.id) - Number(b.id));
}

/** Marca un mensaje como atendido: ya no se vuelve a entregar. */
export async function finishModuleMessage(id: number): Promise<boolean> {
  return (await query('UPDATE module_messages SET handled_at = now() WHERE id = $1 AND handled_at IS NULL RETURNING id', [id])).length > 0;
}
