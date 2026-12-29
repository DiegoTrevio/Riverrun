import { emailCampaignProblem, emailDailyCap } from '../channels/email-campaign.js';
import { ALERT_GROUPS, alertGroupsForPanel, kindsOfGroup } from '../automation/alert-groups.js';
import { deliveriesFor, failedDeliveries, retryDelivery, whatsappFailing } from '../automation/alert-delivery.js';
import { NoticeBody, sendNotice } from '../automation/notices.js';
import { testConnectionAlert } from '../lifecycle.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertRecentMfa, stepUp } from '../identity/step-up.js';
import { addsDataOut } from '../automation/data-out.js';
import { accountOwner, assertOwner } from '../identity/ownership.js';
import { notifyUser } from '../identity/notices.js';
import { assertAccount, conversationFor, HttpError, notFound, requireRole, scopeAccount, targetAccount } from '../access.js';
import * as astore from '../automation/store.js';
import { AccountSettingsSchema, AutomationBodySchema, RETENTION_DELAY_DAYS, RETENTION_MIN_DAYS, type Retention, normalizeLabel, SequenceBodySchema, WaTemplateRefSchema, type Action, type AutomationBody, type FlowButton, type WaTemplateRef } from '../automation/types.js';
import { config } from '../config.js';
import { query, queryOne } from '../db.js';
import { logEvent } from '../logs.js';
import type { ChatService } from '../service.js';
import * as store from '../store/index.js';
import type { User } from '../types.js';
import { parse } from './util.js';
import { agentForLanguage, settingsForLanguage } from '../locale.js';
import { localParts, zonedToUtc } from '../automation/time.js';

/**
 * Todo lo que una regla referencia debe ser de la misma cuenta. Con `clearMissing`, una foto que ya se borró se quita de
 * la regla o secuencia (en lugar de impedir guardarla o desactivarla).
 */
export async function checkReferences(
  accountId: string,
  body: { chatbot_id?: string | null; actions?: Action[]; steps?: { image_id: string; wa_template?: WaTemplateRef | null; buttons?: FlowButton[] }[]; wa_template?: WaTemplateRef | null },
  opts: { clearMissing?: boolean } = {},
) {
  // Plantillas de WhatsApp: del mismo negocio (una que ya se borró se quita con `clearMissing`).
  const templated = [body, ...(body.actions ?? []).filter((a) => a.type === 'send_message'), ...(body.steps ?? [])] as { wa_template?: WaTemplateRef | null }[];
  for (const holder of templated) {
    if (!holder.wa_template) continue;
    const t = await queryOne(`SELECT 1 FROM wa_templates WHERE id = $1 AND account_id = $2`, [holder.wa_template.template_id, accountId]);
    if (t) continue;
    if (opts.clearMissing) holder.wa_template = null;
    else throw new HttpError(400, 'La plantilla de WhatsApp no pertenece a la cuenta');
  }
  if (body.chatbot_id) {
    const bot = await store.getChatbot(body.chatbot_id);
    if (!bot || bot.account_id !== accountId) throw new HttpError(400, 'El chatbot no pertenece a la cuenta');
  }
  const holders = [...(body.actions ?? []).filter((a) => a.type === 'send_message' && a.image_id), ...(body.steps ?? []).filter((s) => s.image_id)] as { image_id: string }[];
  for (const holder of holders) {
    const img = await store.getImage(holder.image_id);
    if (!img && opts.clearMissing) {
      holder.image_id = '';
      continue;
    }
    const owner = img ? await store.getChatbot(img.chatbot_id) : null;
    if (!owner || owner.account_id !== accountId) throw new HttpError(400, 'Una imagen no pertenece a la cuenta');
  }
  // Botones de un flujo: el flujo al que llevan es del mismo negocio (uno borrado pasa a "terminar") y su texto no se
  // confunde con las palabras para darse de baja, volver a recibir mensajes o aceptar promociones.
  const buttons = (body.steps ?? []).flatMap((st) => st.buttons ?? []);
  if (buttons.length) {
    const st = await astore.getSettings(accountId);
    const reserved = new Set([...st.opt_out.keywords, ...st.opt_out.resume_keywords, ...st.consent.opt_in_keywords].map(normalizeLabel));
    for (const b of buttons) {
      if (reserved.has(normalizeLabel(b.label))) throw new HttpError(400, `El botón "${b.label}" se confunde con la palabra para darse de baja, volver a recibir mensajes o aceptar promociones. Usa otro texto.`);
      if (b.kind !== 'reply' || b.action !== 'start_sequence' || !b.sequence_id) continue;
      const seq = await astore.getSequence(b.sequence_id);
      if (seq?.account_id === accountId) continue;
      if (opts.clearMissing && !seq) Object.assign(b, { action: 'end', sequence_id: null });
      else throw new HttpError(400, 'El flujo de un botón no pertenece a la cuenta');
    }
  }
  for (const a of body.actions ?? []) {
    if (a.type === 'start_sequence') {
      const seq = await astore.getSequence(a.sequence_id);
      if (!seq || seq.account_id !== accountId) throw new HttpError(400, 'La secuencia no pertenece a la cuenta');
    }
    if ((a.type === 'alert_team' || a.type === 'send_report') && a.user_ids.length) {
      const team = await astore.teamMembers(accountId);
      if (a.user_ids.some((id) => !team.some((u) => u.id === id))) throw new HttpError(400, 'Un usuario no pertenece a la cuenta');
    }
    if (a.type === 'send_conversation' && a.endpoint_id) {
      const ep = await queryOne(`SELECT 1 FROM webhook_endpoints WHERE id = $1 AND account_id = $2`, [a.endpoint_id, accountId]);
      if (!ep) throw new HttpError(400, 'La app elegida no pertenece a la cuenta');
    }
  }
}

const sequenceFor = async (user: User, id: string) => assertAccount(user, await astore.getSequence(id), 'Secuencia no encontrada');
const automationFor = async (user: User, id: string) => assertAccount(user, await astore.getAutomation(id), 'Regla no encontrada');
const campaignFor = async (user: User, id: string) => assertAccount(user, await astore.getCampaign(id), 'Campaña no encontrada');

const CampaignBody = z.object({
  channel_id: z.string().uuid(),
  /** Números adicionales (mismo tipo de canal) desde los que también sale la campaña. */
  channel_ids: z.array(z.string().uuid()).max(10).default([]),
  name: z.string().trim().min(1).max(120),
  message: z.string().max(4000).default(''),
  image_id: z.string().uuid().nullable().default(null),
  audience: z
    .object({
      tags_any: z.array(z.string()).default([]),
      tags_none: z.array(z.string()).default([]),
      active_within_days: z.number().int().min(0).max(3650).default(0),
      statuses: z.array(z.enum(['bot', 'human', 'closed'])).default([]),
    })
    .default({ tags_any: [], tags_none: [], active_within_days: 0, statuses: [] }),
  scheduled_at: z.string().datetime({ offset: true }).nullable().default(null),
  rate_per_minute: z.number().int().min(1).max(120).default(20),
  business_hours_only: z.boolean().default(true),
  /** Etapa del recorrido en la que queda la conversación al recibirla: el asistente sigue el flujo desde ahí. */
  flow_step: z.number().int().min(0).max(50).default(0),
  /** WhatsApp oficial: plantilla aprobada para quien no escribió en las últimas 24 h. */
  wa_template: WaTemplateRefSchema,
  /** Qué se envía: un mensaje, o un flujo (cada persona entra al flujo y recibe sus pasos). */
  kind: z.enum(['message', 'sequence']).default('message'),
  sequence_id: z.string().uuid().nullable().default(null),
  /** Campañas por correo: el asunto (admite variables como {{nombre}}). */
  subject: z.string().trim().max(200).default(''),
}).refine((c) => c.kind !== 'sequence' || !!c.sequence_id, { message: 'Elige el flujo que se envía', path: ['sequence_id'] });

/** El flujo de una campaña es del mismo negocio. */
async function checkCampaignFlow(accountId: string, b: { kind: string; sequence_id: string | null }) {
  if (b.kind !== 'sequence') return;
  const seq = b.sequence_id ? await astore.getSequence(b.sequence_id) : null;
  if (!seq || seq.account_id !== accountId) throw new HttpError(400, 'El flujo no pertenece a la cuenta');
}

const sameDays = (a: Pick<Retention, 'messages_days' | 'inactive_contacts_days'>, b: Pick<Retention, 'messages_days' | 'inactive_contacts_days'>) =>
  a.messages_days === b.messages_days && a.inactive_contacts_days === b.inactive_contacts_days;
/** «los mensajes con más de 90 días y los contactos sin actividad en 365 días» */
const retentionText = (r: Pick<Retention, 'messages_days' | 'inactive_contacts_days'>) => [
  r.messages_days ? `los mensajes con más de ${r.messages_days} días` : '',
  r.inactive_contacts_days ? `los contactos sin actividad en ${r.inactive_contacts_days} días` : '',
].filter(Boolean).join(' y ');

/**
 * La retención es borrar el historial: la cambia el dueño con el código reciente, con 30 días como mínimo, y lo que
 * borra más entra 7 días después con aviso al dueño (lo que conserva más entra al momento). Lo programado lo pone el
 * servidor: lo que mande el panel en `pending` se ignora.
 */
async function nextRetention(req: any, accountId: string, current: Retention, asked: Retention, cancel: boolean): Promise<Retention> {
  // Cancelar lo programado deja todo como está (borra menos): cualquier administrador puede, y queda en la bitácora.
  if (cancel && current.pending && sameDays(asked, current)) {
    await logEvent({ level: 'info', source: 'admin', message: `Retención de datos: ${req.user.email} canceló el borrado programado`, accountId, details: current.pending });
    return { ...current, pending: null };
  }
  if (sameDays(asked, current) || (current.pending && sameDays(asked, current.pending))) return current;
  await assertOwner(req, accountId);
  assertRecentMfa(req);
  for (const days of [asked.messages_days, asked.inactive_contacts_days]) {
    if (days > 0 && days < RETENTION_MIN_DAYS) throw new HttpError(400, `Para borrar automáticamente, pon al menos ${RETENTION_MIN_DAYS} días (o 0 para conservar siempre).`);
  }
  const deletesMore = (n: number, o: number) => n > 0 && (o === 0 || n < o);
  const later = deletesMore(asked.messages_days, current.messages_days) || deletesMore(asked.inactive_contacts_days, current.inactive_contacts_days);
  const days = { messages_days: asked.messages_days, inactive_contacts_days: asked.inactive_contacts_days };
  if (!later) {
    await logEvent({ level: 'info', source: 'admin', message: `Retención de datos cambiada por ${req.user.email}`, accountId, details: days });
    return { ...days, pending: null };
  }
  const effective = new Date(Date.now() + RETENTION_DELAY_DAYS * 86400_000);
  await logEvent({ level: 'warn', source: 'admin', message: `Retención de datos programada por ${req.user.email}`, accountId, details: { ...days, effective_at: effective.toISOString() } });
  const owner = await accountOwner(accountId);
  if (owner) {
    const on = new Intl.DateTimeFormat('es-MX', { dateStyle: 'long', timeZone: 'America/Mexico_City' }).format(effective);
    void notifyUser({ ...owner, account_id: accountId }, 'retention_scheduled', { by: req.user.name || req.user.email, detail: retentionText(days), on });
  }
  return { messages_days: current.messages_days, inactive_contacts_days: current.inactive_contacts_days, pending: { ...days, effective_at: effective.toISOString() } };
}

export async function automationRoutes(api: FastifyInstance, service: ChatService) {
  const admins = { preHandler: requireRole('admin') };
  const scheduleBody = async (body: any, accountId: string) => {
    if (!body || typeof body !== 'object' || !Object.hasOwn(body, 'scheduled_local')) return body;
    if (body.scheduled_local === null || body.scheduled_local === '') return { ...body, scheduled_at: null };
    const value = parse(z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/), body.scheduled_local);
    const { timezone } = await astore.getSettings(accountId);
    const [date, time] = value.split('T');
    const instant = zonedToUtc(date, time, timezone);
    const actual = localParts(instant, timezone);
    if (actual.date !== date || actual.time !== time) throw new HttpError(400, 'Esta fecha u hora no existe en la zona horaria del negocio. Elige otro horario.');
    return { ...body, scheduled_at: instant.toISOString() };
  };

  /* ------------------------------ Configuración de la cuenta ------------------------------ */
  // Los secretos (firma de los webhooks y enlace del calendario) no viajan con los ajustes: se piden aparte, con
  // verificación reciente («Mostrar» en el panel).
  const hidden = <T extends object>(s: T) => ({ ...s, webhook_secret: '', calendar_token: '', ics_url: '', secrets_hidden: true });
  const secretsOf = (s: { webhook_secret: string; calendar_token: string }) => ({ webhook_secret: s.webhook_secret, calendar_token: s.calendar_token, ics_url: `${config.publicBaseUrl}/calendar/${s.calendar_token}.ics` });
  api.get('/api/settings', admins, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query.account_id);
    return hidden(await astore.getSettings(accountId));
  });

  api.get('/api/settings/secrets', { ...admins, ...stepUp }, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query.account_id);
    return secretsOf(await astore.getSettings(accountId));
  });

  api.put('/api/settings', admins, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query.account_id);
    const current = await astore.getSettings(accountId);
    // Lo que solo se muestra (los secretos ocultos y su marca) no se guarda desde aquí.
    const { secrets_hidden: _hidden, ics_url: _ics, ...raw } = (req.body ?? {}) as Record<string, unknown>;
    // Los secretos no se cambian desde aquí (se regeneran con su propia ruta).
    let next = parse(AccountSettingsSchema, { ...current, ...raw, calendar_token: current.calendar_token, webhook_secret: current.webhook_secret });
    // Cambiar el idioma del negocio pasa al otro idioma los textos de fábrica (bajas, consentimiento y los de cada agente).
    // Corre cada vez que se guarda el idioma (no solo al cambiarlo): si un guardado anterior falló a la mitad, el siguiente
    // termina de pasar a los asistentes que faltaban. Lo que ya está en el idioma no cambia.
    const languageChanged = 'language' in raw || next.language !== current.language;
    if (languageChanged) next = settingsForLanguage(next, next.language);
    next.retention = await nextRetention(req, accountId, current.retention, next.retention, (raw.retention as any)?.pending === null);
    // Se escala solo a administradores activos de esta cuenta: lo demás se descarta al guardar.
    const admins = new Set((await astore.teamMembers(accountId, ['admin'])).map((u) => u.id));
    next.alert_timing.escalate_user_ids = next.alert_timing.escalate_user_ids.filter((id) => admins.has(id));
    await astore.saveSettings(accountId, next);
    if (languageChanged) {
      for (const bot of await store.listChatbots(accountId)) {
        const moved = agentForLanguage({ personality: bot.personality, rules: bot.rules }, next.language);
        if (JSON.stringify(moved) !== JSON.stringify({ personality: bot.personality, rules: bot.rules })) await store.updateChatbot(bot.id, moved);
      }
    }
    // Guardar el horario lo da por revisado en «Ajustes» (aunque sea el que venía de ejemplo).
    if ('business_hours' in raw) await store.markOnboarding(accountId, { hours: true });
    await logEvent({ level: 'info', source: 'admin', message: 'Configuración de la cuenta actualizada', accountId });
    return hidden(next);
  });

  /** Envía una alerta de desconexión de prueba a quienes se definió en los ajustes guardados. */
  api.post('/api/settings/test-connection-alert', admins, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query.account_id);
    const r = await testConnectionAlert(accountId);
    await logEvent({ level: 'info', source: 'admin', message: 'Alerta de desconexión de prueba enviada', accountId });
    return r;
  });

  api.post('/api/settings/rotate-secrets', { ...admins, ...stepUp }, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query.account_id);
    const s = await astore.getSettings(accountId);
    await astore.saveSettings(accountId, { ...s, calendar_token: '', webhook_secret: '' });
    const fresh = await astore.getSettings(accountId);
    return { ...hidden(fresh), ...secretsOf(fresh), secrets_hidden: false };
  });

  /* ------------------------------ Reglas ------------------------------ */
  api.get('/api/automations', admins, async (req: any) => astore.listAutomations(scopeAccount(req.user, req.query.account_id)));

  api.post('/api/automations', admins, async (req: any) => {
    const body = parse(AutomationBodySchema, req.body);
    const accountId = await targetAccount(req.user, req.body?.account_id);
    // Mandar datos de clientes a una URL, un correo o un número nuevos pide el código, como crear un webhook.
    if (addsDataOut(body.actions)) assertRecentMfa(req);
    await checkReferences(accountId, body);
    return astore.saveAutomation(accountId, body);
  });

  api.put('/api/automations/:id', admins, async (req: any) => {
    const existing = await automationFor(req.user, req.params.id);
    const raw = (req.body ?? {}) as Partial<AutomationBody>;
    const body = parse(AutomationBodySchema, { ...existing, ...raw });
    if (addsDataOut(body.actions, existing.actions)) assertRecentMfa(req);
    await checkReferences(existing.account_id, body, { clearMissing: true });
    return astore.saveAutomation(existing.account_id, body, existing.id);
  });

  api.delete('/api/automations/:id', admins, async (req: any) => {
    const a = await automationFor(req.user, req.params.id);
    await astore.deleteAutomation(a.id);
    await astore.cancelJobs('automation_id', a.id);
    return { ok: true };
  });

  /* ------------------------------ Secuencias ------------------------------ */
  api.get('/api/sequences', async (req: any) => {
    const list = await astore.listSequences(scopeAccount(req.user, req.query.account_id));
    // Los totales de inscritos son de toda la cuenta: el agente no los ve.
    if (req.user.role === 'agent') return list.map((s) => ({ ...s, enrollments: {} }));
    const counts = await query<{ sequence_id: string; status: string; n: number }>(
      `SELECT sequence_id, status, count(*)::int AS n FROM sequence_enrollments WHERE sequence_id = ANY($1::uuid[]) GROUP BY 1, 2`,
      [list.map((s) => s.id)],
    );
    return list.map((s) => ({ ...s, enrollments: Object.fromEntries(counts.filter((c) => c.sequence_id === s.id).map((c) => [c.status, c.n])) }));
  });

  api.post('/api/sequences', admins, async (req: any) => {
    const body = parse(SequenceBodySchema, req.body);
    const accountId = await targetAccount(req.user, req.body?.account_id);
    await checkReferences(accountId, body);
    return astore.saveSequence(accountId, body);
  });

  api.put('/api/sequences/:id', admins, async (req: any) => {
    const existing = await sequenceFor(req.user, req.params.id);
    const body = parse(SequenceBodySchema, { ...existing, ...(req.body ?? {}) });
    await checkReferences(existing.account_id, body, { clearMissing: true });
    return astore.saveSequence(existing.account_id, body, existing.id);
  });

  api.delete('/api/sequences/:id', admins, async (req: any) => {
    const seq = await sequenceFor(req.user, req.params.id);
    const active = await query<{ id: string }>(`SELECT id FROM sequence_enrollments WHERE sequence_id = $1 AND status = 'active'`, [seq.id]);
    for (const e of active) await astore.cancelJobs('enrollment_id', e.id);
    await astore.deleteSequence(seq.id);
    return { ok: true };
  });

  /* ------------------------------ Automatización por conversación (también agentes) ------------------------------ */
  api.get('/api/conversations/:cid/automation', async (req: any) => {
    const conv = await conversationFor(req.user, req.params.cid);
    const [enrollments, jobs, appointments] = await Promise.all([
      astore.listEnrollments(conv.id),
      astore.listJobs(conv.account_id, conv.id),
      astore.listAppointments(conv.account_id, { contactId: conv.contact_id }),
    ]);
    return { enrollments, jobs, appointments };
  });

  api.post('/api/conversations/:cid/sequences', async (req: any) => {
    const conv = await conversationFor(req.user, req.params.cid);
    const { sequence_id } = parse(z.object({ sequence_id: z.string().uuid() }), req.body);
    await sequenceFor(req.user, sequence_id);
    try {
      const e = await service.automator.enroll(sequence_id, conv.id, `panel: ${req.user.email}`);
      if (!e) throw new HttpError(409, 'Ya está inscrito en esa secuencia');
      return e;
    } catch (e: any) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(400, e?.message ?? String(e));
    }
  });

  api.delete('/api/conversations/:cid/sequences/:sid', async (req: any) => {
    const conv = await conversationFor(req.user, req.params.cid);
    const n = await astore.stopEnrollments(conv.id, `detenida por ${req.user.email}`, req.params.sid);
    return { stopped: n };
  });

  /* ------------------------------ Campañas ------------------------------ */
  const checkChannel = async (user: User, accountId: string, channelId: string, imageId: string | null, extraIds: string[] = []) => {
    const ch = await store.getChannel(channelId);
    if (!ch || ch.account_id !== accountId || ch.type === 'playground') throw new HttpError(400, 'El canal no pertenece a la cuenta');
    for (const extra of extraIds) {
      const e = await store.getChannel(extra);
      if (!e || e.account_id !== accountId || e.type !== ch.type) throw new HttpError(400, 'Los números adicionales deben ser canales de la cuenta del mismo tipo (p. ej. otros WhatsApp)');
    }
    if (imageId) await checkReferences(accountId, { steps: [{ image_id: imageId }] });
    void user;
    return ch;
  };

  api.get('/api/campaigns', admins, async (req: any) => astore.listCampaigns(scopeAccount(req.user, req.query.account_id)));

  api.post('/api/campaigns', admins, async (req: any) => {
    const accountId = await targetAccount(req.user, req.body?.account_id);
    const b = parse(CampaignBody, await scheduleBody(req.body, accountId));
    b.channel_ids = [...new Set(b.channel_ids)].filter((x) => x !== b.channel_id);
    await checkChannel(req.user, accountId, b.channel_id, b.image_id, b.channel_ids);
    await checkCampaignFlow(accountId, b);
    const refs = { wa_template: b.wa_template };
    await checkReferences(accountId, refs);
    return astore.saveCampaign(accountId, { ...b, scheduled_at: b.scheduled_at ? new Date(b.scheduled_at) : null });
  });

  api.put('/api/campaigns/:id', admins, async (req: any) => {
    const c = await campaignFor(req.user, req.params.id);
    if (!['draft', 'scheduled'].includes(c.status)) throw new HttpError(400, 'Solo se editan campañas en borrador o programadas');
    const b = parse(CampaignBody, await scheduleBody({ ...c, scheduled_at: c.scheduled_at ? new Date(c.scheduled_at).toISOString() : null, ...(req.body ?? {}) }, c.account_id));
    b.channel_ids = [...new Set(b.channel_ids)].filter((x) => x !== b.channel_id);
    await checkChannel(req.user, c.account_id, b.channel_id, b.image_id, b.channel_ids);
    await checkCampaignFlow(c.account_id, b);
    const refs = { wa_template: b.wa_template };
    await checkReferences(c.account_id, refs, { clearMissing: true });
    b.wa_template = refs.wa_template ?? null;
    const saved = await astore.saveCampaign(c.account_id, { ...b, scheduled_at: b.scheduled_at ? new Date(b.scheduled_at) : null }, c.id);
    if (c.status === 'scheduled') {
      // Reprogramar con los datos nuevos.
      await astore.cancelJobs('campaign_id', c.id);
      await astore.setCampaignStatus(c.id, 'draft');
      await service.campaigns.launch(c.id).catch((e: any) => { throw new HttpError(400, `Se guardó, pero quedó en borrador y no saldrá: ${e?.message ?? e}`); });
    }
    return saved;
  });

  api.delete('/api/campaigns/:id', admins, async (req: any) => {
    const c = await campaignFor(req.user, req.params.id);
    if (c.status === 'sending') throw new HttpError(400, 'Cancela la campaña antes de eliminarla');
    await astore.cancelJobs('campaign_id', c.id);
    await astore.deleteCampaign(c.id);
    return { ok: true };
  });

  api.post('/api/campaigns/:id/preview', admins, async (req: any) => {
    const stored = await campaignFor(req.user, req.params.id);
    const body = req.body && Object.keys(req.body).length ? parse(CampaignBody, await scheduleBody({ ...stored, scheduled_at: stored.scheduled_at ? new Date(stored.scheduled_at).toISOString() : null, ...req.body }, stored.account_id)) : null;
    const c = body ? { ...stored, ...body, scheduled_at: body.scheduled_at ? new Date(body.scheduled_at) : null } : stored;
    if (body) await checkChannel(req.user, stored.account_id, body.channel_id, body.image_id, body.channel_ids);
    const settings = await astore.getSettings(c.account_id);
    const requireConsent = settings.consent.require_for_campaigns;
    const audience = await astore.campaignAudience(c, 100000, { requireConsent });
    const ch = await store.getChannel(c.channel_id);
    // Un flujo cuenta como tantos mensajes por persona como pasos tiene (para el cupo del plan).
    const flow = c.kind === 'sequence' && c.sequence_id ? await astore.getSequence(c.sequence_id) : null;
    if (flow && flow.account_id !== c.account_id) throw new HttpError(400, 'El flujo no pertenece a la cuenta');
    const perPerson = flow ? flow.steps.length : 1;
    return {
      count: audience.length,
      messages_per_person: perPerson,
      total_messages: audience.length * perPerson,
      excluded_no_consent: requireConsent ? await astore.campaignExcludedNoConsent(c) : 0,
      sample: audience.slice(0, 10).map((a) => a.name || a.push_name || (a.phone ? `+${a.phone}` : ch?.type === 'email' ? a.external_id : 'Cliente')),
      ...(ch?.type === 'email' ? { email_daily_cap: await emailDailyCap(c.account_id), problem: emailCampaignProblem(ch, c) || null } : {}),
      warning:
        ch?.type === 'email'
          ? 'Por correo, los primeros días sale un número limitado de correos al día para calentar el dominio; el resto pasa a los días siguientes. Cada correo lleva su enlace de baja.'
          : ch?.type === 'messenger' || ch?.type === 'instagram'
          ? 'Meta solo permite escribir a quienes enviaron un mensaje en las últimas 24 horas; el resto se omitirá.'
          : ch?.type === 'zernio' && ch.config.platform === 'whatsapp'
            ? (c.wa_template ? 'A quienes no escribieron en las últimas 24 horas se les enviará la plantilla elegida.' : 'Solo se escribirá a quienes enviaron un mensaje en las últimas 24 horas; para el resto elige una plantilla de WhatsApp aprobada.')
          : ch?.type === 'zernio' && ['instagram', 'facebook'].includes(ch.config.platform)
            ? 'Solo se escribirá a quienes enviaron un mensaje en las últimas 24 horas; el resto se omitirá.'
          : ch?.type === 'whatsapp'
            ? 'Envía solo a clientes que esperan saber de ti y con ritmo moderado: WhatsApp puede bloquear números que envían mensajes masivos no deseados.'
            : null,
    };
  });

  api.post('/api/campaigns/:id/launch', admins, async (req: any) => {
    const c = await campaignFor(req.user, req.params.id);
    try {
      const r = await service.campaigns.launch(c.id);
      await logEvent({ level: 'info', source: 'admin', message: `Campaña "${c.name}" ${r.status === 'scheduled' ? 'programada' : 'iniciada'} por ${req.user.email}`, accountId: c.account_id });
      return r;
    } catch (e: any) {
      throw new HttpError(400, e?.message ?? String(e));
    }
  });

  api.post('/api/campaigns/:id/cancel', admins, async (req: any) => {
    const c = await campaignFor(req.user, req.params.id);
    await service.campaigns.cancel(c.id);
    return astore.getCampaign(c.id);
  });

  api.get('/api/campaigns/:id/recipients', admins, async (req: any) => {
    const c = await campaignFor(req.user, req.params.id);
    return query(
      `SELECT r.*, ct.name, ct.push_name, ct.phone, ct.external_id, ch.type AS channel_type FROM campaign_recipients r
         JOIN conversations cv ON cv.id = r.conversation_id JOIN contacts ct ON ct.id = cv.contact_id JOIN channels ch ON ch.id = cv.channel_id
       WHERE r.campaign_id = $1 ORDER BY r.sent_at NULLS LAST LIMIT 1000`,
      [c.id],
    );
  });

  /* ------------------------------ Notificaciones (todos los roles) ------------------------------ */
  api.get('/api/notifications', async (req: any) => {
    const group = typeof req.query.group === 'string' && ALERT_GROUPS.some((g) => g.key === req.query.group) ? req.query.group : null;
    const [items, unread, failing] = await Promise.all([
      astore.listNotifications(req.user.id, Math.min(Number(req.query.limit) || 50, 200), scopeAccount(req.user), group ? kindsOfGroup(group) : null),
      astore.unreadCount(req.user.id, scopeAccount(req.user)),
      whatsappFailing(req.user.id),
    ]);
    // Por dónde le llegó cada aviso (WhatsApp, correo) y si falló: solo las entregas de quien lo ve.
    const deliveries = await deliveriesFor(items.map((n: any) => n.id));
    return { unread, items: items.map((n: any) => ({ ...n, deliveries: deliveries.get(String(n.id)) ?? [] })), groups: alertGroupsForPanel(), whatsapp_failing: failing };
  });

  /** Avisos al equipo que no llegaron (WhatsApp o correo) en los últimos días. Solo administradores. */
  api.get('/api/alert-deliveries', { preHandler: requireRole('admin') }, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query.account_id);
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 30);
    return failedDeliveries(accountId, days);
  });

  /** Vuelve a intentar una entrega que no llegó. */
  api.post('/api/alert-deliveries/:id/retry', { preHandler: requireRole('admin') }, async (req: any) => {
    if (!/^\d+$/.test(String(req.params.id))) throw notFound('Entrega no encontrada');
    const accountId = await targetAccount(req.user, req.body?.account_id ?? req.query.account_id);
    const status = await retryDelivery(req.params.id, accountId);
    if (!status) throw notFound('Entrega no encontrada');
    return { status };
  });

  /** Grupos de avisos para «Mis avisos» (Mi perfil y Mi equipo). */
  api.get('/api/alert-groups', async () => alertGroupsForPanel());

  api.post('/api/notifications/read', async (req: any) => {
    const { ids } = parse(z.object({ ids: z.array(z.number().int()).optional() }), req.body);
    await astore.markNotificationsRead(req.user.id, ids, scopeAccount(req.user));
    return { ok: true };
  });

  /** Aviso interno manual (a todo el equipo, a un rol, a personas o por turnos). Solo administradores. */
  api.post('/api/notifications/send', { preHandler: requireRole('admin') }, async (req: any) => {
    const accountId = await targetAccount(req.user, req.body?.account_id ?? req.query.account_id);
    const b = parse(NoticeBody, req.body);
    const r = await sendNotice(service, accountId, b);
    await logEvent({ level: 'info', source: 'admin', message: `Aviso interno enviado por ${req.user.email} a ${r.recipients.length} persona(s)${b.round_robin ? ' (por turnos)' : ''}`, accountId });
    return { ok: true, sent_to: r.recipients.length, recipients: r.recipients };
  });

  void notFound;
}
