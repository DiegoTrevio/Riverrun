import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { HttpError, requireRole, targetAccount } from '../access.js';
import { adsOverview, disconnectAdConnection, finishAdsConnect, queueAdSync, startAdsConnect } from '../ads/ads.js';
import { ZernioBusyError } from '../channels/zernio-budget.js';
import { ZernioOwnershipError } from '../channels/zernio-connect.js';
import { ZernioError, zernioEnabled } from '../channels/zernio.js';
import { config } from '../config.js';
import { queryOne } from '../db.js';
import { ipLimitKey, limited } from '../identity/rate-limit.js';
import { logEvent } from '../logs.js';
import { assertRecentMfa, stepUp } from '../identity/step-up.js';
import { judgeOverview, runJudge, saveJudgeSettings } from '../ads/judge.js';
import { MetaSalesError, metaSalesOverview, prepareMeta, runMetaSales, saveMetaSalesSettings } from '../ads/meta-sales.js';
import {
  callMetaMcpTool, connectMetaMcpToken, disconnectMetaMcp, finishMetaMcpOAuth, inspectMetaMcpTool, listMetaMcpTools,
  META_MCP_NONCE_COOKIE, metaMcpEnabled, metaMcpOverview, startMetaMcpOAuth, syncMetaMcp, updateMetaMcpSettings, uploadAssetToMetaMcp,
} from '../ads/meta-mcp.js';
import { AD_DESTINATIONS, SPECIAL_CATEGORIES, WEB_CTAS } from '../ads/destinations.js';
import { AD_VIDEO_MAX_BYTES, checkDraft, createDraft, deleteAdAsset, deleteDraft, launchDraft, resolveUnconfirmed, setDraftRunning, updateDraft, uploadAdAsset, whatsappAdsOverview, type AdDraftInput } from '../ads/whatsapp.js';
import { withUploadSlot } from '../upload-slots.js';
import { assertVerified } from './onboarding.js';
import { parse } from './util.js';

/**
 * Anuncios de todas las redes (Zernio Ads): la pantalla Anuncios, conectar y desconectar el administrador de anuncios de
 * cada red, «Actualizar» y el retorno de la autorización. Solo dueño y administradores.
 */

const zernioOn = () => {
  if (!zernioEnabled()) throw new HttpError(400, 'Las redes sociales no están activadas en esta instalación. Pide al administrador que active la conexión con las redes.');
};

async function viaZernio<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    if (e instanceof ZernioBusyError) throw new HttpError(503, 'La conexión con las redes está ocupada en este momento; inténtalo de nuevo en un minuto.');
    if (e instanceof ZernioOwnershipError) throw new HttpError(409, e.message);
    if (e instanceof ZernioError && e.status === 402) throw new HttpError(402, 'La cuenta de conexión de la plataforma necesita un método de pago para conectar anuncios. Avisa al administrador.');
    if (e instanceof ZernioError) throw new HttpError(502, `La conexión con las redes respondió con un error: ${e.message}`);
    throw e;
  }
}

const idParam = (req: any) => parse(z.object({ id: z.string().uuid() }), req.params).id;
/** El negocio pedido (solo el superadmin elige uno; los demás siempre ven el suyo). */
const accountQuery = z.object({ account_id: z.string().uuid().optional() });
const accountOf = (req: any) =>
  targetAccount(req.user, parse(accountQuery, { account_id: req.body?.account_id ?? req.query?.account_id }).account_id);

export async function adsRoutes(api: FastifyInstance) {
  const admins = { preHandler: requireRole('admin') };

  api.get('/api/ads', admins, async (req: any) => adsOverview(await accountOf(req)));

  api.post('/api/ads/connect', admins, async (req: any) => {
    assertVerified(req.user);
    zernioOn();
    const b = parse(z.object({ network: z.string().max(40), account_id: z.string().uuid().optional() }), req.body ?? {});
    const accountId = await accountOf(req);
    if (await limited(`ads-connect:${accountId}`, 10, 60_000)) throw new HttpError(429, 'Espera un minuto antes de volver a conectar.');
    return viaZernio(() => startAdsConnect(accountId, b.network, req.user.id));
  });

  /** «Actualizar»: trae de nuevo las cifras de una red (como máximo unas veces por minuto). */
  api.post('/api/ads/connections/:id/sync', admins, async (req: any) => {
    const accountId = await accountOf(req);
    const id = idParam(req);
    const own = await queryOne<{ platform: string }>(`SELECT platform FROM ad_connections WHERE id = $1 AND account_id = $2`, [id, accountId]);
    if (!own) {
      if (!zernioEnabled() && !metaMcpEnabled()) zernioOn();
      throw new HttpError(404, 'Conexión de anuncios no encontrada');
    }
    if (own.platform !== 'meta_mcp') zernioOn();
    if (await limited(`ads-sync:${id}`, 3, 60_000)) throw new HttpError(429, 'Espera un minuto antes de volver a actualizar.');
    await queueAdSync(accountId, id, 0);
    return { ok: true };
  });

  api.post('/api/ads/connections/:id/disconnect', admins, async (req: any) => {
    const accountId = await accountOf(req);
    const id = idParam(req);
    const own = await queryOne<{ platform: string }>(`SELECT platform FROM ad_connections WHERE id = $1 AND account_id = $2`, [id, accountId]);
    if (!own) {
      if (!zernioEnabled() && !metaMcpEnabled()) zernioOn();
      throw new HttpError(404, 'Conexión de anuncios no encontrada');
    }
    if (own.platform !== 'meta_mcp') zernioOn();
    await disconnectAdConnection(accountId, id, req.user?.id ?? null);
    return { ok: true };
  });

  /* ---------------- Anuncios pagados (a WhatsApp, Messenger, Instagram o una página web) ---------------- */

  api.get('/api/ads/whatsapp', admins, async (req: any) => whatsappAdsOverview(await accountOf(req)));

  /** Subir una foto (JPG, PNG, WEBP) o video MP4 directo para anuncios a WhatsApp (no requiere motor creativo). */
  api.post('/api/ads/whatsapp/assets', admins, async (req: any) => {
    assertVerified(req.user);
    const accountId = await targetAccount(req.user, parse(accountQuery, { account_id: req.query?.account_id }).account_id);
    if (!req.isMultipart?.()) throw new HttpError(400, 'Sube una foto o un video');
    if (await limited(`ads-wa-asset:${accountId}`, 60, 60 * 60_000)) throw new HttpError(429, 'Subiste muchos archivos en la última hora; espera un poco.');
    return withUploadSlot(accountId, Number(req.headers['content-length']), async () => {
      let file: { buffer: Buffer; name: string } | null = null;
      let productId: string | null = null;
      for await (const part of req.parts({ limits: { fileSize: AD_VIDEO_MAX_BYTES } })) {
        if (part.type === 'file') {
          const buffer: Buffer = await part.toBuffer();
          if (part.file.truncated) throw new HttpError(400, `El archivo supera ${Math.round(AD_VIDEO_MAX_BYTES / 1024 / 1024)} MB`);
          file = { buffer, name: String(part.filename ?? 'pieza') };
        } else if (part.fieldname === 'product_id' && typeof part.value === 'string' && part.value.trim()) {
          productId = parse(z.string().uuid(), part.value.trim());
        }
      }
      if (!file) throw new HttpError(400, 'Sube una foto o un video');
      return uploadAdAsset(accountId, { buffer: file.buffer, filename: file.name, productId });
    });
  });

  api.delete('/api/ads/whatsapp/assets/:id', admins, async (req: any) => {
    await deleteAdAsset(await accountOf(req), idParam(req));
    return { ok: true };
  });

  api.post('/api/ads/whatsapp', admins, async (req: any) => {
    assertVerified(req.user);
    const accountId = await accountOf(req);
    if (await limited(`ads-wa-draft:${accountId}`, 60, 60 * 60_000)) throw new HttpError(429, 'Creaste muchos anuncios en la última hora; espera un poco.');
    return createDraft(accountId, req.user.id, parse(adDraftSchema, req.body ?? {}));
  });

  api.put('/api/ads/whatsapp/:id', admins, async (req: any) => {
    const accountId = await accountOf(req);
    return updateDraft(accountId, idParam(req), parse(adDraftSchema, req.body ?? {}));
  });

  api.delete('/api/ads/whatsapp/:id', admins, async (req: any) => {
    await deleteDraft(await accountOf(req), idParam(req));
    return { ok: true };
  });

  /** «Revisar»: Meta lo revisa sin crearlo ni gastar. */
  api.post('/api/ads/whatsapp/:id/check', admins, async (req: any) => {
    const accountId = await accountOf(req);
    zernioOn();
    const id = idParam(req);
    if (await limited(`ads-wa-check:${id}`, 10, 60_000)) throw new HttpError(429, 'Espera un minuto antes de volver a revisar.');
    return checkDraft(accountId, id);
  });

  /**
   * «Lanzar»: crea el anuncio en Meta y empieza a gastar. Administrador con su código reciente (o la tarjeta del
   * Copiloto con el código), el presupuesto escrito de nuevo y el lanzamiento encendido en la instalación.
   */
  api.post('/api/ads/whatsapp/:id/launch', { ...admins, ...stepUp }, async (req: any) => {
    assertVerified(req.user);
    const accountId = await accountOf(req);
    zernioOn();
    const id = idParam(req);
    const { confirm_budget, version } = parse(z.object({ confirm_budget: z.coerce.number().positive(), version: z.number().int().optional(), account_id: z.string().uuid().optional() }), req.body ?? {});
    if (await limited(`ads-wa-launch:${accountId}`, 30, 60 * 60_000)) throw new HttpError(429, 'Publicaste muchos anuncios en la última hora; espera un poco.');
    return launchDraft(accountId, id, req.user.id, confirm_budget, version);
  });

  /** Un anuncio «sin confirmar»: la persona ya vio en Meta si salió. No publica nada. */
  api.post('/api/ads/whatsapp/:id/resolve', admins, async (req: any) => {
    const accountId = await accountOf(req);
    const { published } = parse(z.object({ published: z.boolean(), account_id: z.string().uuid().optional() }), req.body ?? {});
    return resolveUnconfirmed(accountId, idParam(req), req.user.id, published);
  });

  api.post('/api/ads/whatsapp/:id/pause', admins, async (req: any) => {
    const accountId = await accountOf(req);
    const id = idParam(req);
    const draftConn = await queryOne<{ platform: string }>(
      `SELECT c.platform FROM ad_whatsapp_drafts d JOIN ad_connections c ON c.id = d.connection_id WHERE d.id = $1 AND d.account_id = $2`,
      [id, accountId],
    );
    if (draftConn ? draftConn.platform !== 'meta_mcp' : !metaMcpEnabled()) zernioOn();
    return setDraftRunning(accountId, id, false);
  });

  /* ---------------- Revisor de campañas ---------------- */

  /** Metas, cada anuncio publicado con su decisión actual y lo que ha decidido el revisor (las últimas 50). */
  api.get('/api/ads/judge', admins, async (req: any) => judgeOverview(await accountOf(req)));

  /** Metas del revisor. La pausa automática solo pausa (deja de gastar); nunca reanuda ni sube presupuestos. */
  api.put('/api/ads/judge/settings', admins, async (req: any) => {
    const accountId = await accountOf(req);
    const b = parse(judgeSettingsSchema, req.body ?? {});
    return saveJudgeSettings(accountId, req.user.id, b);
  });

  /** «Revisar ahora»: la misma revisión de cada hora, como máximo unas veces por minuto. */
  api.post('/api/ads/judge/run', admins, async (req: any) => {
    const accountId = await accountOf(req);
    if (await limited(`ads-judge-run:${accountId}`, 3, 60_000)) throw new HttpError(429, 'Espera un minuto antes de volver a revisar.');
    const r = await runJudge(accountId);
    return { ...r, overview: await judgeOverview(accountId) };
  });

  /* ---------------- Ventas a Meta ---------------- */

  /** El interruptor, cuántas ventas se mandaron y las últimas (sin datos de clientes). */
  api.get('/api/ads/meta-sales', admins, async (req: any) => metaSalesOverview(await accountOf(req)));

  /** Encender o apagar «Mandar ventas a Meta» y el código de prueba. Apagado por defecto. */
  api.put('/api/ads/meta-sales', admins, async (req: any) => {
    const accountId = await accountOf(req);
    const b = parse(metaSalesSchema, req.body ?? {});
    if (b.enabled) zernioOn();
    if (await limited(`ads-meta-sales:${accountId}`, 20, 60 * 60_000)) throw new HttpError(429, 'Hiciste muchos cambios en la última hora; espera un poco.');
    try {
      await saveMetaSalesSettings(accountId, req.user.id, b);
    } catch (e) {
      if (e instanceof MetaSalesError) throw new HttpError(400, e.message);
      throw e;
    }
    return metaSalesOverview(accountId);
  });

  /** «Preparar Meta»: liga a cada WhatsApp oficial el conjunto de datos de Meta que recibe las ventas (una sola vez). */
  api.post('/api/ads/meta-sales/prepare', admins, async (req: any) => {
    const accountId = await accountOf(req);
    zernioOn();
    if (await limited(`ads-meta-prepare:${accountId}`, 5, 60 * 60_000)) throw new HttpError(429, 'Espera un poco antes de volver a preparar Meta.');
    try {
      const results = await viaZernio(() => prepareMeta(accountId));
      return { results, overview: await metaSalesOverview(accountId) };
    } catch (e) {
      if (e instanceof MetaSalesError) throw new HttpError(400, e.message);
      throw e;
    }
  });

  /** «Mandar ahora»: la misma vuelta de cada 10 minutos (solo si está encendido). */
  api.post('/api/ads/meta-sales/run', admins, async (req: any) => {
    const accountId = await accountOf(req);
    zernioOn();
    if (await limited(`ads-meta-run:${accountId}`, 3, 60_000)) throw new HttpError(429, 'Espera un minuto antes de volver a mandar.');
    const r = await runMetaSales(accountId);
    return { ...r, overview: await metaSalesOverview(accountId) };
  });

  /** Reanudar vuelve a gastar: lo mismo que lanzar (código reciente). */
  api.post('/api/ads/whatsapp/:id/resume', { ...admins, ...stepUp }, async (req: any) => {
    const accountId = await accountOf(req);
    const id = idParam(req);
    const draftConn = await queryOne<{ platform: string }>(
      `SELECT c.platform FROM ad_whatsapp_drafts d JOIN ad_connections c ON c.id = d.connection_id WHERE d.id = $1 AND d.account_id = $2`,
      [id, accountId],
    );
    if (draftConn ? draftConn.platform !== 'meta_mcp' : !metaMcpEnabled()) zernioOn();
    return setDraftRunning(accountId, id, true);
  });

  /* ---------------- Meta Ads MCP oficial (https://mcp.facebook.com/ads) ---------------- */

  api.get('/api/ads/meta-mcp', admins, async (req: any) => metaMcpOverview(await accountOf(req)));

  api.post('/api/ads/meta-mcp/token', admins, async (req: any) => {
    assertVerified(req.user);
    const accountId = await accountOf(req);
    if (await limited(`meta-mcp-connect:${accountId}`, 15, 60 * 60_000)) throw new HttpError(429, 'Demasiados intentos de conexión; espera un poco.');
    const b = parse(metaMcpTokenSchema, req.body ?? {});
    // Igual que en Ajustes: encender la activación de gasto pide el código de verificación.
    if (b.allow_activate === true) assertRecentMfa(req);
    return connectMetaMcpToken(accountId, req.user.id, b);
  });

  api.post('/api/ads/meta-mcp/oauth/start', admins, async (req: any, reply) => {
    assertVerified(req.user);
    const accountId = await accountOf(req);
    if (await limited(`meta-mcp-oauth:${accountId}`, 15, 60 * 60_000)) throw new HttpError(429, 'Demasiados intentos de autorización; espera un poco.');
    const b = parse(z.object({
      account_id: z.string().uuid().optional(),
      read_only: z.boolean().optional(),
      server_url: z.string().trim().max(300).optional(),
    }), req.body ?? {});
    const { url, nonce } = await startMetaMcpOAuth(accountId, req.user.id, { read_only: b.read_only, server_url: b.server_url });
    reply.setCookie(META_MCP_NONCE_COOKIE, nonce, { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, path: '/meta', maxAge: 30 * 60 });
    return { url };
  });

  api.put('/api/ads/meta-mcp/settings', admins, async (req: any) => {
    const accountId = await accountOf(req);
    const b = parse(metaMcpSettingsSchema, req.body ?? {});
    if (b.allow_activate === true) assertRecentMfa(req);
    return updateMetaMcpSettings(accountId, b);
  });

  api.post('/api/ads/meta-mcp/sync', admins, async (req: any) => {
    const accountId = await accountOf(req);
    if (await limited(`meta-mcp-sync:${accountId}`, 6, 60_000)) throw new HttpError(429, 'Espera un minuto antes de volver a actualizar herramientas.');
    return syncMetaMcp(accountId);
  });

  api.post('/api/ads/meta-mcp/disconnect', admins, async (req: any) => {
    const accountId = await accountOf(req);
    await disconnectMetaMcp(accountId);
    return { ok: true };
  });

  /** Catálogo de herramientas descubiertas en el servidor Meta Ads MCP de la cuenta (solo lectura). */
  api.get('/api/ads/meta-mcp/tools', admins, async (req: any) => {
    const accountId = await accountOf(req);
    const q = parse(z.object({
      category: z.string().trim().max(40).optional(),
      search: z.string().trim().max(120).optional(),
      tool: z.string().trim().max(120).optional(),
    }), req.query ?? {});
    return listMetaMcpTools(accountId, q);
  });

  /** Ejecuta una herramienta de solo lectura de Meta Ads MCP (GET puro: compatible con llaves MCP solo consulta). */
  api.get('/api/ads/meta-mcp/read', admins, async (req: any) => {
    const accountId = await accountOf(req);
    if (await limited(`meta-mcp-read:${accountId}`, 60, 60_000)) throw new HttpError(429, 'Demasiadas consultas a Meta Ads MCP en este minuto; espera un poco.');
    const q = parse(z.object({
      tool: z.string().trim().min(2).max(120),
      args: z.string().max(16_000).optional(),
    }), req.query ?? {});
    let args: Record<string, unknown> = {};
    if (q.args && q.args.trim()) {
      try {
        const parsed = JSON.parse(q.args);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object');
        args = parsed as Record<string, unknown>;
      } catch {
        throw new HttpError(400, 'Los argumentos de la consulta deben ser un objeto JSON válido.');
      }
    }
    return callMetaMcpTool(accountId, req.user.id, { tool: q.tool, args, readOnlyOnly: true });
  });

  /** Ejecuta una herramienta de escritura/creación/edición/activación/borrado en Meta Ads MCP. */
  api.post('/api/ads/meta-mcp/call', admins, async (req: any) => {
    assertVerified(req.user);
    const accountId = await accountOf(req);
    if (await limited(`meta-mcp-call:${accountId}`, 40, 60_000)) throw new HttpError(429, 'Demasiadas llamadas de cambio a Meta Ads MCP en este minuto; espera un poco.');
    const b = parse(z.object({
      account_id: z.string().uuid().optional(),
      tool: z.string().trim().min(2).max(120),
      args: z.record(z.string(), z.unknown()).default({}),
    }), req.body ?? {});
    const info = await inspectMetaMcpTool(accountId, b.tool, b.args);
    if (info.risk === 'spend' || info.risk === 'delete') assertRecentMfa(req);
    return callMetaMcpTool(accountId, req.user.id, { tool: b.tool, args: b.args });
  });

  /** Sube una foto o video de Riverrun (creative_assets) a la cuenta publicitaria de Meta para usarla en anuncios. */
  api.post('/api/ads/meta-mcp/upload-asset', admins, async (req: any) => {
    assertVerified(req.user);
    const accountId = await accountOf(req);
    if (await limited(`meta-mcp-upload:${accountId}`, 30, 60 * 60_000)) throw new HttpError(429, 'Subiste muchas piezas a Meta en la última hora; espera un poco.');
    const b = parse(z.object({
      account_id: z.string().uuid().optional(),
      asset_id: z.string().uuid(),
      ad_account_id: z.string().trim().max(40).optional(),
      title: z.string().trim().max(120).optional(),
    }), req.body ?? {});
    return uploadAssetToMetaMcp(accountId, req.user.id, { asset_id: b.asset_id, ad_account_id: b.ad_account_id, title: b.title });
  });
}

const metaMcpTokenSchema = z.object({
  account_id: z.string().uuid().optional(),
  access_token: z.string().trim().min(16, 'Pega un Access Token válido de Meta').max(4096),
  server_url: z.string().trim().max(300).optional(),
  default_ad_account_id: z.string().trim().max(40).optional(),
  allow_writes: z.boolean().optional(),
  allow_activate: z.boolean().optional(),
}).transform(({ account_id: _a, ...rest }) => rest);

const metaMcpSettingsSchema = z.object({
  account_id: z.string().uuid().optional(),
  allow_writes: z.boolean().optional(),
  allow_activate: z.boolean().optional(),
  default_ad_account_id: z.string().trim().max(40).optional(),
  server_url: z.string().trim().max(300).optional(),
}).transform(({ account_id: _a, ...rest }) => rest);

const metaSalesSchema = z.object({
  account_id: z.string().uuid().optional(),
  enabled: z.boolean().optional(),
  test_code: z.string().trim().max(40, 'El código de prueba tiene como máximo 40 caracteres').regex(/^[A-Za-z0-9_-]*$/, 'El código de prueba solo lleva letras, números, guion y guion bajo').optional(),
}).transform(({ account_id: _a, ...rest }) => rest);

/** Metas del revisor: una meta vacía (null) es «sin meta»; lo que no se manda se queda como estaba. */
const target = z.union([z.null(), z.coerce.number().positive('La meta debe ser mayor a cero').max(1_000_000_000)]).optional();
const judgeSettingsSchema = z.object({
  account_id: z.string().uuid().optional(),
  enabled: z.boolean().optional(),
  auto_pause: z.boolean().optional(),
  target_cost_per_chat: target,
  target_cost_per_sale: target,
  min_days: z.coerce.number().int().min(1, 'Al menos 1 día').max(30, 'Como máximo 30 días').optional(),
  min_impressions: z.coerce.number().int().min(0).max(1_000_000, 'Como máximo 1,000,000 impresiones').optional(),
}).transform(({ account_id: _a, ...rest }) => rest);

/** Lo que se escribe en un anuncio pagado (los límites de Meta para un anuncio sencillo). */
const adDraftSchema = z.object({
  account_id: z.string().uuid().optional(),
  connection_id: z.string().uuid(),
  ad_account_id: z.string().trim().min(1).max(120),
  asset_id: z.string().uuid().nullable().optional().transform((v) => v ?? null),
  name: z.string().trim().min(1, 'Ponle nombre al anuncio').max(120),
  headline: z.string().trim().min(1, 'Escribe el título del anuncio').max(60),
  body: z.string().trim().min(1, 'Escribe el texto del anuncio').max(1000),
  daily_budget: z.coerce.number().positive('El presupuesto diario debe ser mayor a cero').max(1_000_000),
  countries: z.array(z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'Países con su código de dos letras (MX, US…)')).min(1).max(25).default(['MX']),
  age_min: z.coerce.number().int().min(13).max(65).default(18),
  age_max: z.coerce.number().int().min(13).max(65).default(65),
  welcome_text: z.string().trim().max(300).default(''),
  prefill_text: z.string().trim().max(160).default(''),
  destination: z.enum(AD_DESTINATIONS).default('whatsapp'),
  link_url: z.string().trim().max(500, 'La dirección de la página es demasiado larga').default(''),
  cta: z.union([z.literal(''), z.enum(WEB_CTAS)]).default(''),
  special_category: z.enum(SPECIAL_CATEGORIES).default(''),
  ends_on: z.union([z.literal('').transform(() => null), z.null(), z.iso.date('Elige una fecha válida para terminar el anuncio')]).optional().transform((v) => v ?? null),
}).transform(({ account_id: _a, ...rest }) => rest as AdDraftInput);

export async function adsPublicRoutes(app: FastifyInstance) {
  /** Zernio vuelve aquí al terminar de autorizar los anuncios de una red (solo desde el panel; un solo uso). */
  app.get('/zernio/ads-return/:state', async (req: any, reply) => {
    if (await limited(ipLimitKey('zernio-ads-return', req.ip), 60, 60_000)) return reply.code(429).send('Demasiadas visitas; intenta de nuevo en un minuto.');
    const { code } = await finishAdsConnect(String(req.params.state), req.query ?? {});
    if (code === 'invalid') {
      await logEvent({ level: 'warn', source: 'channel', message: 'Anuncios: retorno de conexión con estado inválido o ya usado; se rechaza', details: { ip: req.ip } });
      return reply.code(403).send('forbidden');
    }
    return reply.redirect(`${config.publicBaseUrl}/#/anuncios?anuncios=${code}`);
  });

  /** Retorno OAuth 2.0 de Facebook para Meta Ads MCP oficial. */
  app.get('/meta/ads-mcp/callback', async (req: any, reply) => {
    if (await limited(ipLimitKey('meta-mcp-callback', req.ip), 60, 60_000)) return reply.code(429).send('Demasiadas visitas; intenta de nuevo en un minuto.');
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const nonce = String(req.cookies?.[META_MCP_NONCE_COOKIE] ?? '');
    reply.clearCookie(META_MCP_NONCE_COOKIE, { path: '/meta' });
    if (q.error || !q.code || !q.state) return reply.redirect(`${config.publicBaseUrl}/#/anuncios?meta_mcp=cancelado`);
    const r = await finishMetaMcpOAuth(String(q.state), String(q.code), nonce);
    return reply.redirect(`${config.publicBaseUrl}/#/anuncios?meta_mcp=${r.code}`);
  });
}
