import net from 'node:net';
import { actor, listSecurityEvents, loginFingerprint, recordSecurity, recordSecurityOnce, unblockIp } from '../security-log.js';
import { teamOverview } from '../team/overview.js';
import { partialIp } from '../identity/notices.js';
import { noteAccountEntry } from '../identity/master-entry.js';
import { cleanAlertPrefs } from '../automation/alert-groups.js';
import type { AlertPrefs } from '../types.js';
import { aiBudgetRoutes } from './ai-budget.js';
import { NETWORKS, ZERNIO_SECRET, zernioEnabled, zernioKey, zernioKeySource } from '../channels/zernio.js';
import { adsLaunchSettings, launchOwnedByEnv, PANEL_MAX_BUDGET, saveAdsLaunchSettings } from '../ads/launch-settings.js';
import { UNANSWERED_DAYS } from '../engine/unanswered.js';
import { knowledgeMonitorReport } from '../engine/knowledge-monitor.js';
import { operationalStatus } from '../engine/operations.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { assertRecentMfa, stepUp } from '../identity/step-up.js';
import { brakeOn, cardCheckState, clearBrake, trialWithoutCard } from '../billing/card-check.js';
import { assertAccount, HttpError, notFound, requireRole, scopeAccount, targetAccount } from '../access.js';
import {
  clearSessionCookie,
  hashPassword,
  login,
  ipKey,
  verifyPassword,
  currentSession,
  ACCOUNT_LIMIT,
  assertCurrentPassword,
} from '../auth.js';
import { adapterFor } from '../channels/index.js';
import { config } from '../config.js';
import { assertPasswordAllowed, NewPassword } from '../identity/passwords.js';
import { beginLogin, renewSessionAfterPasswordChange } from '../identity/mfa.js';
import { resetMfa } from '../identity/reset-mfa.js';
import { accountOwner, assertOwner } from '../identity/ownership.js';
import { browserOf, forgetTrustedDevices, trustedDeviceFor } from '../identity/devices.js';
import { countHit, limited, LIMITS, releaseHit } from '../identity/rate-limit.js';
import { mailStatus } from '../mail-domain.js';
import { deliverMail } from '../mailer.js';
import { notifyUser } from '../identity/notices.js';
import { query, queryOne } from '../db.js';
import { assertInvitable, createInvitation } from './invitations.js';
import { offboardingSummary, offboardUser } from '../identity/offboarding.js';
import { logEvent } from '../logs.js';
import type { ChatService } from '../service.js';
import * as store from '../store/index.js';
import { AiSettingsSchema, CHANNEL_TYPES, FlowSchema, KNOWLEDGE_CATEGORIES, PersonalitySchema, RulesSchema, type Role } from '../types.js';
import { BUSINESS_TYPES } from '../templates/business.js';
import { wizardDefaults } from '../templates/agent-builder.js';
import { systemStatus } from '../monitor.js';
import { listIncidents } from '../observability/incidents.js';
import { diagnosticsReport, refreshDiagnostics } from '../diagnostics.js';
import { assertWithinLimit, effectiveLimits, LimitsSchema, usageOf } from '../billing/limits.js';
import { billingEnabled, paymentDue, setOwnerPlan } from '../billing/service.js';
import { deleteAccountFully } from '../accounts/delete.js';
import { deletionDate } from '../accounts/retention.js';
import { CLIENT_RANGES, clientStats } from '../accounts/stats.js';
import { parse } from './util.js';
import { metaConnectEnabled } from '../channels/meta-connect.js';
import { metaPublishEnabled } from '../social/meta-publish-connect.js';
import { verifyZernioKey, workspaceChange, zernioSystemStatus } from '../channels/zernio-connect.js';
import { removePlatformSecret, savePlatformSecret } from '../platform-secrets.js';
import { hideProvider } from '../connection-name.js';
import { motorConfigured } from '../creative/motor-client.js';

/**
 * WhatsApp de una persona del equipo (para sus avisos): con lada de país, de 11 a 15 dígitos. Vacío lo quita. Un número
 * sin lada no le llegaría nunca y nadie se enteraría.
 */
const PHONE_HINT = 'Incluye la lada del país, por ejemplo 52 55 1234 5678';
const phoneOk = (v: string) => {
  const d = v.replace(/\D/g, '');
  return d === '' || (d.length >= 11 && d.length <= 15);
};
/** Al editar: el número que ya estaba guardado (aunque sea de antes, sin lada) no impide guardar lo demás. */
const EditedPhone = z.string().max(30);
function checkEditedPhone(next: string | undefined, current: string | null | undefined) {
  if (next === undefined || next.replace(/\D/g, '') === (current ?? '').replace(/\D/g, '')) return undefined;
  if (!phoneOk(next)) throw new HttpError(400, PHONE_HINT);
  return next;
}

const Password = NewPassword;
const accountName = async (id: string | null | undefined) => (id ? (await store.getAccount(id))?.name : undefined);

/** Rutas públicas de sesión. */
export async function sessionRoutes(app: FastifyInstance) {
  app.post('/api/login', async (req, reply) => {
    const body = (req.body ?? {}) as { user?: string; email?: string; password?: string };
    const who = String(body.email ?? body.user ?? '').slice(0, 200);
    // Cada intento se cuenta antes de revisar la contraseña (una ráfaga no se salta el tope) y se devuelve si entra.
    const ipLimit = `login-ip:${ipKey(req.ip)}`;
    const accountLimit = `login-acct:${who.trim().toLowerCase()}`;
    // Para la bitácora de seguridad: si lo escrito es una cuenta, su correo y su cuenta (así el administrador ve los
    // intentos contra su gente); si no, solo una huella (lo escrito puede ser una contraseña).
    const secFor = async () => {
      const u = await store.getUserForLogin(who);
      return u
        ? { email: u.email, accountId: u.account_id, userId: u.id, ip: req.ip, userAgent: String(req.headers['user-agent'] ?? '') }
        : { email: '', ip: req.ip, userAgent: String(req.headers['user-agent'] ?? ''), details: { who: loginFingerprint(who) } };
    };
    const blocked = async (by: string) => {
      const e = await secFor();
      return { ...e, kind: 'login.blocked' as const, details: { ...('details' in e ? e.details : {}), by } };
    };
    if ((await countHit(ipLimit, LIMITS.loginIp.windowMs)) > LIMITS.loginIp.max) {
      await releaseHit(ipLimit);
      // Frenado por el límite: una fila por IP y ventana (una ráfaga no llena la bitácora ni cuesta consultas por intento).
      await recordSecurityOnce(`blocked:${ipLimit}`, 15, await blocked('ip'));
      return reply.code(429).send({ error: 'Demasiados intentos, espera 15 minutos' });
    }
    if ((await countHit(accountLimit, LIMITS.loginAccount.windowMs)) > LIMITS.loginAccount.max) {
      // La cuenta está bajo ataque: solo su dispositivo recordado sigue entrando (o restablecer por correo).
      const target = await store.getUserForLogin(who);
      if (!target || !(await trustedDeviceFor(req, target))) {
        await Promise.all([releaseHit(ipLimit), releaseHit(accountLimit)]);
        await recordSecurityOnce(`blocked:${accountLimit}`, 15, await blocked('account'));
        return reply.code(429).send({ error: ACCOUNT_LIMIT });
      }
    }
    const user = await login(who, String(body.password ?? ''));
    if (!user) {
      // Solo si tiene forma de correo (bajos de la 2c): quien escribe su contraseña en el campo del correo no la deja en la bitácora.
      const logged = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(who) ? who.slice(0, 100) : '[no es un correo]';
      await logEvent({ level: 'warn', source: 'admin', message: 'Intento de acceso fallido', details: { ip: req.ip, email: logged } });
      await recordSecurity({ kind: 'login.failed', ...(await secFor()) });
      return reply.code(401).send({ error: 'Usuario o contraseña incorrectos' });
    }
    await Promise.all([releaseHit(ipLimit), releaseHit(accountLimit)]);
    // Contraseña buena: falta el segundo paso (el código de la app, o configurarla la primera vez), salvo desde un
    // dispositivo recordado.
    const begin = await beginLogin(reply, user, 'password');
    return 'ok' in begin ? { ok: true, user: await store.getUser(user.id) } : begin;
  });

  app.post('/api/logout', async (req, reply) => {
    // Cerrar sesión la invalida en el servidor: la cookie copiada a otro lado ya no sirve.
    const s = currentSession(req);
    if (s?.sid && /^[0-9a-f-]{36}$/i.test(s.sid)) await store.revokeUserSessions(s.uid, { only: s.sid });
    clearSessionCookie(reply);
    return { ok: true };
  });
}

/** Rutas autenticadas: perfil, cuentas, usuarios, estadísticas y registros. */
const INVITE_ONLY = 'Invita a la persona: ella elige su contraseña al aceptar';
const ROLE_NAMES: Record<Role, string> = { superadmin: 'superadministrador', admin: 'administrador', agent: 'agente' };
const OWN_ONLY = 'Cada persona cambia su contraseña y su correo en Mi perfil';

export async function adminRoutes(api: FastifyInstance, service: ChatService) {
  await aiBudgetRoutes(api);
  api.get('/api/me', async (req) => {
    // El panel guarda el idioma elegido en la cookie «lang»: se copia a la persona para que sus correos salgan en él.
    const lang = (req.cookies as Record<string, string | undefined> | undefined)?.lang;
    if ((lang === 'es' || lang === 'en') && lang !== req.user.lang) {
      await query(`UPDATE users SET lang = $2 WHERE id = $1`, [req.user.id, lang]);
      req.user = { ...req.user, lang };
    }
    const account = req.user.account_id ? await store.getAccount(req.user.account_id) : null;
    // Pago pendiente: los administradores ven la franja «Actualiza tu pago» en todo el panel.
    const due = account && req.user.role !== 'agent' ? await paymentDue(account.id) : null;
    // Copiloto: el superadmin lo usa en la cuenta que elija (el panel revisa que esa cuenta lo tenga encendido).
    const copilot = { enabled: config.copilot.enabled && (req.user.role === 'superadmin' || !!account?.copilot_enabled) };
    const owner = account ? await accountOwner(account.id) : null;
    // Esperando tarjeta: el aviso de arriba dice qué falta (correo, tarjeta, prueba ya usada).
    const cardCheck = account?.status === 'paused' && account.pause_reason === 'card' ? await cardCheckState(account.id) : null;
    return { user: req.user, account: account && { ...store.publicAccount(account, req.user), payment_due: due, ...(req.user.role === 'agent' ? {} : { deletion_date: deletionDate(account) }) }, owner: owner && { id: owner.id, name: owner.name || owner.email }, copilot, card_check: cardCheck, mfa_required: config.mfa.required };
  });

  api.put('/api/me', async (req) => {
    const b = parse(z.object({ name: z.string().trim().max(120).optional(), phone: EditedPhone.optional(), notify_whatsapp: z.boolean().optional(), available: z.boolean().optional(), alert_prefs: z.record(z.string(), z.unknown()).optional() }), req.body);
    const current = await queryOne<{ phone: string }>(`SELECT phone FROM users WHERE id = $1`, [req.user.id]);
    return store.updateUser(req.user.id, { ...b, phone: checkEditedPhone(b.phone, current?.phone), alert_prefs: b.alert_prefs ? cleanAlertPrefs(b.alert_prefs) : undefined });
  });

  /* ------------------------------ Mis sesiones ------------------------------ */
  // Cada persona ve y cierra solo las suyas.
  // Solo una parte de la IP: suficiente para reconocerla, sin mostrarla completa.
  const partialIp = (ip: string) => (ip.includes(':') ? `${ip.split(':').slice(0, 3).join(':')}:…` : ip.split('.').slice(0, 2).join('.') + (ip.includes('.') ? '.…' : ''));
  api.get('/api/me/sessions', async (req: any) => ({
    sessions: (await store.listUserSessions(req.user.id)).map((s) => ({
      id: s.id, device: browserOf(s.user_agent), ip: partialIp(s.ip), via: s.via, created_at: s.created_at, last_seen_at: s.last_seen_at, current: s.id === req.sessionId,
    })),
  }));
  api.delete('/api/me/sessions/:id', async (req: any) => {
    if (!z.string().uuid().safeParse(req.params.id).success || !(await store.revokeUserSessions(req.user.id, { only: req.params.id }))) throw notFound('Sesión no encontrada');
    await logEvent({ level: 'info', source: 'admin', message: `Sesión cerrada desde Mi perfil por ${req.user.email}`, accountId: req.user.account_id ?? undefined });
    await recordSecurity({ kind: 'session.revoked', accountId: req.user.account_id ?? null, ...actor(req), details: { current: req.params.id === req.sessionId } });
    return { ok: true, current: req.params.id === req.sessionId };
  });
  api.post('/api/me/sessions/revoke-others', stepUp, async (req: any) => {
    const closed = await store.revokeUserSessions(req.user.id, { except: req.sessionId });
    await forgetTrustedDevices(req.user.id);
    await logEvent({ level: 'info', source: 'admin', message: `${req.user.email} cerró sus otras ${closed} sesiones`, accountId: req.user.account_id ?? undefined });
    await recordSecurity({ kind: 'session.revoked_others', accountId: req.user.account_id ?? null, ...actor(req), details: { closed } });
    return { ok: true, closed };
  });

  api.put('/api/me/password', stepUp, async (req, reply) => {
    const b = parse(z.object({ current: z.string(), password: Password }), req.body);
    await assertCurrentPassword(req.user.email, b.current);
    await assertPasswordAllowed(b.password, { email: req.user.email, businessName: await accountName(req.user.account_id) });
    const hash = await hashPassword(b.password);
    await store.invalidateAuthTokens(req.user.id); // los enlaces para restablecer que hubiera ya no sirven
    await store.updateUser(req.user.id, { password_hash: hash });
    // Las demás sesiones se cierran; esta sigue abierta con la nueva huella (y con su verificación reciente).
    await store.revokeUserSessions(req.user.id);
    await forgetTrustedDevices(req.user.id);
    await renewSessionAfterPasswordChange(reply, { id: req.user.id, role: req.user.role, password_hash: hash }, req.mfaAt);
    void notifyUser(req.user, 'password_changed');
    return { ok: true };
  });

  api.get('/api/meta', async () => ({
    knowledge_categories: KNOWLEDGE_CATEGORIES,
    max_whatsapp_profiles: store.MAX_WHATSAPP_PROFILES,
    channel_types: CHANNEL_TYPES.map((t) => ({ type: t, label: adapterFor(t).label })),
    defaults: {
      personality: PersonalitySchema.parse({}),
      rules: RulesSchema.parse({}),
      flow: FlowSchema.parse({}),
      ai: AiSettingsSchema.parse({}),
    },
    default_model: config.openai.defaultModel,
    public_base_url: config.publicBaseUrl,
    public_https: config.publicBaseUrl.startsWith('https://'),
    support_contact: config.signup.supportContact,
    // Con lo que el asistente de creación propone para cada tipo (trabajo, datos que pide y trato).
    business_types: BUSINESS_TYPES.map(({ key, label }) => ({ key, label, defaults: wizardDefaults(key) })),
    require_email: config.signup.requireEmail,
    billing_enabled: await billingEnabled(),
    zernio_enabled: zernioEnabled(),
    meta_mcp_enabled: config.metaAdsMcp.enabled,
    // Contenido y Publicidad (motor creativo): el menú los muestra solo si el servicio está configurado.
    creative_enabled: motorConfigured(),
    receivables_enabled: config.receivables.enabled,
    meta_connect_enabled: metaConnectEnabled(),
    meta_publish_enabled: metaPublishEnabled(),
    // Redes para una conexión de mensajes; y lo que permite cada red de Zernio (comentarios, posts, estadísticas…).
    social_networks: NETWORKS.filter((n) => n.dm).map(({ id, label, flow }) => ({ id, label, flow })),
    social_capabilities: NETWORKS.map(({ id, label, flow, dm, comments, reviews, posts, analytics, privateReply, interactive, window24h }) => ({ id, label, flow, dm, comments, reviews, posts, analytics, privateReply, interactive, window24h })),
    version: config.monitor.version,
  }));

  api.get('/api/system/status', { preHandler: requireRole('superadmin') }, async () => systemStatus());
  // Historial de incidencias, de la más reciente a la más antigua. Sin contenido de mensajes.
  /* Llave de Zernio de la plataforma: una sola para todas las cuentas. */
  const superadmin = { preHandler: requireRole('superadmin') };
  const envOwned = () => new HttpError(409, 'La llave está definida en el archivo .env del servidor. Para administrarla desde aquí, quítala de allí y reinicia.');
  api.get('/api/system/zernio', superadmin, async () => zernioSystemStatus(false));
  api.post('/api/system/zernio/check', superadmin, async () => {
    if (!zernioEnabled()) throw new HttpError(400, 'Primero guarda la llave de conexión.');
    const v = await verifyZernioKey(zernioKey());
    if (!v.ok) throw new HttpError(400, v.error);
    return zernioSystemStatus(true);
  });
  api.put('/api/system/zernio', { ...superadmin, ...stepUp }, async (req: any) => {
    if (zernioKeySource() === 'env') throw envOwned();
    const { api_key, confirm_workspace_change } = parse(z.object({ api_key: z.string().trim().min(8, 'Pega la llave completa').max(500), confirm_workspace_change: z.boolean().optional() }), req.body);
    const v = await verifyZernioKey(api_key);
    if (!v.ok) throw new HttpError(400, v.error);
    // Una llave de OTRA cuenta de Zernio: los perfiles y redes de los negocios no existen allá (hay que reconectarlas).
    const ws = await workspaceChange(api_key, false);
    if (ws.changed && ws.affected && !confirm_workspace_change) {
      throw new HttpError(409, `Esta llave es de otra cuenta del servicio de conexión. Los ${ws.affected} negocios con redes conectadas tendrán que volver a conectarlas. Confírmalo para continuar.`, ['confirm_workspace_change']);
    }
    await workspaceChange(api_key, true);
    await savePlatformSecret(ZERNIO_SECRET, api_key, req.user.id);
    await logEvent({ level: 'info', source: 'admin', message: `Llave de conexión guardada desde el panel por ${req.user.email} (termina en ${api_key.slice(-4)})` });
    return zernioSystemStatus(true);
  });
  api.delete('/api/system/zernio', { ...superadmin, ...stepUp }, async (req: any) => {
    if (zernioKeySource() === 'env') throw envOwned();
    await removePlatformSecret(ZERNIO_SECRET);
    await logEvent({ level: 'warn', source: 'admin', message: `Llave de conexión quitada desde el panel por ${req.user.email}: las redes sociales dejan de funcionar` });
    return zernioSystemStatus(false);
  });

  /*
   * Publicar anuncios a WhatsApp (gasta dinero de verdad): el superadministrador lo enciende aquí, con su código, si el
   * .env no lo define. Encenderlo no gasta nada por sí solo: cada anuncio se revisa en Meta y se lanza a mano, con
   * código y escribiendo su presupuesto.
   */
  api.get('/api/system/ads-launch', superadmin, async () => adsLaunchSettings());
  api.put('/api/system/ads-launch', { ...superadmin, ...stepUp }, async (req: any) => {
    const b = parse(z.object({
      enabled: z.boolean(),
      max_daily_budget: z.number().int('Escribe un número entero').min(1, 'El tope debe ser de al menos 1').max(PANEL_MAX_BUDGET, `El tope no puede pasar de ${PANEL_MAX_BUDGET}`),
    }), req.body);
    if (launchOwnedByEnv()) throw new HttpError(409, 'Publicar anuncios está definido en el servidor (ADS_LAUNCH_ENABLED en el .env). Para administrarlo desde aquí, quítalo de allí y reinicia.');
    const before = await adsLaunchSettings();
    const after = await saveAdsLaunchSettings(b, req.user.id);
    if (before.enabled !== after.enabled || before.max_daily_budget !== after.max_daily_budget) {
      await logEvent({ level: after.enabled ? 'warn' : 'info', source: 'admin',
        message: `Publicar anuncios ${after.enabled ? 'encendido' : 'apagado'} desde el panel por ${req.user.email} (tope diario por anuncio: ${after.max_daily_budget})` });
    }
    return after;
  });

  /* Etapa 7: bitácora de seguridad. El superadmin, toda (con filtros); cada administrador, la de su cuenta. */
  const SecurityQuery = z.object({
    kind: z.string().max(60).optional(), email: z.string().max(200).optional(), ip: z.string().max(64).optional(),
    account_id: z.string().uuid().optional(), before: z.coerce.number().int().positive().optional(), limit: z.coerce.number().int().min(1).max(500).optional(),
  });
  // Una IP bloqueada por la regla de listas de contraseñas (o por el límite normal) vuelve a poder entrar.
  api.post('/api/system/security/unblock', superadmin, async (req: any) => {
    const { ip } = parse(z.object({ ip: z.string().trim().min(2).max(64).refine((v) => net.isIP(v) !== 0 || /^[0-9a-f:]+\/64$/i.test(v), 'IP inválida') }), req.body);
    return { ok: true, was_blocked: await unblockIp(ip.replace(/\/64$/, ''), actor(req)) };
  });
  api.get('/api/system/security-events', superadmin, async (req: any) => {
    const q = parse(SecurityQuery, req.query);
    return listSecurityEvents({ accountId: q.account_id, kind: q.kind, email: q.email, ip: q.ip, before: q.before, limit: q.limit });
  });
  api.get('/api/security-events', { preHandler: requireRole('admin') }, async (req: any) => {
    const q = parse(SecurityQuery.omit({ account_id: true, ip: true }), req.query);
    const accountId = await targetAccount(req.user, req.query.account_id);
    // Para la cuenta: sin los avisos de detección de la plataforma (son del superadmin) ni IP completas de otras personas.
    const rows = await listSecurityEvents({ accountId, kind: q.kind, email: q.email, before: q.before, limit: q.limit, excludeAlerts: true });
    return rows.map((r) => ({ ...r, ip: r.user_id === req.user.id ? r.ip : partialIp(r.ip), user_agent: r.user_id === req.user.id ? r.user_agent : '' }));
  });

  /* Correo saliente: proveedor, dominio del remitente (SPF/DKIM/DMARC, verificación en Resend) y un correo de prueba. */
  api.get('/api/system/mail', superadmin, async () => mailStatus());
  /** Equipo de agentes por cuenta: complemento, agentes encendidos, gasto de IA del mes y margen (solo lectura). */
  api.get('/api/system/team', superadmin, async () => teamOverview());
  api.post('/api/system/mail/test', superadmin, async (req: any, reply) => {
    if (await limited(`mail-test:${req.user.id}`, 5, 60 * 60_000)) return reply.code(429).send({ error: 'Ya mandaste varios correos de prueba: espera una hora' });
    if (!config.mail.smtpUrl) throw new HttpError(400, 'No hay correo configurado: define RESEND_API_KEY (o SMTP_URL) en el servidor y reinicia.');
    const result = await deliverMail({
      to: req.user.email,
      subject: 'Correo de prueba de Riverrun',
      text: `Si lees esto, el correo saliente funciona.\n\nRemitente: ${config.mail.from}\nProveedor: ${config.mail.provider === 'resend' ? 'Resend' : 'SMTP'}\n\nSi llegó a spam, revisa en Sistema → Correo saliente los registros SPF, DKIM y DMARC del dominio.`,
    });
    if (result === 'failed') throw new HttpError(502, 'El servidor de correo rechazó el envío: revisa la bitácora (Registros) para ver el motivo.');
    if (result === 'skipped') throw new HttpError(400, 'El correo no salió: el modo de pruebas (OUTBOUND_MODE=sandbox) no permite esa dirección.');
    return { ok: true, to: req.user.email };
  });

  // Quita el freno contra prueba de tarjetas (Cuentas): las verificaciones de tarjeta se abren otra vez.
  api.delete('/api/billing/card-check-brake', { ...superadmin, ...stepUp }, async (req: any) => {
    await clearBrake(req.user);
    return { ok: true };
  });

  api.get('/api/billing/card-check-brake', superadmin, async () => ({ on: await brakeOn() }));

  api.get('/api/system/incidents', { preHandler: requireRole('superadmin') }, async (req: any) => listIncidents(Number(req.query?.limit) || 50));
  // Configuración y servicios externos por niveles (configurado → accesible → credenciales → funcional → listo). Sin secretos.
  api.get('/api/system/diagnostics', { preHandler: requireRole('superadmin') }, async () => diagnosticsReport());
  api.post('/api/system/diagnostics/run', { preHandler: requireRole('superadmin') }, async () => {
    await refreshDiagnostics();
    return diagnosticsReport();
  });

  /* ------------------------------ Cuentas ------------------------------ */
  api.get('/api/accounts', async (req) => {
    const all = req.user.role === 'superadmin';
    if ((req.query as { view?: string }).view === 'selector') {
      // Dueño y fecha: con ellos la cuenta maestra distingue dos perfiles que se llaman igual.
      if (all) return query(`SELECT a.id, a.name, a.active, a.business_type, a.copilot_enabled, a.created_at, u.email AS owner_email FROM accounts a LEFT JOIN users u ON u.id = a.owner_user_id ORDER BY a.created_at DESC`);
      return query('SELECT id, name, active, business_type, copilot_enabled FROM accounts WHERE id = $1', [req.user.account_id]);
    }
    const rows = await query(
      `SELECT a.*,
         (SELECT count(*)::int FROM chatbots b WHERE b.account_id = a.id) AS chatbots,
         (SELECT count(*)::int FROM channels c WHERE c.account_id = a.id AND c.type <> 'playground') AS channels,
         (SELECT count(*)::int FROM users u WHERE u.account_id = a.id) AS users,
         (SELECT count(*)::int FROM conversations cv JOIN channels c ON c.id = cv.channel_id WHERE cv.account_id = a.id AND c.type <> 'playground') AS conversations,
         (SELECT count(*)::int FROM conversations cv JOIN channels c ON c.id = cv.channel_id
            WHERE cv.account_id = a.id AND c.type <> 'playground' AND cv.last_message_at >= date_trunc('month', now())) AS conversations_month,
         (SELECT coalesce(sum(r.cost_usd), 0)::float FROM ai_runs r WHERE r.account_id = a.id AND r.created_at >= date_trunc('month', now())) AS ai_cost_month,
         (SELECT max(cv.last_message_at) FROM conversations cv WHERE cv.account_id = a.id) AS last_activity_at,
         (SELECT u.email FROM users u WHERE u.id = a.owner_user_id) AS owner_email,
         (SELECT u.email_verified_at IS NOT NULL FROM users u WHERE u.id = a.owner_user_id) AS owner_verified,
         -- Un administrador activo pasa a ser dueño solo (ver accountOwner): a ese perfil no se le ofrece «Dar acceso al dueño».
         EXISTS (SELECT 1 FROM users u WHERE u.account_id = a.id AND u.role = 'admin' AND u.active) AS has_admin,
         (SELECT json_build_object('id', i.id, 'email', i.email) FROM account_invitations i WHERE i.account_id = a.id AND i.role = 'admin'
            AND i.accepted_at IS NULL AND i.revoked_at IS NULL ORDER BY i.created_at DESC LIMIT 1) AS owner_invite,
         (SELECT c.connection_state FROM channels c WHERE c.account_id = a.id AND c.type = 'whatsapp' ORDER BY c.created_at LIMIT 1) AS whatsapp_state
       FROM accounts a ${all ? '' : 'WHERE a.id = $1'} ORDER BY a.created_at DESC`,
      all ? [] : [req.user.account_id],
    );
    // El agente ve su cuenta sin los totales ni los datos del dueño: son de la cuenta entera.
    // Cuándo se borraría una cuenta en pausa (retención automática), para el superadmin.
    if (all) for (const r of rows as any[]) r.deletion_date = deletionDate(r);
    // Al agente, solo los campos de su lista (sin totales, dueño, límites especiales ni borrado).
    return rows.map((r) => store.publicAccount(r as Record<string, unknown>, req.user));
  });

  /** Las cifras de cada perfil en el periodo, para la pantalla «Clientes» de la cuenta maestra. Solo lee. */
  api.get('/api/accounts/stats', { preHandler: requireRole('superadmin') }, async (req: any) => {
    const { range } = parse(z.object({ range: z.enum(CLIENT_RANGES).default('30') }), req.query);
    return { range, accounts: await clientStats(range) };
  });

  /* ------------------------------ Consumo de IA ------------------------------ */

  /**
   * Gasto de IA. Sin cuenta (superadmin): total del mes por cuenta. Con cuenta: por día y por tipo.
   * `month` = AAAA-MM (por defecto, el actual).
   */
  api.get('/api/usage', { preHandler: requireRole('admin') }, async (req: any) => {
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month ?? '')) ? String(req.query.month) : new Date().toISOString().slice(0, 7);
    const from = `${month}-01T00:00:00Z`;
    const range = `created_at >= $1::timestamptz AND created_at < $1::timestamptz + interval '1 month'`;
    const accountId = scopeAccount(req.user, req.query.account_id);
    if (!accountId) {
      const accounts = await query(
        `SELECT a.id, a.name, a.status, coalesce(sum(r.cost_usd), 0)::float AS cost_usd, count(r.id)::int AS calls,
           (SELECT count(*)::int FROM ai_spend s WHERE s.account_id=a.id AND s.created_at >= $1::timestamptz AND s.created_at < $1::timestamptz + interval '1 month' AND s.charged_usd IS NULL AND (s.reserved_usd IS NULL OR s.quote->>'model_mismatch'='true') AND s.state<>'rejected') AS unknown_costs,
           coalesce(sum(r.input_tokens), 0)::bigint AS input_tokens, coalesce(sum(r.output_tokens), 0)::bigint AS output_tokens,
           coalesce(sum(r.audio_seconds), 0)::int AS audio_seconds
         FROM accounts a LEFT JOIN ai_runs r ON r.account_id = a.id AND r.created_at >= $1::timestamptz AND r.created_at < $1::timestamptz + interval '1 month'
         GROUP BY a.id ORDER BY cost_usd DESC, a.name`,
        [from],
      );
      const total = accounts.reduce((t: number, a: any) => t + a.cost_usd, 0);
      return { month, total_usd: total, accounts };
    }
    const [days, kinds, models] = await Promise.all([
      query(`SELECT to_char(created_at, 'YYYY-MM-DD') AS day, sum(cost_usd)::float AS cost_usd, count(*)::int AS calls FROM ai_runs WHERE account_id = $2 AND ${range} GROUP BY 1 ORDER BY 1`, [from, accountId]),
      query(`SELECT kind, sum(cost_usd)::float AS cost_usd, count(*)::int AS calls FROM ai_runs WHERE account_id = $2 AND ${range} GROUP BY 1 ORDER BY 2 DESC`, [from, accountId]),
      query(
        `SELECT model, sum(cost_usd)::float AS cost_usd, sum(input_tokens)::bigint AS input_tokens, sum(cached_tokens)::bigint AS cached_tokens,
           sum(output_tokens)::bigint AS output_tokens, sum(audio_seconds)::int AS audio_seconds, count(*)::int AS calls
         FROM ai_runs WHERE account_id = $2 AND ${range} GROUP BY 1 ORDER BY 2 DESC`,
        [from, accountId],
      ),
    ]);
    const conversations = (await queryOne<{ n: number }>(
      `SELECT count(DISTINCT conversation_id)::int AS n FROM ai_runs WHERE account_id = $2 AND conversation_id IS NOT NULL AND ${range}`,
      [from, accountId],
    ))!.n;
    const total = kinds.reduce((t: number, k: any) => t + k.cost_usd, 0);
    const costBreakdown=await queryOne(`SELECT count(*) FILTER(WHERE charged_usd IS NULL AND (reserved_usd IS NULL OR quote->>'model_mismatch'='true') AND state<>'rejected')::int AS unknown_costs,coalesce(sum(charged_usd) FILTER(WHERE cost_source='reported'),0) AS reported_usd,coalesce(sum(charged_usd) FILTER(WHERE cost_source IN ('estimated','legacy','confirmed')),0) AS estimated_usd FROM ai_spend WHERE account_id=$2 AND ${range}`,[from,accountId]);
    return { month, account_id: accountId, cost_breakdown:costBreakdown, total_usd: total, conversations, cost_per_conversation: conversations ? total / conversations : 0, days, kinds, models };
  });

  /** Precios por modelo para estimar el costo cuando el proveedor no lo reporta (solo superadmin). */
  api.get('/api/ai-prices', { preHandler: requireRole('superadmin') }, async () => query(`SELECT * FROM ai_prices ORDER BY model`));

  /**
   * Los modelos que un agente puede usar: los que tienen precio en la plataforma (uno sin precio falla al contestar).
   * Solo los nombres, sin precios: para el selector del agente y para el Copiloto.
   */
  api.get('/api/ai-models', { preHandler: requireRole('admin') }, async () => ({
    models: (await query<{ model: string }>(`SELECT model FROM ai_prices ORDER BY model`)).map((r) => r.model),
  }));

  api.put('/api/ai-prices/:model', { preHandler: requireRole('superadmin'), ...stepUp }, async (req: any) => {
    const n = z.number().min(0).max(10000);
    const b = parse(z.object({ input_per_mtok: n.default(0), cached_per_mtok: n.default(0), output_per_mtok: n.default(0), per_audio_minute: n.default(0),is_free:z.boolean().default(false) }), req.body);
    const model = z.string().trim().min(1).max(100).parse(req.params.model);
    return queryOne(
      `INSERT INTO ai_prices (model, input_per_mtok, cached_per_mtok, output_per_mtok, per_audio_minute,is_free) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (model) DO UPDATE SET input_per_mtok = $2, cached_per_mtok = $3, output_per_mtok = $4, per_audio_minute = $5,is_free=$6, updated_at = now() RETURNING *`,
      [model, b.input_per_mtok, b.cached_per_mtok, b.output_per_mtok, b.per_audio_minute,b.is_free],
    );
  });

  api.delete('/api/ai-prices/:model', { preHandler: requireRole('superadmin'), ...stepUp }, async (req: any) => {
    await query(`DELETE FROM ai_prices WHERE model = $1`, [req.params.model]);
    return { ok: true };
  });

  const AccountBody = z.object({
    name: z.string().trim().min(1).max(120).optional(),
    active: z.boolean().optional(),
    status: z.enum(['trial', 'active', 'paused']).optional(),
    plan: z.string().trim().max(60).optional(),
    trial_ends_at: z.string().datetime({ offset: true }).nullable().optional(),
    /** Atajo: extender la prueba N días desde hoy (o desde su vencimiento, si aún no vence). */
    extend_trial_days: z.number().int().min(1).max(365).optional(),
    /** Excepción de límites para esta cuenta (solo las claves indicadas; {} = quitar la excepción). */
    limits_override: LimitsSchema.optional(),
    brand_id: z.string().uuid().nullable().optional(),
    /** Conservar la cuenta aunque siga en pausa (no la borra la retención automática). */
    keep_data: z.boolean().optional(),
    /** Encender o apagar el Copiloto para esta cuenta. */
    copilot_enabled: z.boolean().optional(),
    /** Módulos contratados: Atención (el chatbot) y Vendedor (el vendedor automatizado). */
    support_enabled: z.boolean().optional(),
    sales_enabled: z.boolean().optional(),
    /** Excepción del tope de IA al mes de esta cuenta, en USD (null = la del plan). */
    ai_usd_override: z.number().finite().min(0).max(100000).nullable().optional(),
    /** Equipo de agentes sin el complemento (sin cobro; ver src/team/access.ts). */
    team_override: z.boolean().optional(),
  });

  api.post('/api/accounts', { preHandler: requireRole('superadmin'), ...stepUp }, async (req: any) => {
    const b = parse(
      z.object({
        name: z.string().trim().min(1).max(120),
        /** Su giro: con él, «Crear agente» ya le propone preguntas y reglas de su tipo de negocio. */
        business_type: z.string().refine((k) => BUSINESS_TYPES.some((t) => t.key === k), 'tipo de negocio desconocido').optional(),
        // Su dueño: le llega una invitación de administrador y, al aceptarla, queda como dueño.
        owner: z.object({ name: z.string().trim().max(120).default(''), email: z.string().trim().toLowerCase().email('correo inválido').max(200) }).optional(),
        admin: z.unknown().optional(),
      }),
      req.body,
    );
    if (b.admin !== undefined) throw new HttpError(400, INVITE_ONLY);
    // Antes de crear la cuenta: un correo que no se puede invitar no deja una cuenta a medias.
    if (b.owner) await assertInvitable(b.owner.email);
    const account = await store.createAccount(b.name, { businessType: b.business_type });
    await logEvent({ level: 'info', source: 'admin', message: `Cuenta creada: ${account.name}`, accountId: account.id });
    if (!b.owner) return store.publicAccount(account);
    // Si el correo no salió (servidor sin dominio o sin SMTP), va el enlace para que la cuenta maestra lo mande.
    const { inv, mail_sent, link } = await createInvitation(req.user, account.id, { ...b.owner, role: 'admin' });
    await recordSecurity({ kind: 'invite.created', accountId: account.id, ...actor(req), target: inv.email, details: { role: 'admin' } });
    return { ...store.publicAccount(account), invitation: { email: inv.email, mail_sent, link } };
  });

  api.put('/api/accounts/:id', { preHandler: requireRole('superadmin'), ...stepUp }, async (req: any) => {
    const b = parse(AccountBody, req.body);
    const before = await store.getAccount(req.params.id);
    if (!before) throw notFound('Cuenta no encontrada');
    // Un plan mal escrito dejaría a la cuenta con límites distintos a los que se vendieron: solo se aceptan planes existentes.
    if (b.plan && !(await queryOne(`SELECT 1 FROM plans WHERE key = $1`, [b.plan]))) throw new HttpError(400, `El plan "${b.plan}" no existe`);
    let trialEnds: Date | null | undefined = b.trial_ends_at === undefined ? undefined : b.trial_ends_at ? new Date(b.trial_ends_at) : null;
    let status = b.status;
    if (b.extend_trial_days) {
      const base = Math.max(Date.now(), before.trial_ends_at ? new Date(before.trial_ends_at).getTime() : 0);
      trialEnds = new Date(base + b.extend_trial_days * 86400_000);
      status = status ?? 'trial';
    }
    const acc = (await store.updateAccount(before.id, { name: b.name, active: b.active, status, plan: b.plan, trial_ends_at: trialEnds, limits_override: b.limits_override ? (Object.fromEntries(Object.entries(b.limits_override).filter(([, v]) => v)) as Record<string, number>) : undefined, brand_id: b.brand_id, keep_data: b.keep_data, copilot_enabled: b.copilot_enabled, support_enabled: b.support_enabled, sales_enabled: b.sales_enabled }))!;
    if (b.ai_usd_override !== undefined) await query(`UPDATE accounts SET ai_usd_override = $2 WHERE id = $1`, [before.id, b.ai_usd_override]);
    if (b.team_override !== undefined) await query(`UPDATE accounts SET team_override = $2 WHERE id = $1`, [before.id, b.team_override]);
    // Lo que decide el superadministrador a mano no lo deshace un pago (PAY-8): su pausa es «manual» y solo él la quita, y
    // el plan que asigna no lo pisa la suscripción.
    if (status === 'paused' && before.status !== 'paused') await query(`UPDATE accounts SET pause_reason = 'manual' WHERE id = $1`, [before.id]);
    if (status && status !== 'paused' && before.status === 'paused') await query(`UPDATE accounts SET pause_reason = '' WHERE id = $1`, [before.id]);
    if (b.plan !== undefined && b.plan !== before.plan) {
      await query(`UPDATE accounts SET plan_source = 'manual' WHERE id = $1`, [before.id]);
      // Lo último que se decidió es este plan: un pago que el dueño haya dejado abierto ya no lo sustituye.
      await setOwnerPlan(before.id, '');
    }
    const changes = [b.active === false ? 'desactivada' : '', status && status !== before.status ? `estado: ${status}` : '', trialEnds !== undefined ? `prueba hasta ${trialEnds?.toISOString().slice(0, 10) ?? '—'}` : '',
      b.ai_usd_override !== undefined ? `tope de IA: ${b.ai_usd_override === null ? 'el del plan' : `USD ${b.ai_usd_override}/mes`}` : '',
      b.keep_data !== undefined && b.keep_data !== before.keep_data ? (b.keep_data ? 'se conservan sus datos' : 'retención normal') : '',
      b.copilot_enabled !== undefined && b.copilot_enabled !== before.copilot_enabled ? (b.copilot_enabled ? 'Copiloto encendido' : 'Copiloto apagado') : '',
      b.support_enabled !== undefined && b.support_enabled !== before.support_enabled ? (b.support_enabled ? 'Atención encendida' : 'Atención apagada') : '',
      b.sales_enabled !== undefined && b.sales_enabled !== before.sales_enabled ? (b.sales_enabled ? 'Vendedor encendido' : 'Vendedor apagado') : '',
      b.team_override !== undefined && b.team_override !== (before as { team_override?: boolean }).team_override ? (b.team_override ? 'Equipo de agentes habilitado sin complemento' : 'Equipo de agentes solo con complemento') : '']
      .filter(Boolean)
      .join(', ');
    await logEvent({ level: 'info', source: 'admin', message: `Cuenta actualizada: ${acc.name}${changes ? ` (${changes})` : ''}`, accountId: acc.id });
    return store.publicAccount(b.team_override !== undefined ? (await store.getAccount(acc.id))! : acc);
  });

  // «Activar sin tarjeta»: la cuenta que esperaba tarjeta empieza su prueba sin ella (ver `trialWithoutCard`).
  api.post('/api/accounts/:id/trial-without-card', { preHandler: requireRole('superadmin'), ...stepUp }, async (req: any) => {
    const acc = await store.getAccount(req.params.id);
    if (!acc) throw notFound('Cuenta no encontrada');
    if (!(await trialWithoutCard(acc.id, req.user))) throw new HttpError(400, 'La cuenta no está esperando tarjeta');
    return store.publicAccount((await store.getAccount(acc.id))!);
  });

  /**
   * La cuenta maestra entra a un perfil desde el selector del panel: deja constancia de quién entró a qué negocio, en la
   * bitácora de la plataforma y en la del propio negocio (sus administradores la ven en Actividad de seguridad). Las
   * peticiones con `account_id` también se anotan solas (ver `identity/master-entry.ts`). Sin paso de verificación extra:
   * cambiar de perfil no modifica nada.
   */
  api.post('/api/accounts/:id/switch', superadmin, async (req: any) => {
    const id = z.string().uuid().safeParse(req.params.id);
    const acc = id.success ? await store.getAccount(id.data) : null;
    if (!acc) throw notFound('Cuenta no encontrada');
    await noteAccountEntry(req, acc);
    return { id: acc.id, name: acc.name, active: acc.active };
  });

  api.delete('/api/accounts/:id', { preHandler: requireRole('superadmin'), ...stepUp }, async (req: any) => {
    const acc = await store.getAccount(req.params.id);
    if (!acc) throw notFound('Cuenta no encontrada');
    await deleteAccountFully(acc);
    await logEvent({ level: 'warn', source: 'admin', message: `Cuenta eliminada: ${acc.name}` });
    return { ok: true };
  });

  /* ------------------------------ Usuarios ------------------------------ */
  const admins = { preHandler: requireRole('admin') };

  api.get('/api/users', admins, async (req: any) => {
    const accountId = scopeAccount(req.user, req.query.account_id);
    if (accountId) await accountOwner(accountId); // deja guardado al dueño vigente antes de marcarlo
    return store.listUsers(accountId);
  });

  // Nadie escribe la contraseña de otro: al equipo se le invita y elige la suya al aceptar.
  api.post('/api/users', async () => {
    throw new HttpError(410, INVITE_ONLY);
  });

  /** Usuario que el usuario actual puede administrar: a otro administrador, solo el dueño de la cuenta. */
  const manageable = async (req: any) => {
    const target = await store.getUser(req.params.id);
    if (!target || (target.role === 'superadmin' && req.user.role !== 'superadmin')) throw notFound('Usuario no encontrado');
    if (target.account_id) assertAccount(req.user, target, 'Usuario no encontrado');
    if (target.role === 'admin' && target.id !== req.user.id) await assertOwner(req, target.account_id!);
    return target;
  };
  /** Al dar de baja: revoca sus llaves e invitaciones y pausa sus webhooks, y lo deja en la bitácora. */
  const offboard = async (target: { id: string; name: string; email: string; account_id: string | null }, actor: { email: string }, o: { leaving?: boolean } = {}) => {
    const gone = await offboardUser(target.id, target.name || target.email, o);
    if (gone.api_keys || gone.webhooks || gone.invitations || gone.appointments) {
      await logEvent({ level: 'info', source: 'admin', message: `Baja de ${target.email} (por ${actor.email}): ${gone.api_keys} llaves revocadas, ${gone.webhooks} webhooks pausados, ${gone.invitations} invitaciones canceladas${gone.appointments ? `, ${gone.appointments} citas futuras sin asignar` : ''}`, accountId: target.account_id ?? undefined });
    }
  };
  /** El dueño no se desactiva, degrada, mueve ni borra: primero transfiere la cuenta. */
  const isOwnerUser = async (u: { id: string; role: Role; account_id: string | null }) => u.role === 'admin' && !!u.account_id && (await accountOwner(u.account_id))?.id === u.id;
  const FIRST_TRANSFER = 'Primero transfiere la cuenta a otro administrador';

  api.put('/api/users/:id', admins, async (req: any) => {
    const target = await manageable(req);
    // La contraseña y el correo los cambia cada quien en Mi perfil (el correo, confirmando el nuevo).
    if (req.body && typeof req.body === 'object' && ('password' in req.body || 'email' in req.body)) throw new HttpError(400, OWN_ONLY);
    const b = parse(
      z.object({
        name: z.string().trim().max(120).optional(),
        role: z.enum(['superadmin', 'admin', 'agent']).optional(),
        account_id: z.string().uuid().nullable().optional(),
        active: z.boolean().optional(),
        phone: EditedPhone.optional(),
        notify_whatsapp: z.boolean().optional(),
        available: z.boolean().optional(),
        alert_prefs: z.record(z.string(), z.unknown()).optional(),
      }),
      req.body,
    );
    // Cambiar el rol o dar de baja a alguien pide verificación reciente.
    if ((b.role !== undefined && b.role !== target.role) || (b.active !== undefined && b.active !== target.active)) assertRecentMfa(req);
    if (req.user.role !== 'superadmin' && (b.account_id !== undefined || b.role === 'superadmin')) {
      throw new HttpError(403, 'Solo el maestro puede asignar perfiles o acceso global');
    }
    let accountId = target.account_id;
    if (b.account_id !== undefined) accountId = b.account_id;
    if (b.role === 'superadmin') accountId = null;
    const nextRole = b.role ?? target.role;
    if (nextRole === 'superadmin' && accountId !== null) throw new HttpError(400, 'El maestro tiene acceso global y no se limita a un perfil');
    if (nextRole !== 'superadmin') {
      if (!accountId) throw new HttpError(400, 'Asigna un perfil a este usuario');
      if (!(await store.getAccount(accountId))) throw notFound('Perfil no encontrado');
    }
    if (target.id === req.user.id && (b.active === false || (b.role && b.role !== req.user.role))) {
      throw new HttpError(400, 'No puedes desactivarte ni cambiar tu propio rol');
    }
    if ((b.active === false || (b.role !== undefined && b.role !== 'admin') || (b.account_id !== undefined && b.account_id !== target.account_id)) && (await isOwnerUser(target))) {
      throw new HttpError(400, FIRST_TRANSFER);
    }
    if (b.role === 'admin' && target.role !== 'admin' && target.account_id) await assertOwner(req, target.account_id);
    if (target.role === 'superadmin' && b.role && b.role !== 'superadmin') throw new HttpError(400, 'El rol de superadministrador no se cambia');
    if (target.role === 'superadmin' && b.active === false && (await store.countSuperadmins()) <= 1) {
      throw new HttpError(400, 'Debe quedar al menos un superadministrador activo');
    }
    if (b.active === true && !target.active && target.account_id) await assertWithinLimit(target.account_id, 'users');
    const patch: { name?: string; role?: Role; account_id?: string | null; active?: boolean; phone?: string; notify_whatsapp?: boolean; available?: boolean; alert_prefs?: AlertPrefs } = {
      name: b.name,
      role: b.role,
      account_id: accountId !== target.account_id ? accountId : undefined,
      active: b.active,
      phone: checkEditedPhone(b.phone, target.phone),
      notify_whatsapp: b.notify_whatsapp,
      available: b.available,
      alert_prefs: b.alert_prefs ? cleanAlertPrefs(b.alert_prefs) : undefined,
    };
    const updated = await store.updateUser(target.id, patch, req.user.role === 'superadmin' ? undefined : scopeAccount(req.user)!);
    if (!updated) throw notFound('Usuario no encontrado');
    // Dos reactivaciones a la vez pasaban la revisión previa (PAY-19): si al final sobran, esta se deshace con el aviso.
    if (b.active === true && !target.active && updated.account_id) {
      const max = (await effectiveLimits(updated.account_id)).limits.users;
      const used = max ? (await usageOf(updated.account_id)).users : 0;
      if (max && used > max) {
        await store.updateUser(updated.id, { active: false });
        await assertWithinLimit(updated.account_id, 'users');
      }
    }
    // Desactivar a alguien cierra todas sus sesiones abiertas y olvida sus dispositivos recordados. Un cambio de rol
    // cierra sus sesiones (entra otra vez con los permisos nuevos); uno de cuenta aplica al momento en las sesiones
    // abiertas (el usuario se vuelve a leer en cada petición).
    if (!updated.active) {
      await store.revokeUserSessions(updated.id);
      await forgetTrustedDevices(updated.id);
      if (target.active) await offboard(target, req.user);
    } else if (updated.role !== target.role) await store.revokeUserSessions(updated.id);
    // Pasar a otra cuenta también es irse de la de antes: lo que dejó abierto ahí se va con la baja. Dejar de ser
    // administrador también: sus llaves y webhooks daban acceso de administrador (leer todo, enviar como el negocio).
    if (updated.active && target.active && updated.account_id !== target.account_id) await offboard(target, req.user);
    else if (updated.active && target.active && target.role === 'admin' && updated.role !== 'admin') await offboard(target, req.user, { leaving: false });
    if (updated.role !== target.role) await notifyUser(updated, 'role_changed', { by: req.user.name || req.user.email, role: ROLE_NAMES[updated.role] });
    // Bitácora de seguridad: quién dio de baja (o volvió a dar de alta) a quién. El cambio de rol ya queda como aviso.
    if (updated.active !== target.active) {
      await recordSecurity({ kind: updated.active ? 'user.reactivated' : 'user.deactivated', accountId: target.account_id ?? null, ...actor(req), target: target.email, details: { user_id: target.id, role: target.role } });
    }
    if (updated.account_id !== target.account_id) {
      await recordSecurity({ kind: 'user.moved', accountId: target.account_id ?? null, ...actor(req), target: target.email, details: { user_id: target.id, to_account: updated.account_id } });
    }
    if (updated.role !== target.role || updated.account_id !== target.account_id) {
      await logEvent({ level: 'info', source: 'admin', message: `Permisos de usuario actualizados: ${updated.email}`, accountId: updated.account_id ?? target.account_id ?? undefined,
        details: { actor_id: req.user.id, user_id: updated.id, previous_role: target.role, role: updated.role, previous_account_id: target.account_id, account_id: updated.account_id } });
    }
    return updated;
  });

  /** Lo que se iría con la baja de alguien (para la confirmación del panel). */
  api.get('/api/users/:id/offboarding', admins, async (req: any) => offboardingSummary((await manageable(req)).id));

  /** «Restablecer 2FA» en Equipo (perdió su teléfono y sus códigos): se cierran sus sesiones y la configura al entrar. */
  api.post('/api/users/:id/2fa/reset', { ...admins, ...stepUp }, async (req: any) => {
    const target = await manageable(req);
    if (target.id === req.user.id) throw new HttpError(400, 'Para cambiar tu propia app usa Mi perfil');
    await resetMfa(target.id);
    await store.revokeUserSessions(target.id);
    await logEvent({ level: 'warn', source: 'admin', message: `Verificación en dos pasos restablecida: ${target.email} (por ${req.user.email})`, accountId: target.account_id ?? undefined });
    void notifyUser(target, 'mfa_reset', { by: req.user.name || req.user.email });
    return { ok: true };
  });

  api.delete('/api/users/:id', { ...admins, ...stepUp }, async (req: any) => {
    const target = await manageable(req);
    if (target.id === req.user.id) throw new HttpError(400, 'No puedes eliminar tu propio usuario');
    if (await isOwnerUser(target)) throw new HttpError(400, FIRST_TRANSFER);
    if (target.role === 'superadmin' && (await store.countSuperadmins()) <= 1) throw new HttpError(400, 'Debe quedar al menos un superadministrador');
    // Antes de borrar: después sus llaves, webhooks e invitaciones se quedan sin autor.
    await offboard(target, req.user);
    const deleted = await store.deleteUser(target.id, req.user.role === 'superadmin' ? undefined : scopeAccount(req.user)!);
    if (!deleted) throw notFound('Usuario no encontrado');
    await recordSecurity({ kind: 'user.deleted', accountId: target.account_id ?? null, ...actor(req), target: target.email, details: { user_id: target.id, role: target.role } });
    return { ok: true };
  });

  /* ------------------------------ Estadísticas ------------------------------ */
  api.get('/api/stats', { preHandler: requireRole('admin') }, async (req: any) => {
    const account = scopeAccount(req.user, req.query.account_id);
    const rows = await query(
      `SELECT b.id, b.name, b.active, b.account_id,
          (SELECT count(*)::int FROM channels c WHERE c.chatbot_id = b.id AND c.type <> 'playground') AS channels,
          (SELECT count(*)::int FROM conversations cv JOIN channels c ON c.id = cv.channel_id WHERE cv.chatbot_id = b.id AND c.type <> 'playground') AS conversations,
          (SELECT count(*)::int FROM conversations cv WHERE cv.chatbot_id = b.id AND cv.status = 'human') AS waiting_human,
          (SELECT count(*)::int FROM messages m JOIN conversations cv ON cv.id = m.conversation_id WHERE cv.chatbot_id = b.id AND m.created_at > now() - interval '24 hours') AS messages_24h,
          (SELECT count(DISTINCT u.question_key)::int FROM unanswered_questions u WHERE u.chatbot_id = b.id AND u.status = 'pendiente' AND u.created_at > now() - make_interval(days => ${UNANSWERED_DAYS})) AS unanswered,
          (SELECT coalesce(sum(input_tokens),0)::int FROM ai_runs r WHERE r.chatbot_id = b.id AND r.created_at > now() - interval '30 days') AS input_tokens_30d,
          (SELECT coalesce(sum(cached_tokens),0)::int FROM ai_runs r WHERE r.chatbot_id = b.id AND r.created_at > now() - interval '30 days') AS cached_tokens_30d,
          (SELECT coalesce(sum(output_tokens),0)::int FROM ai_runs r WHERE r.chatbot_id = b.id AND r.created_at > now() - interval '30 days') AS output_tokens_30d,
          (SELECT count(*)::int FROM event_logs l WHERE l.chatbot_id = b.id AND l.level = 'error' AND l.created_at > now() - interval '24 hours') AS errors_24h
        FROM chatbots b ${account ? 'WHERE b.account_id = $1' : ''} ORDER BY b.created_at`,
      account ? [account] : [],
    );
    return { chatbots: rows };
  });

  /* ------------------------------ Registros ------------------------------ */
  const filtered = (req: any, table: string, keys: string[], limit: number) => {
    const q = req.query as Record<string, string | undefined>;
    const params: unknown[] = [];
    const where: string[] = [];
    const account = scopeAccount(req.user, q.account_id);
    if (account) {
      params.push(account);
      where.push(`account_id = $${params.length}`);
    }
    for (const k of keys) {
      if (q[k]) {
        params.push(q[k]);
        where.push(`${k} = $${params.length}`);
      }
    }
    params.push(limit);
    return query(`SELECT * FROM ${table} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT $${params.length}`, params);
  };

  api.get('/api/logs', admins, async (req: any) =>
    (await filtered(req, 'event_logs', ['chatbot_id', 'channel_id', 'level', 'source', 'conversation_id'], Math.min(Number(req.query.limit) || 200, 1000)))
      .map((r: any) => ({ ...r, message: hideProvider(r.message) })),
  );

  api.get('/api/ai-runs', admins, async (req: any) => filtered(req, 'ai_runs', ['chatbot_id', 'conversation_id'], 100));

  api.get('/api/knowledge/monitor', { preHandler: requireRole('admin') }, async (req: any) => {
    const requested = req.user.role === 'superadmin' && req.query.account_id ? parse(z.string().uuid(),req.query.account_id) : undefined;
    return knowledgeMonitorReport(scopeAccount(req.user,requested));
  });

  api.get('/api/health/operations', { preHandler: requireRole('superadmin') }, async () => operationalStatus());

  api.get('/api/health/deep', { preHandler: requireRole('superadmin') }, async () => {
    const db = await queryOne('SELECT 1 AS ok').then(() => true).catch(() => false);
    return {
      db,
      openai_configured: !!config.openai.apiKey,
      evolution_configured: !!config.evolution.apiKey,
      public_base_url: config.publicBaseUrl,
      queue: service.queue.size,
    };
  });
}
