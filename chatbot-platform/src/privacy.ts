/**
 * Privacidad: derechos de las personas (acceso/portabilidad y supresión) y retención automática de datos.
 */
import { deleteInBatches, query, queryOne, withTransaction } from './db.js';
import { removeInboundFiles } from './channels/media.js';
import { removeAttachmentFile } from './attachments.js';
import { logEvent } from './logs.js';
import * as astore from './automation/store.js';
import { pruneThreads, redactContact } from './copilot/store.js';
import { sweepCopilotFiles } from './copilot/files.js';
import { config } from './config.js';
import { effectiveRetention, type Retention } from './automation/types.js';

/** Todo lo que el sistema guarda de un contacto, listo para entregárselo (acceso / portabilidad). */
export async function contactDataExport(contactId: string) {
  const contact = await queryOne<any>(
    `SELECT c.id, c.name, c.push_name, c.phone, c.external_id, c.data, c.notes, c.tags, c.opted_out, c.opted_out_at, c.consent_at, c.consent_source, c.created_at, ch.name AS channel, ch.type AS channel_type
       FROM contacts c JOIN channels ch ON ch.id = c.channel_id WHERE c.id = $1`,
    [contactId],
  );
  if (!contact) return null;
  const conversations = await query<any>(`SELECT id, status, handoff_reason, summary, data, created_at, last_message_at FROM conversations WHERE contact_id = $1 ORDER BY created_at`, [contactId]);
  const messages = await query<any>(
    `SELECT m.conversation_id, m.created_at, m.direction, m.sender, m.type, m.content FROM messages m JOIN conversations cv ON cv.id = m.conversation_id WHERE cv.contact_id = $1 ORDER BY m.id`,
    [contactId],
  );
  const appointments = await query<any>(`SELECT service_name, kind, starts_at, ends_at, status, customer_name, customer_phone, customer_email, notes FROM appointments WHERE contact_id = $1 ORDER BY starts_at`, [contactId]).catch(() => []);
  const tasks = await query<any>(`SELECT kind, body, status, to_char(due_on, 'YYYY-MM-DD') AS due_on, created_via, created_at, done_at FROM contact_tasks WHERE contact_id = $1 ORDER BY created_at`, [contactId]);
  const quotes = await query<any>(
    `SELECT q.folio, q.kind, q.status, q.currency, q.total_min, q.total_max, to_char(q.valid_until, 'YYYY-MM-DD') AS valid_until, q.notes, q.customer_snapshot, q.created_at, q.sent_at,
            (SELECT json_agg(json_build_object('concepto', l.name, 'cantidad', l.qty, 'unidad', l.unit, 'importe_min', l.amount_min, 'importe_max', l.amount_max) ORDER BY l.position) FROM quote_lines l WHERE l.quote_id = q.id) AS lines
       FROM quotes q WHERE q.contact_id = $1 OR q.conversation_id IN (SELECT id FROM conversations WHERE contact_id = $1) ORDER BY q.created_at`,
    [contactId],
  );
  const unanswered = await query<any>(
    `SELECT u.conversation_id, u.question, u.status, u.created_at FROM unanswered_questions u JOIN conversations cv ON cv.id = u.conversation_id WHERE cv.contact_id = $1 ORDER BY u.message_id`,
    [contactId],
  );
  return { generated_at: new Date().toISOString(), contact, conversations, messages, appointments, tasks, quotes, unanswered };
}

/**
 * Supresión: borra al contacto y todo lo que cuelga de él (conversaciones, mensajes, inscripciones, tareas pendientes,
 * registros con su contenido). Las citas se anonimizan; el consumo de IA se conserva sin contenido (es contabilidad).
 */
export async function eraseContact(contactId: string, guard: { accountId?: string; inactiveSince?: Date } = {}): Promise<{ conversations: number; messages: number } | null> {
  const erased = await withTransaction(async (client) => {
    // Un contacto con años de historial: sus borrados en cascada pueden pasar del tiempo límite normal.
    await client.query('SET LOCAL statement_timeout = 0');
    const contact = (await client.query<{ id: string; account_id: string; channel_id: string; external_id: string }>(`SELECT id, account_id, channel_id, external_id FROM contacts WHERE id = $1 FOR UPDATE`, [contactId])).rows[0];
    if (!contact || (guard.accountId && contact.account_id !== guard.accountId)) return null;
    // Desde la retención: si el contacto volvió a escribir mientras se decidía, no se borra.
    if (guard.inactiveSince && (await client.query(`SELECT 1 FROM conversations WHERE contact_id = $1 AND last_message_at >= $2 LIMIT 1`, [contactId, guard.inactiveSince])).rows.length) return null;
    const convIds = (await client.query<{ id: string }>(`SELECT id FROM conversations WHERE contact_id = $1`, [contactId])).rows.map((r) => r.id);
    const messages = convIds.length ? (await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM messages WHERE conversation_id = ANY($1)`, [convIds])).rows[0].n : 0;
    if (convIds.length) {
      await client.query(`UPDATE ai_runs SET conversation_id = NULL, decision = NULL, validation = NULL WHERE conversation_id = ANY($1)`, [convIds]);
      await client.query(`UPDATE jobs SET status = 'cancelled' WHERE status = 'pending' AND payload->>'conversation_id' = ANY($1::text[])`, [convIds]);
      await client.query(`DELETE FROM event_logs WHERE conversation_id = ANY($1)`, [convIds]);
    }
    // Entregas de webhooks (pendientes o ya hechas) que llevan sus datos, y el hilo de correo con su dirección.
    await client.query(
      `DELETE FROM jobs WHERE type = 'webhook_delivery' AND account_id = $1 AND (payload->'body'->'data'->'contact'->>'id' = $2 OR payload->'body'->'data'->'conversation'->>'id' = ANY($3::text[]))`,
      [contact.account_id, contactId, convIds],
    );
    await client.query(
      `DELETE FROM webhook_events WHERE account_id = $1 AND (body->'data'->'contact'->>'id' = $2 OR body->'data'->'conversation'->>'id' = ANY($3::text[])
         OR body->'data'->'appointment'->>'contact_id' = $2 OR body->'data'->'receivable'->>'contact_id' = $2)`,
      [contact.account_id, contactId, convIds],
    );
    // Respuestas de la API guardadas por Idempotency-Key (24 h) que traen sus datos: una repetición ya no los devuelve.
    await client.query(`DELETE FROM api_idempotency WHERE api_key_id IN (SELECT id FROM api_keys WHERE account_id = $1) AND strpos(response, $2) > 0`, [contact.account_id, contactId]);
    // Lo que el Copiloto leyó o cambió de este cliente: se vacía el texto de esos turnos y los datos de sus acciones.
    await redactContact(client, contactId);
    await client.query(`DELETE FROM email_threads WHERE channel_id = $1 AND address = lower($2)`, [contact.channel_id, contact.external_id]);
    await client.query('DELETE FROM inbound_receipts WHERE channel_id=$1 AND external_id=$2',[contact.channel_id,contact.external_id]);
    await client.query('DELETE FROM query_embedding_cache WHERE account_id=$1',[contact.account_id]);
    // Citas y cotizaciones apuntan al contacto y a su conversación (ambas "SET NULL"): se sueltan aquí. Si se dejan a la
    // cascada, PostgreSQL puede vaciar contact_id cuando la conversación ya se borró y la fila falla su otra llave.
    await client.query(`UPDATE appointments SET customer_name = '', customer_phone = '', customer_email = '', notes = '', contact_id = NULL, conversation_id = NULL WHERE contact_id = $1 OR conversation_id = ANY($2)`, [contactId, convIds]);
    // Cotizaciones: se conservan folio y montos (son contabilidad), sin sus datos ni sus archivos (llevan su nombre).
    const quoteFiles = (await client.query<{ docx_path: string | null; pdf_path: string | null }>(
      `SELECT docx_path, pdf_path FROM quotes WHERE contact_id = $1 OR conversation_id = ANY($2) FOR UPDATE`, [contactId, convIds],
    )).rows.flatMap((r) => [r.docx_path, r.pdf_path]).filter((x): x is string => !!x);
    await client.query(
      `UPDATE quotes SET customer_snapshot = '{}'::jsonb, notes = '', docx_path = NULL, pdf_path = NULL, pdf_sha256 = NULL, contact_id = NULL, conversation_id = NULL, updated_at = now()
        WHERE contact_id = $1 OR conversation_id = ANY($2)`,
      [contactId, convIds],
    );
    // Las rutas de sus archivos se leen antes de borrar el contacto: al borrarlo, esas filas desaparecen con los mensajes.
    const files = convIds.length ? (await client.query<{ file_path: string }>(`SELECT mm.file_path FROM message_media mm JOIN messages m ON m.id = mm.message_id WHERE m.conversation_id = ANY($1)`, [convIds])).rows.map((r) => r.file_path) : [];
    // INF-8: los mensajes que Evolution guardó de este chat se borran en su base (el contenedor de respaldos lo hace,
    // cada hora: el backend no entra a esa base). Con su identificador de WhatsApp y su número.
    const wa = (await client.query<{ instance: string; phone: string }>(
      `SELECT ch.config->>'instance' AS instance, c.phone FROM contacts c JOIN channels ch ON ch.id = c.channel_id WHERE c.id = $1 AND ch.type = 'whatsapp' AND coalesce(ch.config->>'instance', '') <> ''`,
      [contactId],
    )).rows[0];
    if (wa) {
      const digits = String(wa.phone ?? '').replace(/\D/g, '');
      const jids = [...new Set([contact.external_id, digits ? `${digits}@s.whatsapp.net` : ''].filter(Boolean))];
      await client.query(`INSERT INTO evolution_erasures (instance, jids) VALUES ($1, $2)`, [wa.instance, jids]);
    }
    await client.query(`DELETE FROM contacts WHERE id = $1`, [contactId]);
    return { conversations: convIds.length, messages, files, quoteFiles };
  });
  if (!erased) return null;
  // Los archivos se borran del disco solo después de confirmar la transacción.
  await removeInboundFiles(erased.files);
  for (const f of erased.quoteFiles) await removeAttachmentFile(f);
  return { conversations: erased.conversations, messages: erased.messages };
}

/**
 * Retención por cuenta (Ajustes → Privacidad): borra mensajes viejos y, si se pide, contactos inactivos sin citas futuras.
 * Devuelve cuántos se borraron. Idempotente; se ejecuta periódicamente.
 */
export async function applyRetention(now = new Date()): Promise<{ accounts: number; messages: number; contacts: number }> {
  await query(`DELETE FROM query_embedding_cache WHERE ctid IN (SELECT ctid FROM query_embedding_cache WHERE expires_at<$1 LIMIT 10000)`,[now]);
  // En lotes: son tablas que crecen con cada mensaje y cada envío.
  await deleteInBatches('embedding_usage', `day<($1::timestamptz AT TIME ZONE 'UTC')::date-7`, [now]);
  await deleteInBatches('inbound_receipts', `state='done' AND created_at<$1::timestamptz-interval '30 days'`, [now]);
  // Ids de eventos de Zernio: se guardan lo mismo que se aceptan (35 días) para que un evento repetido no cuente dos veces.
  await deleteInBatches('zernio_events', `state IN ('done','ignored','dead') AND received_at<$1::timestamptz-interval '35 days'`, [now]);
  await deleteInBatches('webhook_deliveries', `created_at < $1`, [new Date(now.getTime() - 30 * 86400_000)]); // la bitácora de entregas dura 30 días
  await deleteInBatches('webhook_events', `created_at < $1`, [new Date(now.getTime() - 30 * 86400_000)]); // el cuerpo de cada evento, para reenviarlo
  // Respuestas guardadas por Idempotency-Key de la API: valen 24 h.
  await deleteInBatches('api_idempotency', `created_at < $1`, [new Date(now.getTime() - 86400_000)]);
  // Conversaciones con el Copiloto: 90 días sin actividad (COPILOT_RETENTION_DAYS).
  await pruneThreads(now);
  // Archivos adjuntos al Copiloto: 24 horas (COPILOT_FILE_HOURS), y los que quedaron sin conversación.
  await sweepCopilotFiles(now);
  // Estadísticas de las redes (totales por día, sin datos de personas): poco más de un año.
  await query(`DELETE FROM social_account_stats WHERE day < ($1::timestamptz AT TIME ZONE 'UTC')::date - 400`, [now]);
  const accounts = await query<{ id: string; name: string; settings: unknown }>(`SELECT id, name, settings FROM accounts WHERE active`);
  let messagesDeleted = 0, contactsDeleted = 0, touched = 0;
  for (const a of accounts) {
    try {
    const s = (a.settings ?? {}) as { retention?: Partial<Retention> };
    const { messages_days: days, inactive_contacts_days: inactive } = effectiveRetention(s.retention, now);
    // Lo programado que ya llegó a su fecha queda como lo vigente (el panel lo muestra así).
    const pending = s.retention?.pending;
    if (pending && new Date(pending.effective_at).getTime() <= now.getTime()) {
      await query(`UPDATE accounts SET settings = jsonb_set(settings, '{retention}', $2::jsonb) WHERE id = $1`, [a.id, JSON.stringify({ messages_days: days, inactive_contacts_days: inactive, pending: null })]);
    }
    if (!days && !inactive) continue;
    let m = 0, c = 0;
    if (days > 0) {
      const cutoff = new Date(now.getTime() - days * 86400_000);
      for (;;) {
        // Las rutas de los archivos se leen en la misma sentencia que borra los mensajes; luego se borran del disco (no quedan archivos huérfanos).
        const [r] = await query<{ deleted: number; files: string[] }>(
          `WITH doomed AS (
             SELECT m.id FROM messages m JOIN conversations cv ON cv.id = m.conversation_id WHERE cv.account_id = $1 AND m.created_at < $2 LIMIT 5000
           ), files AS (
             SELECT mm.file_path FROM message_media mm WHERE mm.message_id IN (SELECT id FROM doomed)
           ), gone AS (
             DELETE FROM messages WHERE id IN (SELECT id FROM doomed) RETURNING id
           )
           SELECT (SELECT count(*)::int FROM gone) AS deleted, COALESCE((SELECT array_agg(file_path) FROM files), '{}') AS files`,
          [a.id, cutoff],
        );
        m += r.deleted;
        await removeInboundFiles(r.files);
        if (r.deleted < 5000) break;
      }
      // Comentarios y reseñas de las redes: lo que escribieron los clientes se guarda lo mismo que sus mensajes.
      await query(`DELETE FROM social_comments WHERE account_id = $1 AND coalesce(created_at_platform, received_at) < $2`, [a.id, cutoff]);
      await query(`DELETE FROM social_reviews WHERE account_id = $1 AND coalesce(created_at_platform, received_at) < $2`, [a.id, cutoff]);
      await query(`DELETE FROM social_posts p WHERE p.account_id = $1 AND p.updated_at < $2 AND NOT EXISTS (SELECT 1 FROM social_comments c WHERE c.post_id = p.id)`, [a.id, cutoff]);
      // El resumen y los datos de la conversación también contienen lo que dijo el cliente: se limpian junto con los mensajes.
      await query(`UPDATE conversations SET summary = '', report_summary = '', data = '{}'::jsonb WHERE account_id = $1 AND last_message_at < $2 AND (summary <> '' OR report_summary <> '' OR data <> '{}'::jsonb)`, [a.id, cutoff]);
      // Mensajes entre módulos (Atención y Vendedor): pueden llevar lo que dijo el cliente; duran lo mismo que sus mensajes.
      await query(`DELETE FROM module_messages WHERE account_id = $1 AND created_at < $2`, [a.id, cutoff]);
      // El Copiloto lee mensajes de clientes: sus conversaciones no duran más que los mensajes de la cuenta.
      if (days < config.copilot.retentionDays) await pruneThreads(now, a.id, days);
    }
    if (inactive > 0) {
      const cutoff = new Date(now.getTime() - inactive * 86400_000);
      const old = await query<{ id: string }>(
        `SELECT ct.id FROM contacts ct
          WHERE ct.account_id = $1 AND ct.created_at < $2 AND NOT ct.opted_out AND NOT EXISTS (SELECT 1 FROM conversations cv WHERE cv.contact_id = ct.id AND cv.last_message_at >= $2)
            AND NOT EXISTS (SELECT 1 FROM appointments ap WHERE ap.contact_id = ct.id AND ap.ends_at >= $3)
          LIMIT 2000`,
        [a.id, cutoff, now],
      );
      for (const o of old) if (await eraseContact(o.id, { accountId: a.id, inactiveSince: cutoff })) c++;
    }
    if (m || c) {
      touched++;
      messagesDeleted += m;
      contactsDeleted += c;
      await logEvent({ level: 'info', source: 'system', message: `Retención de datos: ${m} mensajes y ${c} contactos eliminados`, accountId: a.id });
    }
    } catch (e: any) {
      await logEvent({ level: 'error', source: 'system', message: `Retención de datos falló: ${e?.message ?? e}`, accountId: a.id });
    }
  }
  void astore;
  return { accounts: touched, messages: messagesDeleted, contacts: contactsDeleted };
}
