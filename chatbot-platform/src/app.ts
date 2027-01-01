import { settleAgentTests } from './agent-quality.js';
import { httpLoggerOptions } from './http-log.js';
import sjson from 'secure-json-parse';
import { migrateLegacyZernioKeys } from './channels/zernio-connect.js';
import { sealStoredChannelSecrets } from './channel-secrets.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import type { AiProvider } from './ai/provider.js';
import { config } from './config.js';
import { requireAuth } from './auth.js';
import { accountPublicRoutes, accountRoutes } from './routes/account.js';
import { adminRoutes, sessionRoutes } from './routes/admin.js';
import { mfaPublicRoutes, mfaRoutes } from './routes/mfa.js';
import { originGuard } from './identity/origin-guard.js';
import { ownerHook } from './identity/ownership.js';
import { masterEntryHook } from './identity/master-entry.js';
import { stepUpHook } from './identity/step-up.js';
import { agendaRoutes, calendarRoutes } from './routes/agenda.js';
import { automationRoutes } from './routes/automation.js';
import { flowBoardRoutes } from './routes/flow-boards.js';
import { channelRoutes } from './routes/channels.js';
import { chatbotRoutes } from './routes/chatbots.js';
import { conversationRoutes } from './routes/conversations.js';
import { billingRoutes, billingWebhooks } from './routes/billing.js';
import { businessRoutes } from './routes/business.js';
import { poolAdminRoutes, poolPublicRoutes } from './routes/pools.js';
import { googleLoginRoutes } from './routes/google-login.js';
import { brandAdminRoutes, brandPublicRoutes } from './routes/brands.js';
import { integrationRoutes, googleCallbackRoute, myCalendarRoutes, outlookCallbackRoute } from './routes/integrations.js';
import { openApiRoutes } from './routes/openapi.js';
import { apiV1Routes } from './routes/api-v1.js';
import { exportRoutes } from './routes/export.js';
import { knowledgeImportRoutes } from './routes/import.js';
import { promptEditRoutes } from './routes/prompt-edit.js';
import { onboardingRoutes } from './routes/onboarding.js';
import { analyticsRoutes } from './routes/analytics.js';
import { attachmentRoutes } from './routes/attachments.js';
import { brandIdentityRoutes } from './routes/brand-identity.js';
import { creativeRoutes } from './routes/creative.js';
import { taskRoutes } from './routes/tasks.js';
import { pipelineRoutes } from './routes/pipelines.js';
import { quoteRoutes } from './routes/quotes.js';
import { receivableRoutes } from './routes/receivables.js';
import { contactFieldRoutes } from './routes/contact-fields.js';
import { publicRoutes } from './routes/public.js';
import { signupRoutes } from './routes/signup.js';
import { invitationPublicRoutes, invitationRoutes } from './routes/invitations.js';
import { nudgesRoutes } from './routes/nudges.js';
import { emailUnsubscribeRoutes } from './routes/email-unsubscribe.js';
import { pricingRoutes } from './routes/pricing.js';
import { accountSelfServiceRoutes, selfServicePages } from './routes/self-service.js';
import { socialPublicRoutes, socialRoutes } from './routes/social.js';
import { adsPublicRoutes, adsRoutes } from './routes/ads.js';
import { metaPublishPublicRoutes, metaPublishRoutes } from './routes/meta-publish.js';
import { activityRoutes } from './routes/activity.js';
import { panoramaRoutes } from './routes/panorama.js';
import { bookingPublicRoutes, bookingRoutes } from './routes/booking.js';
import { socialInboxRoutes } from './routes/social-inbox.js';
import { socialCampaignRoutes } from './routes/social-campaigns.js';
import { socialPostRoutes } from './routes/social-posts.js';
import { installErrorHandler } from './routes/util.js';
import { cachedChecks, checkDb, runReadiness } from './monitor.js';
import { registerSecurityHeaders } from './security-headers.js';
import { functionalReport, readinessReport } from './observability/health.js';
import { collectMetricsExtra, renderMetrics } from './observability/metrics.js';
import { registerHttpTiming } from './observability/http-timing.js';
import { ChatService, type TransportFactory } from './service.js';
import { copilotRoutes } from './copilot/routes.js';
import { mcpRoutes } from './mcp/server.js';
import { teamRoutes } from './routes/team.js';
import type { TeamDeps } from './team/runner.js';
import { mcpKeyRoutes } from './mcp/routes.js';
import { mcpOAuthPanelRoutes, mcpOAuthRoutes } from './mcp/oauth.js';
import { settleTurns } from './copilot/runner.js';
import { settleTeam } from './team/scheduler.js';
import { COPILOT_TOOLS } from './copilot/tools/index.js';
import { loadPlatformSecrets, startPlatformSecretsRefresh, stopPlatformSecretsRefresh } from './platform-secrets.js';
import { staticOptions } from './static-cache.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Protege /health/functional y /metrics. Sin HEALTH_TOKEN el endpoint no existe (404), no "está abierto": así una
 * instalación nueva no expone su estado interno por omisión. La comparación va por SHA-256 para que no dependa de la longitud.
 */
function healthGate(req: FastifyRequest, reply: FastifyReply): boolean {
  const expected = config.monitor.healthToken;
  if (!expected) {
    reply.code(404).send({ error: 'No encontrado' });
    return false;
  }
  const auth = req.headers.authorization;
  const given = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : String(req.headers['x-health-token'] ?? '');
  const ok = timingSafeEqual(createHash('sha256').update(given).digest(), createHash('sha256').update(expected).digest());
  if (!ok) {
    reply.code(401).header('www-authenticate', 'Bearer').send({ error: 'Token requerido' });
    return false;
  }
  return true;
}

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export async function buildApp(opts: { ai: AiProvider; transportFactory?: TransportFactory; logger?: boolean }) {
  const app = Fastify({ logger: opts.logger ? httpLoggerOptions : false, bodyLimit: 10 * 1024 * 1024,
    // IN-3: una petición tiene 5 minutos para llegar completa (antes, sin límite: conexiones lentas que nunca terminan).
    // Alcanza para subir 8 MB a ~30 KB/s (una conexión móvil mala); solo cuenta la llegada, no la respuesta.
    requestTimeout: 300_000,
    trustProxy: (_addr: string, hop: number) => hop < config.trustProxyHops });
  const service = new ChatService(opts.ai, opts.transportFactory);
  // Llaves guardadas desde el panel (Zernio): disponibles desde el arranque y al día en todos los procesos.
  await loadPlatformSecrets();
  startPlatformSecretsRefresh();
  // Canales de antes con su propia llave de Zernio en texto: quedan cifrados.
  await migrateLegacyZernioKeys().catch(() => undefined);
  // INF-7: las credenciales de canales de antes, en claro, se cifran.
  await sealStoredChannelSecrets().catch(() => undefined);
  app.addHook('onClose', async () => {
    stopPlatformSecretsRefresh();
    // Los pedidos al Copiloto en curso terminan su paso (con tope); los que no, quedan como interrumpidos.
    await settleTurns();
    // Los turnos del equipo en curso terminan (con tope); el planificador deja de arrancar otros.
    await settleTeam();
    // Primero se deja de tomar conversaciones nuevas; lo que ya corre termina (docker-compose da 5 min para ello).
    service.queue.drain();
    service.stopSweeper();
    await settleAgentTests();
    await service.inbox.stop();
    await service.zernioEvents.stop();
    await service.scheduler.stop();
    service.stopSweeper();
    await service.queue.stop();
    await service.engine.settleBackground();
    await service.automator.settleAll();
  });

  // JSON conservando el cuerpo original: Meta firma los webhooks sobre los bytes exactos.
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body: Buffer, done) => {
    req.rawBody = body;
    if (!body.length) return done(null, {});
    try {
      // Con la protección de Fastify: un cuerpo con __proto__ o constructor.prototype se rechaza (no contamina objetos).
      done(null, sjson.parse(body.toString('utf8'), undefined, { protoAction: 'error', constructorAction: 'error' }));
    } catch {
      const err: any = new Error('JSON inválido');
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  installErrorHandler(app);
  registerSecurityHeaders(app);
  registerHttpTiming(app, config.monitor.slowRequestMs);
  await app.register(cookie);
  // Con la cookie del panel, lo que cambia algo tiene que venir del mismo sitio (después de leer las cookies).
  app.addHook('onRequest', originGuard);
  await app.register(multipart);
  await app.register(fastifyStatic, staticOptions(path.resolve(here, '..', 'public')));

  // Liveness: el proceso responde. No consulta nada, así un fallo externo no reinicia el contenedor en bucle.
  app.get('/health', async () => ({ ok: true }));
  // Salud del contenedor (HEALTHCHECK de Docker): responde y llega a la base. No mira las tareas atrasadas, para que una
  // caída larga (con trabajos pendientes) no deje el contenedor «no sano» ni a Caddy sin arrancar mientras se pone al día.
  app.get('/health/db', async (_req, reply) => {
    const db = await checkDb();
    return reply.code(db.status === 'fail' ? 503 : 200).send({ ok: db.status !== 'fail' });
  });
  // Readiness: puede atender peticiones. Público y sin detalles; 503 solo si la base de datos o las tareas fallan.
  app.get('/health/ready', async (_req, reply) => {
    const { code, body } = readinessReport(await runReadiness());
    return reply.code(code).send(body);
  });
  // Funcional y métricas: requieren HEALTH_TOKEN. Sin token configurado, no existen (404).
  app.get('/health/functional', async (req, reply) => {
    if (!healthGate(req, reply)) return reply;
    return functionalReport(await cachedChecks());
  });
  app.get('/metrics', async (req, reply) => {
    if (!healthGate(req, reply)) return reply;
    const text = renderMetrics(await cachedChecks(), await collectMetricsExtra());
    return reply.type('text/plain; version=0.0.4; charset=utf-8').send(text);
  });
  await sessionRoutes(app);
  await mfaPublicRoutes(app);
  await signupRoutes(app);
  await invitationPublicRoutes(app);
  await accountPublicRoutes(app);
  await pricingRoutes(app);
  await nudgesRoutes(app);
  await emailUnsubscribeRoutes(app);
  await selfServicePages(app);
  await publicRoutes(app, service);
  await socialPublicRoutes(app);
  await adsPublicRoutes(app);
  await metaPublishPublicRoutes(app);
  await bookingPublicRoutes(app, service);
  await calendarRoutes(app);
  await billingWebhooks(app);
  await poolPublicRoutes(app);
  await googleCallbackRoute(app);
  await outlookCallbackRoute(app);
  await brandPublicRoutes(app);
  await googleLoginRoutes(app);
  await openApiRoutes(app);
  await apiV1Routes(app, service);
  // Conexión MCP para asistentes externos (Grok Bot…): su propia llave; llama a las rutas de abajo con la sesión de la llave.
  await mcpOAuthRoutes(app);
  await mcpRoutes(app, { inject: (o) => app.inject(o).then((r) => ({ statusCode: r.statusCode, body: r.body })) });
  // Equipo de agentes (lo arranca server.ts con `startTeam`; las pruebas llaman a `tickTeam` con esto mismo).
  const team: TeamDeps = { ai: opts.ai, tools: COPILOT_TOOLS, inject: (o) => app.inject(o).then((r) => ({ statusCode: r.statusCode, body: r.body })) };

  // Todo lo demás requiere sesión; cada ruta verifica además la cuenta y el rol.
  await app.register(async (api) => {
    api.addHook('preHandler', requireAuth);
    // La cuenta maestra que pide un perfil con account_id queda en la bitácora de ese negocio (no solo desde el selector).
    api.addHook('preHandler', masterEntryHook);
    // Lo del dueño de la cuenta, antes de pedir el código: quien no es dueño recibe su 403, no la ventana del código.
    api.addHook('preHandler', ownerHook);
    // Las acciones delicadas piden el código otra vez si el último tiene más de 15 minutos.
    api.addHook('preHandler', stepUpHook);
    await mfaRoutes(api);
    await adminRoutes(api, service);
    await accountRoutes(api);
    await chatbotRoutes(api, service);
    await channelRoutes(api);
    await socialRoutes(api);
    await adsRoutes(api);
    await metaPublishRoutes(api);
    await activityRoutes(api);
    await panoramaRoutes(api);
    await bookingRoutes(api);
    await socialInboxRoutes(api, service);
    await socialPostRoutes(api);
    await socialCampaignRoutes(api, opts.ai);
    await conversationRoutes(api, service);
    await automationRoutes(api, service);
    await flowBoardRoutes(api, opts.ai);
    await pipelineRoutes(api, service);
    await quoteRoutes(api, service);
    await receivableRoutes(api, service);
    await contactFieldRoutes(api);
    await agendaRoutes(api, service);
    await onboardingRoutes(api);
    await analyticsRoutes(api);
    await attachmentRoutes(api);
    await brandIdentityRoutes(api);
    await creativeRoutes(api);
    await taskRoutes(api);
    await knowledgeImportRoutes(api, opts.ai);
    await promptEditRoutes(api, opts.ai);
    await billingRoutes(api);
    await businessRoutes(api);
    await invitationRoutes(api);
    await exportRoutes(api);
    await accountSelfServiceRoutes(api);
    await poolAdminRoutes(api);
    await integrationRoutes(api);
    await mcpKeyRoutes(api);
    await mcpOAuthPanelRoutes(api);
    await myCalendarRoutes(api);
    await brandAdminRoutes(api);
    // Copiloto: sus herramientas llaman a estas mismas rutas dentro del proceso, con la sesión de quien lo usa.
    await copilotRoutes(api, { ai: opts.ai, tools: COPILOT_TOOLS, inject: (o) => app.inject(o).then((r) => ({ statusCode: r.statusCode, body: r.body })) });
    // Equipo de agentes: cada agente usa sus herramientas del Copiloto por estas mismas rutas (src/team/).
    await teamRoutes(api, team);
  });

  return { app, service, team };
}
