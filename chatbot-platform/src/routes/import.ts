import { accountAi } from '../ai/budget.js';
import { assertAiAllowed } from '../ai/gate.js';
/** Importar la información del negocio (web, PDF, foto, CSV o texto) para llenar el conocimiento sin escribirlo a mano. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { parse } from './util.js';
import { HttpError, requireRole, targetAccount } from '../access.js';
import { withTransaction } from '../db.js';
import type { AiProvider } from '../ai/provider.js';
import { checkImportRate, cleanSourceUrl, IMPORT_SECTIONS, importKnowledge, MAX_FILE_BYTES, normalizeUrl, sourceFromFile, sourceFromUrl, type ImportResult, type Source } from '../knowledge-import.js';
import { hoursFromText } from '../automation/hours-text.js';
import { logEvent } from '../logs.js';
import { readSite, type SiteReading } from '../site-brand/read.js';
import { BUSINESS_TYPES } from '../templates/business.js';
import * as store from '../store/index.js';
import { KNOWLEDGE_TITLES } from './onboarding.js';

const SAVE_NEEDS_REVIEW = 'Revisa la información antes de guardarla: impórtala, corrígela y guárdala desde la revisión.';

interface Input { source: Source | null; url?: string; hint: string; save: boolean; site?: SiteReading }

/** Lee el formulario (dirección, texto o archivo) y obtiene el material. */
async function readSource(req: any, site?: (url: string) => Promise<SiteReading | null>): Promise<Input> {
  let url = '';
  let text = '';
  let hint = '';
  let save = false;
  let file: { buffer: Buffer; mime: string; filename: string } | null = null;
  if (req.isMultipart?.()) {
    for await (const part of req.parts({ limits: { fileSize: MAX_FILE_BYTES, files: 1 } })) {
      if (part.type === 'file') {
        const buffer = await part.toBuffer();
        if (part.file.truncated) throw new HttpError(400, 'El archivo pesa más de 8 MB');
        if (buffer.length) file = { buffer, mime: part.mimetype, filename: part.filename || 'archivo' };
      } else if (part.fieldname === 'url') url = String(part.value);
      else if (part.fieldname === 'text') text = String(part.value);
      else if (part.fieldname === 'hint') hint = String(part.value);
      else if (part.fieldname === 'save') save = part.value === 'true';
    }
  } else {
    const b = req.body ?? {};
    url = typeof b.url === 'string' ? b.url : '';
    text = typeof b.text === 'string' ? b.text : '';
    hint = typeof b.hint === 'string' ? b.hint : '';
    save = b.save === true;
  }
  // Lo leído de una página o archivo se revisa antes de guardarse (puede traer texto que la persona no vio): se guarda
  // con import-reviewed, tal como quedó en la pantalla de revisión.
  if (save) throw new HttpError(400, SAVE_NEEDS_REVIEW);
  if (file) return { source: sourceFromFile(file), hint, save };
  if (url.trim()) {
    // Una hoja de Google no es la página del negocio; lo demás se intenta leer como sitio completo.
    const read = site && !normalizeUrl(url).pathname.startsWith('/spreadsheets/') ? await site(url) : null;
    if (read) return { source: read.source, url: url.trim(), hint, save, site: read };
    return { source: await sourceFromUrl(url), url: url.trim(), hint, save };
  }
  if (text.trim().length >= 20) return { source: { kind: 'text', text: text.trim(), label: 'texto pegado' }, hint, save };
  throw new HttpError(400, 'Pega la dirección de tu página, sube un archivo o pega el texto con tu información.');
}

export async function knowledgeImportRoutes(api: FastifyInstance, ai: AiProvider) {
  const admins = { preHandler: requireRole('admin') };

  const saveSections = async (botId: string, sections: Record<string, string>, url?: string | null) => withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['knowledge:' + botId]);
    const items = await store.listKnowledge(botId);
    const titles: string[] = [];
    for (const key of IMPORT_SECTIONS) {
      const content = (sections[key] || '').trim();
      if (!content) continue;
      const [category, title] = KNOWLEDGE_TITLES[key];
      const previous = items.find((item) => item.title === title);
      await store.upsertKnowledge(botId, { id: previous?.id, category, title, content, active: true, always_include: key !== 'faq', source_url: url ?? null }, client);
      titles.push(title);
    }
    return titles;
  });

  /** Guarda la propuesta editada de forma atómica; no vuelve a llamar al proveedor. */
  api.post('/api/chatbots/:id/knowledge/import-reviewed', admins, async (req: any) => {
    const bot = await store.getChatbot(req.params.id);
    if (!bot || await targetAccount(req.user, bot.account_id) !== bot.account_id) throw new HttpError(404, 'No encontrado');
    const body = parse(z.object({
      sections: z.object(Object.fromEntries(IMPORT_SECTIONS.map((key) => [key, z.string().max(50000).default('')]))).strict(),
      source_url: z.string().url().max(2000).refine((v) => cleanSourceUrl(v) !== null, 'La fuente debe usar HTTP o HTTPS').nullable().optional(),
    }), req.body);
    const source = cleanSourceUrl(body.source_url);
    const saved = await saveSections(bot.id, body.sections, source);
    if (saved.length) await logEvent({ level: 'info', source: 'admin', message: `Conocimiento importado y revisado${source ? ` de ${source}` : ''}: ${saved.join(', ')}`, accountId: bot.account_id, chatbotId: bot.id });
    return { saved };
  });

  const run = async (req: any, accountId: string, chatbotId: string | null, wholeSite = false) => {
    // Antes de contar el intento (en un formulario, `save` se rechaza al leerlo).
    if (req.body?.save === true) throw new HttpError(400, SAVE_NEEDS_REVIEW);
    // Leer logo, colores y contacto de una página no usa IA: al configurar la cuenta sirve aunque la IA aún no esté lista.
    const blocked = await assertAiAllowed(accountId).then(() => null, (e: unknown) => e);
    if (blocked && !(wholeSite && blocked instanceof HttpError)) throw blocked;
    await checkImportRate(accountId);
    const input = await readSource(req, wholeSite ? (url) => readSite(url, accountId) : undefined);
    // La página se abrió pero casi no trae texto: su identidad sirve igual y la persona escribe lo demás.
    if (blocked && !input.site) throw blocked;
    if (!input.source || blocked) return { ...input, result: null, notice: blocked instanceof HttpError ? blocked.message : '' };
    let result: ImportResult;
    try {
      result = await importKnowledge(accountAi(ai, accountId, chatbotId, 'import'), input.source, input.hint, input.site ? BUSINESS_TYPES.map((t) => t.key) : undefined);
    } catch (e: any) {
      await logEvent({ level: 'warn', source: 'ai', message: `No se pudo importar el conocimiento: ${e?.message ?? e}`, accountId, chatbotId: chatbotId ?? undefined });
      // Lo que se vio de la marca no se pierde porque la IA no pudo ordenar el texto.
      if (input.site && e instanceof HttpError) return { ...input, result: null, notice: e.message };
      throw e;
    }
    await store.insertAiRun({
      account_id: accountId,
      chatbot_id: chatbotId,
      conversation_id: null,
      kind: 'import',
      model: result.model,
      input_tokens: result.usage.input_tokens,
      cached_tokens: result.usage.cached_tokens,
      output_tokens: result.usage.output_tokens,
      cost_usd: result.cost_usd,
      latency_ms: result.latency_ms,
    });
    return { ...input, result, notice: '' };
  };

  // El horario que se entendió del texto (o null) se propone ya llenado en el asistente; la persona lo confirma.
  const view = (r: ImportResult, url?: string) => ({ description: r.description, sections: r.sections, source: r.source, source_url: url ?? null, truncated: r.truncated, hours: hoursFromText(r.sections.hours ?? '') });

  /** Lo que se vio de la marca en su página: se propone; nada se guarda hasta que la persona lo revisa. */
  const identityView = (site: SiteReading, result: ImportResult | null) => {
    const style = result?.style;
    const voice = style && { ...(style.formality ? { formality: style.formality } : {}), ...(style.tone.length ? { tone: style.tone } : {}), ...(style.words.length ? { words_use: style.words } : {}) };
    return {
      profile: { ...site.identity, ...(voice && Object.keys(voice).length ? { voice } : {}) },
      logo: site.logo ? `data:${site.logo.mime};base64,${site.logo.data.toString('base64')}` : null,
      business_type: style?.business_type || null,
      pages: site.pages,
    };
  };
  const EMPTY = Object.fromEntries(IMPORT_SECTIONS.map((k) => [k, ''])) as ImportResult['sections'];

  /**
   * Durante el asistente de configuración: solo devuelve la propuesta; el cliente la revisa y la guarda con el paso 2.
   * Con una página web lee el sitio (portada y páginas internas) y propone además la identidad del negocio.
   */
  api.post('/api/onboarding/import', admins, async (req: any) => {
    const accountId = await targetAccount(req.user, req.query.account_id);
    const { url, result, site, notice } = await run(req, accountId, null, true);
    if (!site) return view(result!, url);
    const identity = identityView(site, result);
    if (!result) return { description: site.identity.description ?? '', sections: EMPTY, source: new URL(site.pages[0]).hostname, source_url: url ?? null, truncated: false, hours: null, identity, needs_text: true, notice };
    const seen = view(result, url);
    return { ...seen, description: seen.description || (site.identity.description ?? ''), truncated: seen.truncated || site.truncated, hours: seen.hours ?? hoursFromText(site.identity.contact?.hours ?? ''), identity };
  });

  /** En el conocimiento del chatbot: devuelve la propuesta para revisarla; se guarda con import-reviewed. */
  api.post('/api/chatbots/:id/knowledge/import', admins, async (req: any) => {
    const bot = await store.getChatbot(req.params.id);
    if (!bot) throw new HttpError(404, 'No encontrado');
    const accountId = await targetAccount(req.user, bot.account_id);
    if (accountId !== bot.account_id) throw new HttpError(404, 'No encontrado');
    const { url, result } = await run(req, bot.account_id, bot.id);
    return view(result!, url);
  });
}
