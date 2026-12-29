import { accountAi } from '../ai/budget.js';
import { assertUploadAllowed } from '../billing/limits.js';
import { assertAiAllowed } from '../ai/gate.js';
import { agentVersionRoutes } from './agent-versions.js';
import type { PoolClient } from 'pg';
import { buildAgent, withTemplateDefaults, WizardSchema } from '../templates/agent-builder.js';
import * as astore from '../automation/store.js';
import { DEFAULT_HOURS, type WeeklyHours } from '../automation/types.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parsePayload } from '../automation/buttons.js';
import { assertAccount, botFor, HttpError, notFound, requireRole, scopeAccount, targetAccount } from '../access.js';
import { getCalculator } from '../store/quote-calculators.js';
import { publicChannel } from '../channels/index.js';
import { query, withTransaction } from '../db.js';
import { config } from '../config.js';
import { indexKnowledge, knowledgeIndexStatus, semanticKnowledge } from '../engine/knowledge.js';
import { activationStatus } from '../engine/semantic-activation.js';
import { knowledgeReadiness } from '../engine/knowledge-readiness.js';
import { semanticPolicy } from '../engine/semantic-policy.js';
import { validEmbedding } from '../ai/provider.js';
import { dismissUnanswered, listUnanswered, QUESTION_MAX, teachAnswer } from '../engine/unanswered.js';
import { selectKnowledge } from '../engine/knowledge-search.js';
import { reserveEmbeddingTokens } from '../engine/semantic-policy.js';
import { mentionsPhotoCode, photoWarnings } from '../engine/photo-check.js';
import { isSensitiveField } from '../engine/safety.js';
import { imageAbsolutePath } from '../engine/transport.js';
import { assertWithinLimit, assertWithinLimitLocked } from '../billing/limits.js';
import { logEvent } from '../logs.js';
import type { ChatService } from '../service.js';
import * as store from '../store/index.js';
import { AiSettingsSchema, DataFieldSchema, FlowSchema, ImageSendWhenSchema, imageSendWhen, PersonalitySchema, RulesSchema, SavedMessagesSchema, type Chatbot, type SavedMessage, type User } from '../types.js';
import { alignFixedMessages, BUSINESS_TYPES, chatbotFromTemplate } from '../templates/business.js';
import { dispositionHeader, parse, readUpload, saveFile, sendRanged, type UploadFile } from './util.js';
import { cleanSourceUrl } from '../knowledge-import.js';
import { cleanSourceName, SOURCE_NAME_MAX } from '../knowledge-sources.js';

const ChatbotBody = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  active: z.boolean().optional(),
  personality: PersonalitySchema.optional(),
  rules: RulesSchema.optional(),
  // Sin .default(): un PUT parcial no debe reiniciar los campos.
  // Datos a recopilar y apartado "Preguntas" (los datos con pregunta, en orden). La clave identifica la respuesta.
  data_fields: z
    .array(DataFieldSchema)
    .refine((list) => new Set(list.map((f) => f.key)).size === list.length, { message: 'Hay dos preguntas o datos con la misma clave' })
    // Una respuesta con clave de dato sensible nunca se guarda: la pregunta se repetiría para siempre. Una lista fija de
    // opciones ("¿Tarjeta o efectivo?") sí se puede.
    .superRefine((list, ctx) => {
      const bad = list.find((f) => f.question.trim() && isSensitiveField(f.key) && !(f.type === 'option' && f.options.length));
      if (bad) ctx.addIssue({ code: 'custom', message: `La clave "${bad.key}" parece de un dato sensible (tarjeta, NIP, contraseña): esa respuesta no se guardaría. Usa otra clave para esa pregunta.` });
    })
    // Caminos por respuesta: solo hacia adelante (así el recorrido no puede dar vueltas) y desde una opción que existe.
    .superRefine((list, ctx) => {
      const questions = list.filter((f) => f.question.trim());
      for (const [i, q] of questions.entries()) {
        for (const b of q.branches) {
          if (q.type !== 'option' || !q.options.some((o) => o.trim().toLowerCase() === b.option.trim().toLowerCase())) {
            return ctx.addIssue({ code: 'custom', message: `La pregunta «${q.question.trim()}» tiene un camino para «${b.option}», que no es una de sus opciones.` });
          }
          if (b.goto !== 'end' && b.goto !== 'handoff' && !questions.slice(i + 1).some((x) => x.key === b.goto)) {
            return ctx.addIssue({ code: 'custom', message: `En «${q.question.trim()}», la respuesta «${b.option}» lleva a una pregunta que no está después de ella. Un camino solo puede ir hacia adelante.` });
          }
        }
      }
    })
    .optional(),
  flow: FlowSchema.optional(),
  ai: AiSettingsSchema.optional(),
  saved_messages: SavedMessagesSchema.optional(),
  /**
   * Al quitar o reordenar etapas del recorrido: etapa anterior (posición + 1) → etapa nueva (0 = se quitó). Las fotos y
   * los mensajes guardados que se envían en una etapa la siguen.
   */
  flow_step_map: z.array(z.number().int().min(0).max(50)).max(50).optional(),
});

type ActivationRules = { activation: { mode: string; on_keywords: string[] } };
const keywordsWithoutWords = (rules: ActivationRules | undefined) => rules?.activation.mode === 'keywords' && !rules.activation.on_keywords.some((k) => k.trim());

/**
 * En modo "solo con palabras" sin ninguna palabra, el asistente nunca respondería solo. Se avisa al configurarlo; un
 * asistente que ya estaba así (se enciende con reglas o con el botón) puede seguir guardando lo demás.
 */
function checkActivation(rules: ActivationRules | undefined, before?: ActivationRules) {
  if (keywordsWithoutWords(rules) && !keywordsWithoutWords(before)) {
    throw new HttpError(400, 'Para que responda solo con palabras de activación, agrega al menos una palabra.');
  }
}

/**
 * La foto de un mensaje guardado debe ser del mismo asistente (nunca de otro ni de otra cuenta). Una que ya tenía
 * guardada y se borró después no bloquea el guardado (al enviarlo, sale solo el texto).
 */
async function checkSavedImages(botId: string | null, list: SavedMessage[] | undefined, before: SavedMessage[] = []) {
  const kept = new Set(before.map((m) => m.image_id).filter(Boolean));
  const withImage = (list ?? []).filter((m) => m.image_id && !kept.has(m.image_id));
  if (!withImage.length) return;
  const own = new Set(botId ? (await store.listImages(botId)).map((i) => i.id) : []);
  const bad = withImage.find((m) => !own.has(m.image_id));
  if (bad) throw new HttpError(400, `La foto del mensaje guardado "${bad.code}" no pertenece a este asistente`);
}

/** La calculadora de cotización del agente es de su cuenta y está activa; y algo sale al cliente (desglose o PDF). */
async function checkQuoteCalculator(bot: Chatbot, quotes: Chatbot['ai']['quotes'] | undefined) {
  if (!quotes?.calculator_id) return;
  const calc = await getCalculator(bot.account_id, quotes.calculator_id).catch(() => null);
  if (!calc) throw new HttpError(400, 'Esa calculadora de cotización no existe en esta cuenta');
  if (!calc.active) throw new HttpError(400, `La calculadora «${calc.name}» está apagada: actívala antes de usarla en el agente`);
  if (!quotes.send_summary && !quotes.send_pdf) throw new HttpError(400, 'Elige al menos una forma de enviar la cotización: el desglose en el chat o el PDF');
}

const KnowledgeBody = z.object({
  category: z.string().max(60).optional(),
  title: z.string().min(1).max(200).optional(),
  content: z.string().max(50000).optional(),
  always_include: z.boolean().optional(),
  active: z.boolean().optional(),
  sort_order: z.number().int().optional(),
  // AI-11: sin usuario, contraseña, query ni fragmento (el agente puede citar la fuente a un cliente).
  source_url: z.string().max(2000).url().refine(value=>['http:','https:'].includes(new URL(value).protocol),'La fuente debe usar HTTP o HTTPS').transform(value=>cleanSourceUrl(value)).nullable().optional(),
  source_name: z.string().max(SOURCE_NAME_MAX).transform((value) => cleanSourceName(value)).nullable().optional(),
});

const ImageMeta = z.object({
  code: z.string().regex(/^[a-z0-9_-]+$/, 'ID: solo minúsculas, números, guion y guion bajo').max(60).optional(),
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(1000).optional(),
  usage_rule: z.string().max(1000).optional(),
  caption: z.string().max(1000).optional(),
  active: z.boolean().optional(),
  // En un formulario con archivo llega como texto JSON.
  send_when: z
    .preprocess((v) => {
      if (typeof v !== 'string') return v;
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    }, ImageSendWhenSchema)
    .optional(),
});

const KIND_LABEL: Record<string, string> = { image: 'Foto', video: 'Video', document: 'Documento', audio: 'Audio' };

/** Nombre con que llega al cliente un documento, video o audio: el original, o el nombre que le dio el negocio con su extensión. */
function libraryFileName(file: UploadFile, name: string) {
  if (file.kind === 'image') return '';
  const original = file.fileName.replace(/[\\/\x00-\x1f\x7f"]/g, ' ').trim();
  if (original && path.extname(original).toLowerCase() === file.ext) return original.slice(0, 120);
  const base = name.replace(/[\\/\x00-\x1f\x7f"]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'archivo';
  return `${base}${file.ext}`;
}

/** Los agentes solo ven nombre y estado (para filtros); la configuración es de administradores. */
function visibleBot(user: User, bot: Chatbot) {
  if (user.role === 'agent') return { id: bot.id, account_id: bot.account_id, name: bot.name, active: bot.active };
  return bot;
}

/**
 * El horario del asistente se guarda en la cuenta solo si nadie lo había guardado antes: ni marcado como revisado ni
 * cambiado del de ejemplo. Es un solo UPDATE condicional, así que dos creaciones a la vez (o una con «Horario y
 * ajustes») no pisan un horario ya ajustado. Si falla, el agente ya quedó creado: se registra y se sigue.
 */
async function saveWizardHours(accountId: string, hours: WeeklyHours | null): Promise<boolean> {
  if (!hours) return false;
  try {
    const saved = await query(
      `UPDATE accounts SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{business_hours}', $2::jsonb),
         onboarding = COALESCE(onboarding, '{}'::jsonb) || '{"hours": true}'::jsonb, updated_at = now()
       WHERE id = $1 AND NOT COALESCE((onboarding->>'hours')::boolean, false)
         AND (settings->'business_hours' IS NULL OR settings->'business_hours' = $3::jsonb)
       RETURNING id`,
      [accountId, JSON.stringify(hours), JSON.stringify(DEFAULT_HOURS)],
    );
    return saved.length > 0;
  } catch (error) {
    await logEvent({ level: 'warn', source: 'admin', message: `No se guardó el horario elegido al crear el agente: ${(error as Error).message}`, accountId });
    return false;
  }
}

export async function chatbotRoutes(api: FastifyInstance, service: ChatService) {
  const admins = { preHandler: requireRole('admin') };

  /* ------------------------------ Chatbots ------------------------------ */
  api.get('/api/chatbots', async (req: any) => (await store.listChatbots(scopeAccount(req.user, req.query.account_id))).map((b) => visibleBot(req.user, b)));

  /**
   * Vista previa del agente que se creará con el asistente (no guarda nada): el prompt armado con los lineamientos,
   * lo que se aprenderá de los documentos y si se creará un servicio de la agenda.
   */
  api.post('/api/chatbots/draft', admins, async (req: any) => {
    const w = parse(WizardSchema, withTemplateDefaults(req.body));
    const built = buildAgent(w);
    return {
      name: built.name,
      prompt: built.prompt,
      goal: built.flow.goal,
      knowledge: built.knowledge.map((k) => ({ title: k.title, chars: k.content.length })),
      creates_service: built.service?.name ?? null,
      enough_knowledge: built.enoughKnowledge,
    };
  });

  /** Crea el agente completo a partir de las respuestas del asistente: prompt, reglas, recorrido, conocimiento y (si agenda) el servicio. */
  api.post('/api/chatbots/wizard', admins, async (req: any) => {
    const w = parse(WizardSchema, withTemplateDefaults(req.body));
    const accountId = await targetAccount(req.user, req.body?.account_id ?? req.query.account_id);
    const built = buildAgent(w);
    if (!built.enoughKnowledge) throw new HttpError(400, 'Cuéntanos a qué se dedica tu empresa o sube un documento: el agente solo responde con la información que le des.');
    const created = await withTransaction(async (client) => {
      // La misma solicitud repetida (reintento, doble clic) devuelve el agente que ya creó, sin crear otro.
      if (w.request_id) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('wizard:' || $1 || ':' || $2, 0))`, [accountId, w.request_id]);
        const prev = (await client.query(`SELECT id FROM chatbots WHERE account_id = $1 AND creation_ref = $2`, [accountId, w.request_id])).rows[0];
        if (prev) return { bot: null, repeatedId: prev.id as string };
      }
      await assertWithinLimitLocked(client, accountId, 'chatbots');
      // Nace apagado para probarlo en el simulador; se enciende solo al conectar su WhatsApp (start_on_connect).
      const bot = await store.createChatbot(accountId, {
        name: built.name, active: false, personality: built.personality, rules: built.rules, flow: built.flow, data_fields: built.data_fields,
        start_on_connect: w.start_on_connect, creation_ref: w.request_id ?? null,
      }, client);
      for (const [i, k] of built.knowledge.entries()) await store.upsertKnowledge(bot.id, { ...k, ...(k.source_url ? { source_url: cleanSourceUrl(k.source_url) } : {}), active: true, sort_order: i }, client);
      return { bot, repeatedId: null };
    });
    if (created.repeatedId) return { ...(await store.getChatbot(created.repeatedId))!, service_created: null, repeated: true };
    const result = created.bot!;
    // La agenda se prepara aparte: si ya hay servicios, no se duplica.
    let service: { id: string; name: string } | null = null;
    if (built.service && !(await astore.listServices(accountId)).length) {
      const s = await astore.saveService(accountId, built.service);
      service = { id: s!.id, name: s!.name };
    }
    // El giro elegido aquí también es el de la cuenta si aún no tenía uno: así el equipo de agentes recibe su guía.
    const giro = w.company.business_type;
    if (giro !== 'otro' && BUSINESS_TYPES.some((t) => t.key === giro)) {
      const acc = await store.getAccount(accountId);
      if (acc && (!acc.business_type || acc.business_type === 'otro')) await store.updateAccount(accountId, { business_type: giro });
    }
    const hoursSaved = await saveWizardHours(accountId, w.hours);
    await logEvent({ level: 'info', source: 'admin', message: `Agente creado con el asistente: ${result.name} (${w.scope.role}${service ? `, servicio "${service.name}"` : ''}${w.start_on_connect ? '; se encenderá al conectar su WhatsApp' : ''}${hoursSaved ? '; horario de atención guardado' : ''})`, accountId, chatbotId: result.id });
    return { ...result, service_created: service, hours_saved: hoursSaved };
  });

  api.post('/api/chatbots', admins, async (req: any) => {
    const b = parse(ChatbotBody.extend({ account_id: z.string().uuid().optional(), template: z.string().max(40).optional(), setup: z.object({
      goal: z.string().trim().min(1).max(2000),
      questions: z.string().trim().min(1).max(4000),
      knowledge: z.string().trim().min(1).max(50000),
    }).optional() }), req.body);
    const accountId = await targetAccount(req.user, b.account_id);
    await assertWithinLimit(accountId, 'chatbots');
    // Un asistente nuevo todavía no tiene fotos.
    await checkSavedImages(null, b.saved_messages);
    checkActivation(b.rules);
    // Igual que al editar: la calculadora es de esta cuenta y está activa.
    await checkQuoteCalculator({ account_id: accountId } as Chatbot, b.ai?.quotes);
    const { template, account_id, setup, ...input } = b;
    void account_id;
    let base: Record<string, unknown> = {};
    if (template) {
      // Nace con la plantilla del giro: personalidad, reglas, flujo y datos a pedir ya listos para ajustar.
      const acc = await store.getAccount(accountId);
      const tpl = chatbotFromTemplate({ business_type: template, company: input.name || acc!.name, assistant_name: '', description: '' });
      base = {
        personality: PersonalitySchema.parse(tpl.personality),
        rules: RulesSchema.parse(tpl.rules),
        flow: FlowSchema.parse(tpl.flow),
        data_fields: tpl.data_fields.map((f) => DataFieldSchema.parse(f)),
      };
    }
    const prepared = { name: 'Nuevo chatbot', ...base, ...input };
    if (setup) {
      prepared.active = false;
      prepared.personality = PersonalitySchema.parse({
        ...(base.personality as object), ...(input.personality ?? {}),
        prompt: `Eres el asistente de ${prepared.name}.\n\nOBJETIVO\nCumple el objetivo configurado para este agente.\n\nPREGUNTAS CLAVE\n${setup.questions}\n\nFORMA DE ATENDER\nResponde de forma amable y breve. Haz una pregunta a la vez y no repitas datos que el cliente ya dio. Guarda automáticamente las respuestas y sus correcciones en el contacto y la conversación. Usa el conocimiento para responder; no inventes información. Si necesitas confirmación o el cliente pide una persona, transfiere al equipo.`,
      });
      prepared.flow = FlowSchema.parse({ ...(base.flow as object), ...(input.flow ?? {}), goal: setup.goal, steps: [] });
      prepared.data_fields = [];
    }
    const bot = await withTransaction(async (client) => {
      await assertWithinLimitLocked(client, accountId, 'chatbots');
      const created = await store.createChatbot(accountId, prepared, client);
      if (setup) await store.upsertKnowledge(created.id, { title: 'Información del negocio', content: setup.knowledge, category: 'general' }, client);
      return created;
    });
    await logEvent({ level: 'info', source: 'admin', message: `Chatbot creado: ${bot.name}`, accountId, chatbotId: bot.id });
    return bot;
  });

  api.get('/api/chatbots/:id', async (req: any) => {
    const bot = await botFor(req.user, req.params.id);
    // El token del webhook y el código de inserción permiten enviar mensajes al canal: los agentes no los ven.
    const channels = (await store.listChannels(bot.account_id, { chatbotId: bot.id })).map((c) => publicChannel(c, req.user));
    return { ...visibleBot(req.user, bot), channels, photo_warnings: photoWarnings(bot, await store.listImages(bot.id)) };
  });

  const normalizeConfiguration = async (existing: Chatbot, input: unknown): Promise<Record<string,any>> => {
    const raw = (input ?? {}) as Record<string, any>;
    const data: Record<string, any> = { ...parse(ChatbotBody, raw) };
    await checkSavedImages(existing.id, data.saved_messages, existing.saved_messages);
    // Las secciones se fusionan con lo guardado: enviar solo un campo no reinicia los demás.
    const sections = { personality: PersonalitySchema, rules: RulesSchema, flow: FlowSchema, ai: AiSettingsSchema } as const;
    for (const [key, schema] of Object.entries(sections)) {
      if (raw[key] && typeof raw[key] === 'object') {
        const merged = { ...(existing as any)[key], ...raw[key] };
        if (key === 'rules' && raw.rules.activation) {
          merged.activation = { ...existing.rules.activation, ...raw.rules.activation };
        }
        data[key] = schema.parse(merged);
      }
    }
    checkActivation(data.rules, existing.rules);
    await checkQuoteCalculator(existing, data.ai?.quotes);
    const formality = data.personality?.formality;
    if (formality && formality !== existing.personality.formality) data.rules = alignFixedMessages(data.rules ?? existing.rules, formality);
    return data;
  };
  const applyConfiguration = async (existing: Chatbot, patch: Record<string,any>, client: PoolClient, remapOnly = false) => {
    const stepMap: number[] | undefined = patch.flow_step_map;
    const data = { ...patch };
    delete data.flow_step_map;
    if (stepMap && data.flow) {
      // Una etapa que ya no existía antes (quedó de otro cambio) tampoco existe ahora: se quita.
      const remap = (n: number) => (n >= 1 && n <= stepMap.length ? stepMap[n - 1] : 0);
      for (const img of await store.listImages(existing.id)) {
        const w = imageSendWhen(img);
        if (!w.flow_steps.length) continue;
        const steps = [...new Set(w.flow_steps.map(remap).filter((n) => n > 0))];
        if (steps.join() !== w.flow_steps.join()) await store.updateImage(img.id, { send_when: { ...w, flow_steps: steps } }, client);
      }
      const saved: SavedMessage[] = data.saved_messages ?? existing.saved_messages;
      if (saved.some((m) => m.flow_step)) data.saved_messages = saved.map((m) => ({ ...m, flow_step: m.flow_step ? remap(m.flow_step) : 0 }));
      // Las conversaciones en curso siguen en la misma etapa (con su nuevo número).
      await store.remapFlowSteps(existing.id, stepMap, client);
    }
    return remapOnly ? existing : store.updateChatbot(existing.id, data, client);
  };
  await agentVersionRoutes(api, service, normalizeConfiguration, applyConfiguration);
  api.put('/api/chatbots/:id', admins, async (req: any) => {
    await botFor(req.user, req.params.id);
    const bot = await withTransaction(async client => {
      const row = (await client.query('SELECT * FROM chatbots WHERE id=$1 FOR UPDATE',[req.params.id])).rows[0];
      if(!row)throw notFound();
      const existing = (await store.getChatbot(row.id))!;
      await client.query("SELECT set_config('riverrun.author_id',$1,true),set_config('riverrun.author_name',$2,true)",[req.user.id,req.user.email]);
      const patch = await normalizeConfiguration(existing, req.body);
      // Encender o apagar a mano manda: ya no se enciende solo al conectar (nunca vuelve a encender uno que alguien apagó).
      if (typeof patch.active === 'boolean') patch.start_on_connect = false;
      return applyConfiguration(existing, patch, client);
    });
    if(bot)await logEvent({level:'info',source:'admin',message:`Configuración actualizada (${Object.keys(req.body??{}).join(', ')})`,accountId:bot.account_id,chatbotId:bot.id});
    return bot;
  });

  api.delete('/api/chatbots/:id', admins, async (req: any) => {
    const bot = await botFor(req.user, req.params.id);
    const imgs = await store.listImages(bot.id);
    await store.deleteChatbot(bot.id);
    for (const i of imgs) await fsp.rm(imageAbsolutePath(i), { force: true });
    await logEvent({ level: 'warn', source: 'admin', message: `Chatbot eliminado: ${bot.name}`, accountId: bot.account_id });
    return { ok: true };
  });

  /** Tras actualizar el agente: todas sus conversaciones empiezan de cero con la configuración nueva. */
  api.post('/api/chatbots/:id/restart-conversations', admins, async (req: any) => {
    const bot = await botFor(req.user, req.params.id);
    const restarted = await store.restartChatbotConversations(bot.id);
    await logEvent({ level: 'info', source: 'admin', message: `${req.user.email} reinició ${restarted} conversaciones del agente`, accountId: bot.account_id, chatbotId: bot.id });
    return { restarted };
  });

  /** Duplica un chatbot (configuración, conocimiento e imágenes), opcionalmente en otra cuenta. */
  api.post('/api/chatbots/:id/duplicate', admins, async (req: any) => {
    const src = await botFor(req.user, req.params.id);
    const { account_id } = parse(z.object({ account_id: z.string().uuid().optional() }), req.body);
    const accountId = await targetAccount(req.user, account_id ?? src.account_id);
    await assertWithinLimit(accountId, 'chatbots');
    // El alta va con la cuenta bloqueada: varias copias pedidas a la vez no rebasan el límite (PAY-19).
    const copy = await withTransaction(async (client) => {
      await assertWithinLimitLocked(client, accountId, 'chatbots');
      return store.createChatbot(accountId, {
        name: `${src.name} (copia)`,
        active: false,
        personality: src.personality,
        rules: src.rules,
        data_fields: src.data_fields,
        flow: src.flow,
        ai: src.ai,
      }, client);
    });
    for (const k of await store.listKnowledge(src.id)) {
      await store.upsertKnowledge(copy.id, { category: k.category, title: k.title, content: k.content, always_include: k.always_include, active: k.active, sort_order: k.sort_order, source_url: k.source_url, source_name: k.source_name });
    }
    // Una foto que no se puede copiar no deja una copia a medias (con una foto rota sin aviso): se deshace todo.
    const copies: string[] = [];
    const newImageId = new Map<string, string>();
    try {
      for (const img of await store.listImages(src.id)) {
        const rel = path.join(copy.id, `${crypto.randomUUID()}${path.extname(img.file_path)}`);
        await fsp.mkdir(path.join(config.uploadsDir, copy.id), { recursive: true });
        await fsp.copyFile(imageAbsolutePath(img), path.join(config.uploadsDir, rel));
        copies.push(path.join(config.uploadsDir, rel));
        const created = await store.insertImage({ ...img, chatbot_id: copy.id, file_path: rel, sha256: img.sha256 });
        newImageId.set(img.id, created.id);
      }
    } catch (e: any) {
      for (const f of copies) await fsp.rm(f, { force: true }).catch(() => undefined);
      await store.deleteChatbot(copy.id);
      await logEvent({ level: 'error', source: 'admin', message: `No se duplicó el asistente ${src.name}: falta una foto (${e?.message ?? e})`, accountId, chatbotId: src.id });
      throw new HttpError(500, 'No se pudo copiar una de las fotos del asistente; la copia no se creó. Revisa las fotos del original.');
    }
    // Los mensajes guardados apuntan a las fotos copiadas, nunca a las del asistente original.
    if (src.saved_messages.length) {
      const saved = src.saved_messages.map((m) => ({ ...m, image_id: m.image_id ? newImageId.get(m.image_id) ?? '' : '' })).filter((m) => m.text || m.image_id);
      return (await store.updateChatbot(copy.id, { saved_messages: saved }))!;
    }
    return copy;
  });

  /* ------------------------------ Conocimiento ------------------------------ */
  const knowledgeFor = async (user: User, id: string) => {
    const k = await store.getKnowledge(id);
    if (!k) throw notFound();
    await botFor(user, k.chatbot_id);
    return k;
  };

  // Account-wide activation, authorized through an agent owned by the caller's account.
  api.get('/api/chatbots/:id/semantic', admins, async (req:any)=>{
    const bot=await botFor(req.user,req.params.id);
    const [status,database]=await Promise.all([activationStatus(bot.account_id),knowledgeReadiness()]);
    return {...status,database:{ready:database.database_ready,vector_version:database.vector_version,pending_migrations:database.pending_migrations},provider_configured:!!config.openai.apiKey};
  });
  api.post('/api/chatbots/:id/semantic/verify', admins, async(req:any)=>{
    const bot=await botFor(req.user,req.params.id);
    const ai=service.aiProvider;
    if(!ai.embed || !config.openai.apiKey) throw new HttpError(400,'Configura el proveedor de embeddings antes de comprobarlo.');
    if(!(await knowledgeReadiness()).database_ready) throw new HttpError(409,'La base de datos no está lista para búsqueda semántica.');
    try {
      const text='Prueba sintética de conocimiento semántico.';
      const result=await accountAi(ai,bot.account_id,bot.id,'embedding',()=>reserveEmbeddingTokens(bot.account_id,[text])).embed!([text],config.knowledgeSearch.model);
      if(result.vectors.length!==1||!validEmbedding(result.vectors[0])) throw new Error('invalid');
      await store.insertAiRun({account_id:bot.account_id,chatbot_id:bot.id,conversation_id:null,kind:'embedding',model:result.model,input_tokens:result.input_tokens,cached_tokens:0,output_tokens:0,latency_ms:result.latency_ms,cost_usd:result.cost_usd});
      await query(`INSERT INTO semantic_settings(account_id,verified_model) VALUES($1,$2) ON CONFLICT(account_id) DO UPDATE SET verified_model=$2,updated_at=now()`,[bot.account_id,config.knowledgeSearch.model]);
      return {verified:true,model:config.knowledgeSearch.model};
    } catch { throw new HttpError(502,'No se pudo comprobar el proveedor. Revisa su configuración, saldo y presupuesto.'); }
  });
  api.post('/api/chatbots/:id/semantic/prepare', admins, async(req:any)=>{
    const bot=await botFor(req.user,req.params.id);
    const body=parse(z.object({daily_token_budget:z.number().int().min(100).max(10000000)}),req.body);
    const status=await activationStatus(bot.account_id);
    if(status.force_off || !status.available || status.verified_model!==config.knowledgeSearch.model) throw new HttpError(409,'Primero comprueba pgvector y el proveedor.');
    await query(`INSERT INTO semantic_settings(account_id,preparing,daily_token_budget) VALUES($1,true,$2) ON CONFLICT(account_id) DO UPDATE SET preparing=true,daily_token_budget=$2,updated_at=now()`,[bot.account_id,body.daily_token_budget]);
    // Bounded work here; the maintenance worker continues the rest without an open HTTP request.
    const bots=await store.listChatbots(bot.account_id);
    for(const item of bots) {if((await knowledgeIndexStatus(item)).pending_items) {await indexKnowledge(item,service.aiProvider,4).catch(()=>undefined);break;}}
    return activationStatus(bot.account_id);
  });
  api.post('/api/chatbots/:id/semantic/test', admins, async(req:any)=>{
    const bot=await botFor(req.user,req.params.id);
    const body=parse(z.object({query:z.string().trim().min(2).max(3000)}),req.body);
    const status=await activationStatus(bot.account_id);
    if(!status.preparing || status.pending_items || !status.available) throw new HttpError(409,'Termina la preparación antes de probar la búsqueda.');
    const items=await store.listKnowledge(bot.id,true);
    const semantic=await semanticKnowledge(bot,items,body.query,service.aiProvider,{preview:true});
    const current=await activationStatus(bot.account_id);
    if(!semantic || current.signature!==status.signature) throw new HttpError(409,'No hubo coincidencias confiables o cambió el conocimiento. Revisa los documentos y prueba de nuevo.');
    await query(`UPDATE semantic_settings SET tested_signature=$2,tested_at=now(),updated_at=now() WHERE account_id=$1`,[bot.account_id,status.signature]);
    const visible=(list:typeof items)=>list.map(k=>({id:k.id,title:k.title,content:k.content,source_url:k.source_url}));
    return {semantic:visible(semantic),lexical:visible(selectKnowledge(items,body.query,bot.ai.knowledge_char_budget)),ready:current.pending_items===0};
  });
  api.put('/api/chatbots/:id/semantic', admins, async(req:any)=>{
    const bot=await botFor(req.user,req.params.id);
    const body=parse(z.object({enabled:z.boolean()}),req.body);
    const status=await activationStatus(bot.account_id);
    if(body.enabled && (!status.ready || status.force_off)) throw new HttpError(409,'Comprueba, prepara y prueba el conocimiento antes de activarlo.');
    if(body.enabled) {
      const applied=await query(`UPDATE semantic_settings SET enabled=true,preparing=true,updated_at=now() WHERE account_id=$1 AND tested_signature=$2 AND verified_model=$3 RETURNING account_id`,[bot.account_id,status.signature,config.knowledgeSearch.model]);
      if(!applied.length) throw new HttpError(409,'El conocimiento cambió durante la activación. Prueba la búsqueda de nuevo.');
    } else await query(`INSERT INTO semantic_settings(account_id,enabled,preparing) VALUES($1,false,false) ON CONFLICT(account_id) DO UPDATE SET enabled=false,preparing=false,updated_at=now()`,[bot.account_id]);
    return activationStatus(bot.account_id);
  });

  api.get('/api/chatbots/:id/knowledge', admins, async (req: any) => store.listKnowledge((await botFor(req.user, req.params.id)).id));
  api.get('/api/chatbots/:id/knowledge/index', admins, async (req: any) => knowledgeIndexStatus(await botFor(req.user, req.params.id)));
  api.post('/api/chatbots/:id/knowledge/index', admins, async (req: any) => {
    const bot = await botFor(req.user, req.params.id);
    if (!(await semanticPolicy(bot.account_id)).preparing) throw new HttpError(400, 'Prepara o activa la búsqueda semántica para este perfil.');
    const status = await knowledgeIndexStatus(bot);

    if (!status.available) throw new HttpError(400, 'Instala la extensión pgvector y reinicia el backend.');
    await indexKnowledge(bot, service.aiProvider,Infinity,{retryNow:true});
    const result = await knowledgeIndexStatus(bot);
    if (!result.complete) throw new HttpError(409, 'Quedan documentos pendientes. Otra preparación o edición puede estar en curso; vuelve a intentarlo.');
    return result;
  });

  api.post('/api/chatbots/:id/knowledge', admins, async (req: any) => {
    const bot = await botFor(req.user, req.params.id);
    const b = parse(KnowledgeBody, req.body);
    if (!b.title) throw new HttpError(400, 'El título es obligatorio');
    return store.upsertKnowledge(bot.id, b);
  });

  api.put('/api/knowledge/:kid', admins, async (req: any) => {
    const k = await knowledgeFor(req.user, req.params.kid);
    return store.upsertKnowledge(k.chatbot_id, { ...parse(KnowledgeBody, req.body), id: k.id });
  });

  api.delete('/api/knowledge/:kid', admins, async (req: any) => {
    const k = await knowledgeFor(req.user, req.params.kid);
    await store.deleteKnowledge(k.id);
    return { ok: true };
  });

  /* ------------------------------ Preguntas sin respuesta ------------------------------ */
  const questionKeyField = z.string().trim().min(1).max(QUESTION_MAX);
  api.get('/api/chatbots/:id/unanswered', admins, async (req: any) => ({ questions: await listUnanswered((await botFor(req.user, req.params.id)).id) }));

  /** Enseña una respuesta: desde las preguntas pendientes, el simulador o lo que contestó una persona del equipo. */
  api.post('/api/chatbots/:id/unanswered/teach', admins, async (req: any) => {
    const bot = await botFor(req.user, req.params.id);
    const b = parse(z.object({
      question: z.string().trim().min(3, 'Escribe la pregunta').max(QUESTION_MAX),
      answer: z.string().trim().min(1, 'Escribe la respuesta').max(5000),
      key: questionKeyField.optional(),
    }), req.body);
    const r = await teachAnswer(bot.id, b);
    await logEvent({ level: 'info', source: 'admin', message: r.updated ? 'Se actualizó una respuesta enseñada al agente' : 'Se enseñó una respuesta al agente', accountId: bot.account_id, chatbotId: bot.id, details: { knowledge_id: r.item.id } });
    return r;
  });

  api.post('/api/chatbots/:id/unanswered/dismiss', admins, async (req: any) => {
    const bot = await botFor(req.user, req.params.id);
    return { dismissed: await dismissUnanswered(bot.id, parse(z.object({ key: questionKeyField }), req.body).key) };
  });

  /* ------------------------------- Imágenes ------------------------------- */
  const imageFor = async (user: User, id: string) => {
    const img = await store.getImage(id);
    if (!img) throw notFound('Imagen no encontrada');
    const bot = await store.getChatbot(img.chatbot_id);
    assertAccount(user, bot, 'Imagen no encontrada');
    return img;
  };

  // Los agentes también la consultan (para enviar fotos a mano desde una conversación); editar es solo de administradores.
  api.get('/api/chatbots/:id/images', async (req: any) => store.listImages((await botFor(req.user, req.params.id)).id));

  api.post('/api/chatbots/:id/images', admins, async (req: any) => {
    const bot = await botFor(req.user, req.params.id);
    const upload = await readUpload(req);
    const meta = parse(ImageMeta, upload.fields);
    if (!meta.code || !meta.name) throw new HttpError(400, 'El ID y el nombre son obligatorios');
    if (!upload.file) throw new HttpError(400, 'Falta el archivo');
    await assertUploadAllowed(bot.account_id, upload.file.buffer.length); // en pausa, ritmo y almacenamiento (IN-19)
    const rel = await saveFile(bot.id, upload.file);
    try {
      const img = await store.insertImage({
        chatbot_id: bot.id,
        code: meta.code,
        name: meta.name,
        description: meta.description ?? '',
        usage_rule: meta.usage_rule ?? '',
        caption: meta.caption ?? '',
        file_path: rel,
        mime_type: upload.file.mime,
        size_bytes: upload.file.buffer.length,
        kind: upload.file.kind,
        file_name: libraryFileName(upload.file, meta.name),
        active: meta.active ?? true,
        send_when: meta.send_when ?? {},
        sha256: upload.file.sha256,
      });
      await logEvent({ level: 'info', source: 'admin', message: `${KIND_LABEL[img.kind ?? 'image']} agregado a la biblioteca: ${img.code}`, accountId: bot.account_id, chatbotId: bot.id });
      return img;
    } catch (e) {
      await fsp.rm(path.join(config.uploadsDir, rel), { force: true });
      throw e;
    }
  });

  api.put('/api/images/:iid', admins, async (req: any) => {
    const img = await imageFor(req.user, req.params.iid);
    let fields: Record<string, unknown> = req.body ?? {};
    let file: UploadFile | undefined;
    if (req.isMultipart()) ({ fields, file } = await readUpload(req));
    const patch: Record<string, unknown> = { ...parse(ImageMeta, fields) };
    if (file) {
      const owner = (await store.getChatbot(img.chatbot_id))!.account_id;
      await assertUploadAllowed(owner, Math.max(0, file.buffer.length - (img.size_bytes ?? 0)));
      patch.file_path = await saveFile(img.chatbot_id, file);
      patch.mime_type = file.mime;
      patch.size_bytes = file.buffer.length;
      patch.sha256 = file.sha256;
      patch.kind = file.kind;
      patch.file_name = libraryFileName(file, String(patch.name ?? img.name));
    }
    let updated;
    try {
      updated = await store.updateImage(img.id, patch);
    } catch (e) {
      // Si no se pudo guardar (p. ej. el código ya existe), el archivo nuevo no debe quedar huérfano.
      if (file) await fsp.rm(path.join(config.uploadsDir, patch.file_path as string), { force: true });
      throw e;
    }
    if (file) await fsp.rm(imageAbsolutePath(img), { force: true });
    // Cambió el ID y las instrucciones todavía piden la foto con el ID anterior: se avisa (la IA ya no la encontraría).
    let warning = '';
    if (typeof patch.code === 'string' && patch.code !== img.code) {
      const bot = await store.getChatbot(img.chatbot_id);
      if (bot && mentionsPhotoCode(bot, img.code)) warning = `Las instrucciones todavía mencionan «${img.code}»: cámbialo por «${patch.code}» para que el asistente la encuentre.`;
    }
    return warning ? { ...updated, warning } : updated;
  });

  api.delete('/api/images/:iid', admins, async (req: any) => {
    const img = await imageFor(req.user, req.params.iid);
    const used = await store.deleteImage(img.id);
    await fsp.rm(imageAbsolutePath(img), { force: true });
    const names = [...used.automations.map((n) => `regla «${n}»`), ...used.sequences.map((n) => `secuencia «${n}»`)];
    if (names.length) {
      const bot = await store.getChatbot(img.chatbot_id);
      await logEvent({ level: 'warn', source: 'admin', message: `Foto ${img.code} eliminada: se quitó de ${names.join(', ')}`, accountId: bot?.account_id, chatbotId: img.chatbot_id });
    }
    return { ok: true, warning: names.length ? `La foto se quitó de: ${names.join(', ')}. Revisa que sigan enviando lo que esperas.` : '' };
  });

  // Los agentes también ven las imágenes (aparecen en las conversaciones).
  api.get('/api/images/:iid/file', async (req: any, reply) => {
    const img = await imageFor(req.user, req.params.iid);
    const p = imageAbsolutePath(img);
    if (!fs.existsSync(p)) throw notFound();
    reply.header('content-type', img.mime_type).header('cache-control', 'private, max-age=300').header('x-content-type-options', 'nosniff');
    // Un documento (p. ej. un .txt) no se abre en línea dentro del panel: se descarga con su nombre.
    if ((img.kind ?? 'image') === 'document') reply.header('content-disposition', dispositionHeader(img.file_name || img.code));
    return sendRanged(req, reply, p);
  });

  /* ------------------------------- Simulador ------------------------------- */
  const session = (s: unknown) => String(s || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'default';

  api.post('/api/chatbots/:id/playground', admins, async (req: any) => {
    const bot = await botFor(req.user, req.params.id);
    await assertAiAllowed(bot.account_id);
    const { session: sid, text, button } = (req.body ?? {}) as { session?: string; text?: string; button?: string };
    if (!text?.trim()) throw new HttpError(400, 'Escribe un mensaje');
    // Toque de un botón de un flujo: su identificador (cualquier otro valor se ignora).
    const tap = parsePayload(button) ? String(button) : undefined;
    // Primer mensaje de prueba: marca el paso «Pruébalo en el simulador» de la lista de pendientes.
    const acc = await store.getAccount(bot.account_id);
    if (acc && !acc.onboarding.test) await store.markOnboarding(bot.account_id, { test: true });
    return service.playground(bot, session(sid), text.trim().slice(0, 4000), tap);
  });

  // Probador de palabras: qué reglas, activadores y desactivadores se dispararían, sin IA y sin enviar nada.
  const TestMessageBody = z.object({
    text: z.string().trim().min(1, 'Escribe un mensaje').max(4000),
    first_message: z.boolean().default(false),
    channel_type: z.string().max(20).default('whatsapp'),
    agent: z.enum(['on', 'paused', 'waiting']).optional(),
    tags: z.array(z.string().max(60)).max(20).default([]),
  });
  api.post('/api/chatbots/:id/test-message', admins, async (req: any) => {
    const bot = await botFor(req.user, req.params.id);
    await assertAiAllowed(bot.account_id);
    const b = parse(TestMessageBody, req.body);
    const agent = b.agent ?? (bot.rules.activation.mode === 'keywords' ? 'waiting' : 'on');
    return service.automator.testMessage(bot, { text: b.text, firstMessage: b.first_message, channelType: b.channel_type, agent, tags: b.tags });
  });

  api.get('/api/chatbots/:id/playground/:session', admins, async (req: any) => {
    const bot = await botFor(req.user, req.params.id);
    const key = session(req.params.session);
    const [record] = await query<{ id: string; contact_id: string }>(`SELECT c.id, c.contact_id FROM conversations c JOIN contacts ct ON ct.id = c.contact_id JOIN channels ch ON ch.id = c.channel_id WHERE ch.chatbot_id = $1 AND ch.type = 'playground' AND ct.external_id = $2 ORDER BY c.created_at DESC LIMIT 1`, [bot.id, `playground:${key}`]);
    return { messages: await service.playgroundMessages(bot, key), contact: record ? await store.getContact(record.contact_id) : null, conversation: record ? await store.getConversation(record.id) : null };
  });

  api.delete('/api/chatbots/:id/playground/:session', admins, async (req: any) => {
    const bot = await botFor(req.user, req.params.id);
    await service.resetPlayground(bot, session(req.params.session));
    return { ok: true };
  });
}
