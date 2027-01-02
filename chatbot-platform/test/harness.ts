/** Arnés compartido: PostgreSQL real + IA simulada + WhatsApp simulado. */
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { User } from '../src/types.js';

/* ---------- APIs externas simuladas (Telegram Bot API y Meta Graph API) ---------- */
export interface ExtRequest { method: string; path: string; query: URLSearchParams; headers: http.IncomingHttpHeaders; body: any; raw: string }
export const ext = { requests: [] as ExtRequest[], fail: new Set<string>(), n: 0 };
/**
 * Evolution API simulada: instancias con su estado, QR numerados y códigos de vinculación. Como Evolution 2.3.7: el
 * número para el código solo cuenta al crear la instancia o al conectar una cerrada (`number`); esperando escaneo,
 * `connect` devuelve el QR vigente (aquí, uno nuevo por llamada para simular que pasó el tiempo) y no hace caso del número.
 */
export const evo = {
  instances: new Map<string, { state: string; qrN: number; number?: string }>(),
  /** Se llama al cerrar la sesión antes de responder (como el webhook "close" 401 que Evolution manda en ese momento). */
  onLogout: null as null | ((instance: string) => Promise<void>),
  /** Instancias "trabadas": connect no devuelve QR. */
  stuck: new Set<string>(),
  /** Archivos que Evolution entrega al pedir un medio recibido, por id del mensaje. */
  media: new Map<string, { buffer: Buffer; mimetype: string }>(),
  owner: { jid: '5218111112222@s.whatsapp.net', name: 'Clínica Sonrisa' },
  down: false,
  connectErrors: new Map<string, number>(),
  createDenied: false,
  openOnConnect: new Set<string>(),
  /** Como Evolution real: tras borrar una instancia, el nombre sigue ocupado unos instantes. */
  slowDeleteMs: 0,
  deleting: new Map<string, number>(),
  /** Versión que informa la raíz (como Evolution v2); null = no la informa. */
  version: '2.3.7' as string | null,
  /** La llave global es rechazada (401), como con una EVOLUTION_API_KEY equivocada. */
  rejectKey: false,
  /** Webhook guardado por instancia (lo devuelve /webhook/find). */
  webhooks: new Map<string, { url: string; enabled: boolean; events: string[] }>(),
  /** Como Evolution 2.4.0-rc2 sin licencia activada: la raíz responde, toda la API da 503 LICENSE_REQUIRED. */
  licenseRequired: false,
};
/** Zernio simulado: perfiles, cuentas conectadas, webhooks y códigos de Telegram, con las respuestas de la API real. */
export const zer = {
  key: 'zk_plataforma',
  /** Usuario dueño de la llave (cambia si la llave es de otra cuenta de Zernio). */
  userId: 'user_1',
  unauthorized: false,
  profiles: [] as any[],
  accounts: new Map<string, any>(),
  webhooks: [] as any[],
  telegram: new Map<string, { status: 'pending' | 'connected' | 'expired'; profileId: string }>(),
  /** Registro de entregas del webhook (GET /webhooks/logs) y los reenvíos pedidos. */
  logs: [] as any[],
  redelivered: [] as Array<{ webhookId: string; eventId: string }>,
  /** Las siguientes N llamadas responden 429 (límite de la llave). */
  rateLimited: 0,
  /** Los siguientes N cambios a una publicación (PUT /posts/:id) se aplican, pero la conexión se corta sin respuesta. */
  putLost: 0,
  /** Plantillas de WhatsApp por cuenta conectada (las aprueba la prueba cambiando su estado). */
  templates: [] as any[],
  /** Ventas a Meta (POST /whatsapp/conversions) y conjuntos de datos pedidos (POST /whatsapp/dataset). `conversionReply`: la siguiente respuesta (por defecto, aceptada). */
  conversions: [] as Array<{ body: any; key: string }>,
  datasets: [] as string[],
  conversionReply: null as null | { status: number; body: any },
  /** Comentarios y reseñas (Inbox): publicaciones con comentarios por cuenta, comentarios por publicación y reseñas. */
  posts: [] as any[],
  comments: new Map<string, any[]>(),
  reviews: [] as any[],
  /** Comentarios que ya recibieron su respuesta privada (la red permite una). */
  privateReplied: new Set<string>(),
  /** Publicaciones (POST /posts) por id, llaves de idempotencia ya vistas y redes que fallan al publicar (con su error). */
  publications: new Map<string, any>(),
  idem: new Map<string, string>(),
  postFail: new Map<string, string>(),
  /** Las siguientes N altas (POST /posts) se crean, pero se contesta un error del servidor y se suelta la llave (como hace Zernio con un 5xx). */
  postLost: 0,
  /** Si está, toda alta (POST /posts) se rechaza con esta respuesta. */
  postReject: null as null | { status: number; body: any },
  /** La lista de publicaciones (GET /posts) no contesta. */
  postListFail: false,
  /** Salud por cuenta (GET /accounts/health) y estadísticas: seguidores, métricas diarias y Google; sin el complemento, 402/403. */
  health: new Map<string, any>(),
  followers: new Map<string, any[]>(),
  metrics: new Map<string, any[]>(),
  gbp: new Map<string, any>(),
  analyticsAddon: true,
  /**
   * Anuncios (Zernio Ads) por cuenta de anuncios: cuentas publicitarias, campañas (con `pages` para paginar), gasto diario
   * y problemas. `adsAlready`: la siguiente conexión de anuncios ya tiene autorización (devuelve esa cuenta). `adsFail`:
   * código con el que fallan las lecturas de anuncios.
   */
  adAccounts: new Map<string, any[]>(),
  adCampaigns: new Map<string, any[][]>(),
  adTimeline: new Map<string, any[]>(),
  adAlerts: new Map<string, any[]>(),
  adsAlready: '' as string,
  adsFail: 0,
  /** Las campañas llegan sin datos de paginación y cada página llena (no se puede saber si ya llegaron todas). */
  adsNoPagination: false,
  /**
   * Anuncios que abren WhatsApp (POST /ads/messaging): los que se crearon de verdad (sin `validateOnly`), la respuesta de
   * error de la siguiente llamada (`{ status, body }`, una sola vez), si Meta no enciende el anuncio y los cambios de
   * estado de campañas (PUT /ads/campaigns/:id/status).
   */
  adsCreated: [] as any[],
  adsMessagingFail: null as null | { status: number; body: any },
  /** El anuncio se crea, pero la conexión se corta antes de responder (una sola vez). */
  adsMessagingDrop: false,
  /** Algo que pasa mientras se espera la respuesta (una sola vez). */
  adsMessagingBefore: null as null | (() => Promise<void>),
  adsActivationFails: false,
  /** Videos en la cuenta publicitaria y cómo quedan los que se suban (`processing`, `ready` o `error`). */
  adVideos: new Map<string, string>(),
  adVideoStatus: 'ready',
  adPartStatusChanges: [] as Array<{ part: 'ad' | 'adset'; id: string; status: string }>,
  adStatusChanges: [] as Array<{ campaignId: string; status: string; platform: string }>,
};
/** Graph de Meta simulado para «Conectar con Facebook»: páginas que devuelve me/accounts y tokens que Meta retiró. */
export const metaFake = {
  pages: [
    { id: 'PAGE1', name: 'Hotel Palmas', access_token: 'page_tok_1', picture: { data: { url: 'https://img.test/p1.jpg' } }, instagram_business_account: { id: 'IG1', username: 'hotelpalmas', profile_picture_url: 'https://img.test/ig1.jpg' } },
    { id: 'PAGE2', name: 'Spa Palmas', access_token: 'page_tok_2', picture: { data: { url: '' } } },
  ] as any[],
  revoked: new Set<string>(),
  /** Publicar directo: lo publicado, los contenedores de Instagram y respuestas preparadas por ruta (`drop`: se publica pero la respuesta se pierde). */
  published: [] as { id: string; path: string; params: Record<string, string> }[],
  containers: new Map<string, { params: Record<string, string>; status: string }>(),
  containerStatus: 'FINISHED',
  next: [] as { path: string; drop?: boolean; status?: number; error?: Record<string, unknown> }[],
};
const extServer = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url!, 'http://x');
    let body: any = raw;
    try { body = raw ? JSON.parse(raw) : {}; } catch { /* multipart */ }
    const path = url.pathname;
    ext.requests.push({ method: req.method!, path, query: url.searchParams, headers: req.headers, body, raw });
    const json = (code: number, data: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    const method = path.split('/').pop()!;
    if ([...ext.fail].some((f) => path.includes(f))) return json(500, { ok: false, description: 'fallo simulado', error: { message: 'fallo simulado' } });
    if (path === '/hook') return json(200, { ok: true });
    if (path.startsWith('/zernio-upload/')) return json(200, {});
    if (path.startsWith('/api/v1/')) {
      const p = path.slice('/api/v1'.length);
      const m = req.method;
      if (zer.unauthorized || !String(req.headers.authorization).startsWith('Bearer zk_')) return json(401, { error: 'Unauthorized' });
      if (zer.rateLimited > 0) {
        zer.rateLimited--;
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
        return res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
      }
      const account = (platform: string, profileId: string, username: string) => {
        const a = { _id: `acc_${++ext.n}`, platform, profileId, username, displayName: `Negocio ${username}`, profilePicture: `https://cdn.zernio.example/${username}.jpg`, isActive: true };
        zer.accounts.set(a._id, a);
        return a;
      };
      if (p === '/profiles' && m === 'GET') {
        const ext_ = url.searchParams.get('externalId');
        const list = ext_ ? zer.profiles.filter((x) => x.externalId === ext_) : zer.profiles;
        return json(200, { profiles: list, total: list.length });
      }
      if (p === '/profiles' && m === 'POST') {
        const dup = zer.profiles.find((x) => x.externalId === body.externalId);
        if (dup) return json(409, { error: 'A profile with this externalId already exists', existingProfileId: dup._id });
        const pr = { _id: `prof_${++ext.n}`, name: body.name, externalId: body.externalId };
        zer.profiles.push(pr);
        return json(201, { message: 'ok', profile: pr });
      }
      if (p.startsWith('/profiles/') && m === 'GET') {
        const pr = zer.profiles.find((x) => x._id === decodeURIComponent(p.split('/')[2]));
        return pr ? json(200, { profile: pr }) : json(404, { error: 'Profile not found' });
      }
      if (p.startsWith('/profiles/') && m === 'DELETE') {
        const id = decodeURIComponent(p.split('/')[2]);
        if ([...zer.accounts.values()].some((a) => a.profileId === id)) return json(400, { error: 'Profile has active accounts' });
        const i = zer.profiles.findIndex((x) => x._id === id);
        if (i < 0) return json(404, { error: 'Profile not found' });
        zer.profiles.splice(i, 1);
        return json(200, { message: 'ok' });
      }
      if (p === '/accounts' && m === 'GET') return json(200, { accounts: [...zer.accounts.values()].filter((a) => a.profileId === url.searchParams.get('profileId')) });
      if (p === '/accounts/health' && m === 'GET') return json(200, { summary: { total: zer.health.size }, accounts: [...zer.health.entries()].map(([accountId, x]) => ({ accountId, ...x })) });
      if (p === '/accounts/follower-stats' && m === 'GET') {
        if (!zer.analyticsAddon) return json(403, { error: 'Analytics add-on required', requiresAddon: true });
        const ids = (url.searchParams.get('accountIds') ?? '').split(',').filter(Boolean);
        return json(200, { stats: Object.fromEntries(ids.map((id) => [id, zer.followers.get(id) ?? []])), accounts: [] });
      }
      if (p === '/analytics/daily-metrics' && m === 'GET') {
        if (!zer.analyticsAddon) return json(402, { error: 'analytics_addon_required' });
        const from = url.searchParams.get('fromDate') ?? '';
        return json(200, { dailyData: (zer.metrics.get(url.searchParams.get('accountId') ?? '') ?? []).filter((d) => !from || d.date >= from) });
      }
      if (p === '/analytics/googlebusiness/performance' && m === 'GET') {
        if (!zer.analyticsAddon) return json(402, { error: 'analytics_addon_required' });
        return json(200, { metrics: zer.gbp.get(url.searchParams.get('accountId') ?? '') ?? {} });
      }
      if (p.startsWith('/accounts/') && m === 'DELETE') { zer.accounts.delete(decodeURIComponent(p.split('/')[2])); return json(200, { message: 'ok' }); }
      if (p === '/webhooks/settings' && m === 'GET') return json(200, { webhooks: zer.webhooks });
      if (p === '/webhooks/settings' && m === 'POST') {
        if (!body.name) return json(400, { error: 'name is required' });
        const w = { _id: `wh_${++ext.n}`, ...body };
        zer.webhooks.push(w);
        return json(200, { success: true, webhook: w });
      }
      if (p === '/webhooks/settings' && m === 'PUT') {
        const w = zer.webhooks.find((x) => x._id === body.webhookId);
        if (!w) return json(404, { error: 'not found' });
        Object.assign(w, body);
        return json(200, { success: true, webhook: w });
      }
      if (p === '/whatsapp/dataset' && m === 'POST') { zer.datasets.push(String(body.accountId)); return json(200, { success: true, datasetId: `ds_${body.accountId}` }); }
      if (p === '/whatsapp/conversions' && m === 'POST') {
        zer.conversions.push({ body, key: String(req.headers['idempotency-key'] ?? '') });
        const r = zer.conversionReply ?? { status: 200, body: { success: true, eventsReceived: 1, eventsFailed: 0, traceId: `tr_${ext.n++}` } };
        zer.conversionReply = null;
        return json(r.status, r.body);
      }
      if (p === '/whatsapp/templates' && m === 'GET') return json(200, { success: true, templates: zer.templates.filter((t) => t.accountId === url.searchParams.get('accountId')) });
      if (p === '/whatsapp/templates' && m === 'POST') {
        if (!/^[a-z][a-z0-9_]*$/.test(String(body.name)) || !Array.isArray(body.components)) return json(400, { error: 'Invalid template' });
        if (zer.templates.some((t) => t.accountId === body.accountId && t.name === body.name && t.language === body.language)) return json(400, { error: { message: 'Template name already exists' } });
        const t = { id: `tpl_${++ext.n}`, accountId: body.accountId, name: body.name, language: body.language, category: body.category, status: 'PENDING', components: body.components };
        zer.templates.push(t);
        return json(200, { success: true, template: { id: t.id, name: t.name, status: t.status, category: t.category, language: t.language } });
      }
      if (p.startsWith('/whatsapp/templates/') && m === 'DELETE') {
        const name = decodeURIComponent(p.split('/')[3]);
        zer.templates = zer.templates.filter((t) => !(t.accountId === url.searchParams.get('accountId') && t.name === name && (!url.searchParams.get('language') || t.language === url.searchParams.get('language'))));
        return json(200, { success: true });
      }
      if (/^\/accounts\/[^/]+\/whatsapp\/register$/.test(p) && m === 'POST') {
        if (body?.pin === '000000') return json(422, { error: 'PIN mismatch' });
        return json(200, { registered: true, accountId: decodeURIComponent(p.split('/')[2]), phoneNumberId: 'pn_1' });
      }
      if (p === '/webhooks/logs' && m === 'GET') return json(200, { logs: zer.logs, pagination: { total: zer.logs.length, limit: 50, skip: 0, pages: 1, hasMore: false } });
      if (p === '/webhooks/logs/redeliver' && m === 'POST') {
        if (!zer.logs.some((l) => l.webhookId === body.webhookId && l.eventId === body.eventId)) return json(422, { error: 'No delivery matches this event' });
        zer.redelivered.push({ webhookId: body.webhookId, eventId: body.eventId });
        return json(200, { success: true, message: 'Webhook re-delivered' });
      }
      // Comentarios y reseñas: ids de la red codificados en la ruta (los de Google llevan "/").
      const seg = p.split('/').map((x) => decodeURIComponent(x));
      const platformOf = (id: unknown) => zer.accounts.get(String(id ?? ''))?.platform;
      if (p === '/inbox/comments' && m === 'GET') {
        return json(200, { success: true, data: zer.posts.filter((x) => x.accountId === url.searchParams.get('accountId')), pagination: { hasMore: false, nextCursor: null } });
      }
      if (seg[1] === 'inbox' && seg[2] === 'comments' && seg.length === 4) {
        const post = zer.posts.find((x) => x.id === seg[3]);
        if (m === 'GET') return json(200, { comments: zer.comments.get(seg[3]) ?? [], post: post ? { permalink: post.permalink, text: post.content, thumbnailUrl: post.picture } : {}, pagination: { hasMore: false } });
        if (m === 'POST') return json(200, { success: true, data: { commentId: `zc_${++ext.n}`, isReply: !!body.commentId } });
        if (m === 'DELETE') return json(200, { success: true });
      }
      if (seg[1] === 'inbox' && seg[2] === 'comments' && seg.length === 6) {
        const platform = platformOf(body?.accountId ?? url.searchParams.get('accountId'));
        if (seg[5] === 'hide' && !['facebook', 'instagram', 'threads', 'twitter', 'tiktok'].includes(platform)) return json(400, { error: { code: 'PLATFORM_LIMITATION', message: 'Hide is not supported' } });
        if (seg[5] === 'like' && platform === 'instagram') return json(403, { error: { code: 'PLATFORM_BETA_RESTRICTED', message: 'Instagram comment likes are in beta' } });
        if (seg[5] === 'private-reply') {
          if (zer.privateReplied.has(seg[4])) return json(400, { error: 'Private reply already sent', details: { privateReplyConsumed: true } });
          zer.privateReplied.add(seg[4]);
          return json(200, { success: true, messageId: `pr_${++ext.n}`, commentId: seg[4], platform });
        }
        return json(200, { success: true, ...(seg[5] === 'like' && m === 'POST' ? { likeUri: `at://like/${++ext.n}` } : {}) });
      }
      if (p === '/inbox/reviews' && m === 'GET') return json(200, { success: true, data: zer.reviews.filter((r) => r.accountId === url.searchParams.get('accountId')), pagination: { hasMore: false } });
      if (seg[1] === 'inbox' && seg[2] === 'reviews' && seg[4] === 'reply' && m === 'POST') return json(200, { success: true, reply: { id: `rr_${++ext.n}`, text: body.message } });
      // Publicaciones: crear (ya o programada; la misma llave devuelve la misma), consultar, cambiar, borrar y reintentar.
      if (p === '/posts' && m === 'GET' && zer.postListFail) return json(503, { error: 'unavailable' });
      if (p === '/posts' && m === 'GET') return json(200, { posts: [...zer.publications.values()].filter((x) => x.externalId === url.searchParams.get('externalId')), pagination: { page: 1, pages: 1 } });
      if (p === '/posts' && m === 'POST') {
        if (zer.postReject) return json(zer.postReject.status, zer.postReject.body);
        const key = String(req.headers['idempotency-key'] ?? '');
        if (key && zer.idem.has(key)) return json(200, { post: zer.publications.get(zer.idem.get(key)!), message: 'Idempotent replay' });
        for (const pl of body.platforms ?? []) {
          if (!zer.accounts.get(pl.accountId)) return json(403, { error: { code: 'ACCOUNT_DISCONNECTED', message: 'Account disconnected' } });
          if (['instagram', 'tiktok', 'youtube', 'pinterest'].includes(pl.platform) && !(body.mediaItems ?? []).length) return json(400, { error: `${pl.platform} requires media` });
        }
        const id = `zp_${++ext.n}`;
        const now = !!body.publishNow;
        const platforms = (body.platforms ?? []).map((pl: any) => {
          const fail = zer.postFail.get(pl.platform);
          const n = ++ext.n;
          return {
            platform: pl.platform, accountId: { _id: pl.accountId, platform: pl.platform, username: zer.accounts.get(pl.accountId)?.username }, status: !now ? 'pending' : fail ? 'failed' : 'published',
            ...(now && !fail ? { platformPostId: `pp_${n}`, platformPostUrl: `https://${pl.platform}.test/p/${n}` } : {}), ...(now && fail ? { errorMessage: fail } : {}),
          };
        });
        const status = !now ? 'scheduled' : platforms.every((x: any) => x.status === 'published') ? 'published' : platforms.some((x: any) => x.status === 'published') ? 'partial' : 'failed';
        const post = { _id: id, content: body.content, status, scheduledFor: body.scheduledFor ?? null, timezone: body.timezone ?? null, platforms, metadata: body.metadata ?? {}, externalId: body.externalId };
        zer.publications.set(id, post);
        if (zer.postLost > 0) { zer.postLost--; return json(500, { error: { message: 'fallo después de crearla' } }); }
        if (key) zer.idem.set(key, id);
        return json(status === 'partial' || status === 'failed' ? 207 : 201, { post, message: 'ok' });
      }
      if (seg[1] === 'posts' && seg[2]) {
        const post = zer.publications.get(seg[2]);
        if (!post) return json(404, { error: 'Post not found' });
        if (seg[3] === 'retry' && m === 'POST') {
          post.platforms = post.platforms.map((x: any) => (x.status === 'failed' ? { ...x, status: 'published', platformPostUrl: `https://${x.platform}.test/p/r${++ext.n}`, errorMessage: undefined } : x));
          post.status = 'published';
          return json(200, { post });
        }
        if (m === 'GET') return json(200, { post });
        if (m === 'PUT') {
          if (post.status === 'published') return json(400, { error: 'Published posts cannot be edited' });
          Object.assign(post, { content: body.content, scheduledFor: body.scheduledFor, timezone: body.timezone, status: body.isDraft ? 'draft' : 'scheduled' });
          // El cambio se aplicó, pero la respuesta se pierde en el camino.
          if (zer.putLost > 0) { zer.putLost--; return res.destroy(); }
          return json(200, { post });
        }
        if (m === 'DELETE') {
          if (post.status === 'published') return json(400, { error: 'Published posts cannot be deleted' });
          zer.publications.delete(seg[2]);
          return json(200, { message: 'Post deleted' });
        }
      }
      if (p === '/users') return json(200, { currentUserId: zer.userId, users: [] });
      if (p === '/connect/bluesky/credentials') {
        if (body.appPassword === 'mala') return json(400, { error: 'Invalid identifier or password' });
        const profileId = String(body.state).split('-').slice(1).join('-');
        if (!String(body.state).startsWith('user_1-')) return json(400, { error: 'bad state' });
        return json(200, { message: 'ok', account: account('bluesky', profileId, body.identifier) });
      }
      if (p === '/connect/telegram' && m === 'GET') {
        const code = `ZRN-${++ext.n}`;
        zer.telegram.set(code, { status: 'pending', profileId: url.searchParams.get('profileId')! });
        return json(200, { code, expiresAt: new Date(Date.now() + 900_000).toISOString(), expiresIn: 900, botUsername: 'ZernioConnectBot', instructions: ['Agrega el bot', 'Envía el código'] });
      }
      if (p === '/connect/telegram' && m === 'PATCH') {
        const t = zer.telegram.get(url.searchParams.get('code') ?? '');
        if (!t || t.status === 'expired') return json(200, { status: 'expired', message: 'Code expired' });
        if (t.status === 'pending') return json(200, { status: 'pending', expiresIn: 800 });
        const a = account('telegram', t.profileId, 'hotel_bot');
        zer.telegram.delete(url.searchParams.get('code')!);
        return json(200, { status: 'connected', chatId: '-100', chatTitle: 'Hotel', chatType: 'channel', account: { _id: a._id, platform: 'telegram', username: a.username, displayName: a.displayName } });
      }
      if (/^\/connect\/[a-z]+\/ads$/.test(p) && m === 'GET') {
        if (zer.adsAlready) { const id = zer.adsAlready; zer.adsAlready = ''; return json(200, { alreadyConnected: true, accountId: id, platform: zer.accounts.get(id)?.platform, username: zer.accounts.get(id)?.username }); }
        return json(200, { authUrl: `https://zernio.example/ads-auth/${++ext.n}`, state: 'st' });
      }
      if ((p === '/ads/messaging' || p === '/ads/create') && m === 'POST') {
        if (zer.adsMessagingBefore) { const f = zer.adsMessagingBefore; zer.adsMessagingBefore = null; await f(); }
        if (zer.adsMessagingFail) { const f = zer.adsMessagingFail; zer.adsMessagingFail = null; return json(f.status, f.body); }
        if (!zer.accounts.has(body.accountId)) return json(404, { error: { type: 'not_found', message: 'Account not found' } });
        for (const f of ['adAccountId', 'name', 'headline', 'body']) if (!body[f]) return json(400, { error: { type: 'invalid_request_error', code: 'invalid_field_value', message: `${f} is required`, param: f } });
        // Como Zernio: exactamente uno de `imageUrl` o `video` (con `url` o `id`).
        if (!body.imageUrl === !(body.video?.url || body.video?.id)) return json(400, { error: { type: 'invalid_request_error', code: 'invalid_field_value', message: 'exactly one of imageUrl / video is required', param: 'imageUrl' } });
        if (p === '/ads/messaging' && body.preset !== 'click_to_whatsapp' && !['messenger', 'instagram_direct'].includes(body.destination)) return json(400, { error: { type: 'invalid_request_error', message: 'destination or preset required', param: 'preset' } });
        if (p === '/ads/create') for (const f of ['goal', 'linkUrl', 'callToAction']) if (!body[f]) return json(400, { error: { type: 'invalid_request_error', code: 'invalid_field_value', message: `${f} is required`, param: f } });
        // Como Zernio: un video nuevo hay que subirlo antes; solo se revisa uno que ya está en la cuenta publicitaria.
        if (body.validateOnly && body.video?.url) return json(400, { error: { type: 'invalid_request_error', message: 'validateOnly does not support a new video.url', param: 'video.url' } });
        if (body.video?.id && zer.adVideos.get(body.video.id) !== 'ready') return json(409, { error: { type: 'invalid_request_error', code: 'invalid_resource_state', message: 'Video still processing' } });
        if (body.validateOnly) return json(200, { validateOnly: true, results: [{ node: 'campaign', status: 'validated' }, { node: 'adSet', status: 'validated' }, { node: 'creative', status: 'unverified', reason: 'media checked at create time' }, { node: 'ad', status: 'skipped' }], message: 'Validation passed' });
        const key = String(req.headers['idempotency-key'] ?? '');
        const seen = key && zer.idem.get(`ads:${key}`);
        if (seen) return json(201, JSON.parse(seen));
        const n = ++ext.n;
        const out = { adType: 'single', ad: { _id: `ad_${n}`, platformCampaignId: `cmp_${n}`, platformAdSetId: `set_${n}`, platformAdId: `pad_${n}`, status: zer.adsActivationFails ? 'paused' : 'pending_review' },
          message: zer.adsActivationFails ? 'activation_failed: Meta refused to activate the ad' : 'Ad created and submitted for review' };
        zer.adsCreated.push({ ...body, path: p, idempotencyKey: key });
        if (key) zer.idem.set(`ads:${key}`, JSON.stringify(out));
        if (zer.adsMessagingDrop) { zer.adsMessagingDrop = false; return req.socket.destroy(); }
        return json(201, out);
      }
      if (p === '/ads/videos' && m === 'POST') {
        if (!body.videoUrl || !body.accountId || !body.adAccountId) return json(400, { error: { type: 'invalid_request_error', message: 'videoUrl is required' } });
        const id = `vid_${++ext.n}`;
        zer.adVideos.set(id, zer.adVideoStatus);
        return json(202, { adAccountId: body.adAccountId, video: { id, status: 'processing', thumbnailUrl: null } });
      }
      const videoMatch = /^\/ads\/videos\/([^/]+)$/.exec(p);
      if (videoMatch && m === 'GET') {
        const status = zer.adVideos.get(videoMatch[1]);
        return status ? json(200, { video: { id: videoMatch[1], status } }) : json(404, { error: { type: 'not_found', message: 'Video not found' } });
      }
      const partMatch = /^\/ads\/(?:(ad-sets)\/)?([^/]+)\/status$/.exec(p);
      if (partMatch && m === 'PUT') {
        zer.adPartStatusChanges.push({ part: partMatch[1] ? 'adset' : 'ad', id: partMatch[2], status: body.status });
        return json(200, { success: true });
      }
      const statusMatch = /^\/ads\/campaigns\/([^/]+)\/status$/.exec(p);
      if (statusMatch && m === 'PUT') {
        zer.adStatusChanges.push({ campaignId: decodeURIComponent(statusMatch[1]), status: body.status, platform: body.platform });
        return json(200, { success: true, updated: 1 });
      }
      if (p.startsWith('/ads/') && m === 'GET') {
        const acc = url.searchParams.get('accountId') ?? '';
        if (zer.adsFail) return json(zer.adsFail, { error: 'fallo de anuncios simulado' });
        if (!zer.accounts.has(acc)) return json(404, { error: 'Account not found' });
        if (p === '/ads/accounts') return json(200, { accounts: zer.adAccounts.get(acc) ?? [] });
        if (p === '/ads/campaigns') {
          const pages = zer.adCampaigns.get(acc) ?? [[]];
          const page = Number(url.searchParams.get('page') ?? 1);
          if (zer.adsNoPagination) return json(200, { campaigns: pages[0] ?? [] }); // sin paginación y siempre llena: nunca se sabe si terminó
          return json(200, { campaigns: pages[page - 1] ?? [], pagination: { page, limit: 100, total: pages.flat().length, pages: pages.length } });
        }
        if (p === '/ads/timeline') return json(200, { rows: zer.adTimeline.get(acc) ?? [] });
        if (p === '/ads/alerts') return json(200, { alerts: zer.adAlerts.get(acc) ?? [], counts: {} });
      }
      if (p.startsWith('/connect/')) return json(200, { authUrl: `https://zernio.example/auth/${++ext.n}`, state: 'st' });
      if (p === '/media/presign') { const n = ++ext.n; return json(200, { uploadUrl: `${extUrl}/zernio-upload/${n}`, publicUrl: `https://cdn.zernio.example/up/${n}/${body.filename}`, key: `k${n}`, type: 'document' }); }
      if (p.startsWith('/whatsapp/media/')) { res.writeHead(200, { 'content-type': 'audio/ogg' }); return res.end(Buffer.from('OggS-zernio')); }
      if (p.endsWith('/typing')) return json(200, { success: true });
      if (p.endsWith('/messages')) return json(200, { success: true, data: { messageId: `zm_${++ext.n}`, conversationId: p.split('/')[3] } });
      return json(404, { error: { message: 'no simulado' } });
    }
    if (path === '/') {
      if (evo.down) return json(503, { message: 'Service Unavailable' });
      return json(200, { status: 200, message: 'Welcome to the Evolution API, it is working!', ...(evo.version ? { version: evo.version } : {}) });
    }
    if (evo.licenseRequired && /^\/(instance|webhook|message|chat)\//.test(path)) return json(503, { error: 'service not activated', code: 'LICENSE_REQUIRED', message: 'This Evolution API instance is not activated.' });
    if (path.startsWith('/instance/') || path.startsWith('/webhook/set/') || path.startsWith('/webhook/find/')) {
      if (evo.down) return json(503, { message: 'Service Unavailable' });
      if (evo.rejectKey) return json(401, { status: 401, error: 'Unauthorized', response: { message: 'Unauthorized' } });
      const name = decodeURIComponent(path.split('/').pop()!);
      if (path.startsWith('/webhook/find/')) return evo.instances.has(name) ? json(200, evo.webhooks.get(name) ?? null) : json(404, { response: { message: ['not found'] } });
      if (path.startsWith('/instance/connectionState/')) {
        const i = evo.instances.get(name);
        return i ? json(200, { instance: { instanceName: name, state: i.state } }) : json(404, { response: { message: ['not found'] } });
      }
      if (path === '/instance/create') {
        if (evo.createDenied) return json(403, { response: { message: 'Forbidden: invalid API key' } });
        if (evo.instances.has(body.instanceName) || (evo.deleting.get(body.instanceName) ?? 0) > Date.now()) {
          return json(403, { response: { message: [`This name "${body.instanceName}" is already in use.`] } });
        }
        evo.instances.set(body.instanceName, { state: 'connecting', qrN: 1, number: body.number || undefined });
        if (body.webhook) evo.webhooks.set(body.instanceName, body.webhook);
        return json(201, { instance: { instanceName: body.instanceName }, qrcode: { base64: 'data:image/png;base64,QR1', pairingCode: body.number ? 'NEWC0DE1' : null } });
      }
      if (path.startsWith('/instance/connect/')) {
        const i = evo.instances.get(name);
        if (!i) return json(404, { response: { message: ['not found'] } });
        if (evo.connectErrors.has(name)) return json(evo.connectErrors.get(name)!, { message: 'Connect failed' });
        if (evo.openOnConnect.has(name)) { i.state = 'open'; return json(200, { instance: { state: 'open' } }); }
        // Cerrada: empieza una vinculación nueva (con el número pedido, o sin él).
        if (i.state === 'close') { i.state = 'connecting'; i.number = url.searchParams.get('number') || undefined; }
        if (evo.stuck.has(name)) return json(200, { count: 0 });
        i.qrN++;
        return json(200, { base64: `data:image/png;base64,QR${i.qrN}`, code: `2@${i.qrN}`, pairingCode: i.number ? `PAIR${String(i.qrN).padStart(4, '0')}` : null });
      }
      if (path.startsWith('/instance/fetchInstances')) {
        const wanted = url.searchParams.get('instanceName');
        const i = evo.instances.get(wanted ?? '');
        // Como Evolution 2.3.7 real: pedir una instancia que no existe da 404 (después de validar la llave).
        if (wanted && !i) return json(404, { status: 404, error: 'Not Found', response: { message: [`Instance "${wanted}" not found`] } });
        return json(200, i ? [{ name: wanted, connectionStatus: i.state, ownerJid: evo.owner.jid, profileName: evo.owner.name }] : []);
      }
      if (path.startsWith('/instance/logout/')) {
        const i = evo.instances.get(name);
        if (!i) return json(404, { response: { message: [`The "${name}" instance does not exist`] } });
        if (i.state === 'close') return json(400, { status: 400, error: 'Bad Request', response: { message: [`The "${name}" instance is not connected`] } });
        i.state = 'close';
        i.number = undefined;
        if (evo.onLogout) return void evo.onLogout(name).finally(() => json(200, { status: 'SUCCESS' }));
        return json(200, { status: 'SUCCESS' });
      }
      if (path.startsWith('/instance/delete/')) {
        evo.instances.delete(name);
        evo.webhooks.delete(name);
        evo.stuck.delete(name);
        if (evo.slowDeleteMs) evo.deleting.set(name, Date.now() + evo.slowDeleteMs);
        return json(200, { status: 'SUCCESS' });
      }
      if (path.startsWith('/webhook/set/')) {
        evo.webhooks.set(name, body.webhook);
        return json(201, { webhook: body.webhook });
      }
    }
    if (path.startsWith('/chat/getBase64FromMediaMessage/')) {
      const file = evo.media.get(body?.message?.key?.id);
      return file ? json(200, { base64: file.buffer.toString('base64'), mimetype: file.mimetype }) : json(404, { response: { message: ['not found'] } });
    }
    if (path.startsWith('/file/')) { res.writeHead(200, { 'content-type': 'audio/ogg' }); return res.end(Buffer.from('OggS-audio')); }
    if (path.startsWith('/bot')) {
      if (method === 'getMe') return json(200, { ok: true, result: { id: 1, username: 'palmas_bot' } });
      if (method === 'getFile') return json(200, { ok: true, result: { file_path: 'voice/a.ogg' } });
      if (method === 'getWebhookInfo') return json(200, { ok: true, result: { url: 'https://bot.test/webhook/x', pending_update_count: 0 } });
      if (['sendMessage', 'sendPhoto', 'sendDocument', 'sendVideo', 'sendAudio'].includes(method)) return json(200, { ok: true, result: { message_id: ++ext.n } });
      return json(200, { ok: true, result: true });
    }
    // Publicar directo (app aparte, Graph v25.0).
    const direct = /^\/v25\.0\/([^/]+)(?:\/(feed|photos|videos|media|media_publish))?$/.exec(path);
    if (direct && (direct[2] ? req.method === 'POST' : metaFake.containers.has(direct[1]) || direct[1].startsWith('post_'))) {
      const params = Object.fromEntries(req.method === 'POST' ? new URLSearchParams(raw) : url.searchParams);
      if (metaFake.revoked.has(params.access_token)) return json(400, { error: { message: 'Error validating access token', code: 190 } });
      const i = metaFake.next.findIndex((x) => path.endsWith(x.path));
      const planned = i >= 0 ? metaFake.next.splice(i, 1)[0] : null;
      if (planned?.error) return json(planned.status ?? 400, { error: planned.error });
      const reply = (data: unknown) => (planned?.drop ? res.destroy() : json(200, data));
      if (!direct[2]) return reply(metaFake.containers.has(direct[1]) ? { id: direct[1], status_code: metaFake.containers.get(direct[1])!.status } : { id: direct[1], permalink: `https://www.instagram.com/p/${direct[1]}/` });
      if (direct[2] === 'media') {
        const id = `cont_${++ext.n}`;
        metaFake.containers.set(id, { params, status: metaFake.containerStatus });
        return reply({ id });
      }
      const id = `post_${++ext.n}`;
      if (params.published !== 'false') metaFake.published.push({ id, path: path.replace('/v25.0', ''), params });
      if (direct[2] === 'media_publish') metaFake.containers.get(params.creation_id)!.status = 'PUBLISHED';
      return reply(direct[2] === 'photos' && params.published !== 'false' ? { id: `foto_${id}`, post_id: id } : { id });
    }
    if (path.endsWith('/oauth/access_token')) {
      if (!['meta-app-secret-pruebas', 'meta-publish-secret-pruebas'].includes(url.searchParams.get('client_secret') ?? '')) return json(400, { error: { message: 'Invalid client_secret', code: 1 } });
      if (url.searchParams.get('fb_exchange_token')) return json(200, { access_token: `long_${url.searchParams.get('fb_exchange_token')}`, token_type: 'bearer' });
      return url.searchParams.get('code') === 'bad' ? json(400, { error: { message: 'Invalid verification code', code: 100 } }) : json(200, { access_token: 'short_user_tok' });
    }
    if (path.endsWith('/me/accounts')) return json(200, { data: metaFake.pages });
    if (path.endsWith('/me') && metaFake.revoked.has(url.searchParams.get('access_token') ?? '')) return json(400, { error: { message: 'Error validating access token', code: 190 } });
    if (path.endsWith('/me/messages')) return json(200, { recipient_id: body?.recipient?.id, message_id: `m_${++ext.n}` });
    if (path.endsWith('/subscribed_apps')) return json(200, { success: true });
    if (path.endsWith('/me')) {
      // El token de una página dice de qué página es (los de otras pruebas, sin página conocida, siguen siendo de PAGE1).
      const own = metaFake.pages.find((p: any) => p.access_token === url.searchParams.get('access_token'));
      return json(200, own ? { id: own.id, name: own.name } : { id: 'PAGE1', name: 'Hotel Palmas' });
    }
    const pageFields = metaFake.pages.find((p: any) => path.endsWith(`/${p.id}`) && p.access_token === url.searchParams.get('access_token'));
    if (pageFields) return json(200, { id: pageFields.id, instagram_business_account: pageFields.instagram_business_account ? { id: pageFields.instagram_business_account.id } : undefined });
    return json(404, { error: { message: 'ruta simulada desconocida' } });
  });
});
await new Promise<void>((r) => extServer.listen(0, '127.0.0.1', r));
extServer.unref();
const extUrl = `http://127.0.0.1:${(extServer.address() as any).port}`;
process.env.TELEGRAM_API_URL = extUrl;
process.env.META_GRAPH_URL = extUrl;
process.env.META_APP_ID = 'meta-app-pruebas';
process.env.META_APP_SECRET = 'meta-app-secret-pruebas';
process.env.META_PUBLISH_APP_ID = 'meta-publish-pruebas';
process.env.META_PUBLISH_APP_SECRET = 'meta-publish-secret-pruebas';
process.env.META_VERIFY_TOKEN = 'verificacion-meta-pruebas';
process.env.ZERNIO_API_URL = `${extUrl}/api/v1`;
process.env.ZERNIO_API_KEY = zer.key;
// Presupuesto de llamadas a Zernio holgado en las pruebas (la prueba del presupuesto lo baja).
process.env.ZERNIO_RATE_PER_MIN = process.env.ZERNIO_RATE_PER_MIN || '100000';
process.env.EVOLUTION_URL = extUrl;
process.env.EVOLUTION_API_KEY = 'llave-global-de-pruebas';
process.env.PUBLIC_BASE_URL = 'https://bot.test';
process.env.WEBHOOK_BASE_URL = 'http://backend:3000';
process.env.ALLOW_PRIVATE_WEBHOOKS = 'true';

// Las pruebas cubren la verificación en dos pasos obligatoria; mfa-off.test.ts prueba la plataforma sin ella.
process.env.MFA_REQUIRED ??= 'true';
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://chatbot:chatbot@localhost:5432/chatbot_test';
process.env.UPLOADS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-uploads-'));
process.env.ADMIN_USER = 'admin@test.mx';
process.env.ADMIN_PASSWORD = 'secreto123';
process.env.SESSION_SECRET = 'una-clave-de-pruebas-muy-larga';
// Sin tope de IA por omisión (AI-20): las pruebas que lo necesitan lo fijan ellas (ai-platform-cap).
process.env.PLAN_DEFAULT_AI_USD = process.env.PLAN_DEFAULT_AI_USD || '0';
// Las pruebas no salen a internet: las contraseñas nuevas se revisan solo contra la lista local.
process.env.PWNED_PASSWORDS_URL = 'off';
// Hash de contraseñas con un costo bajo: con el de producción (OWASP) cada usuario de prueba tardaría unos 300 ms.
process.env.PASSWORD_HASH_COST = 'test';
// Las cotizaciones se convierten a PDF con un convertidor de prueba (QUOTE_PDF_BACKEND=soffice usa LibreOffice).
process.env.QUOTE_PDF_BACKEND ??= 'fake';

export const { pool, migrate } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
// Las pruebas consultan el chat web cada 25 ms (el widget, cada pocos segundos): el tope por sesión se sube aquí; la prueba
// del tope lo baja a su valor real.
(await import('../src/routes/public.js')).webchatLimits.pollsPerMin = 1_000_000;
const { defaultTransport } = await import('../src/service.js');
const { bootstrapSuperadmin } = await import('../src/auth.js');
const { currentStep, totpAt } = await import('../src/identity/totp.js');
export const store = await import('../src/store/index.js');
export type Req = import('../src/ai/provider.js').CompletionRequest;

export async function dbAvailable() {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

type Out = Record<string, unknown> | string | Error;
export type Script = (req: Req, callIndex: number) => Out | Promise<Out>;
/** Respuesta simulada del Copiloto: texto, llamadas a herramientas (con argumentos en objeto o texto) o un error. */
export type CopilotOut = string | Error | { content?: string; tool_calls?: { name: string; arguments?: Record<string, unknown> | string }[]; cost_usd?: number };
export type CopilotScript = (req: Req, callIndex: number) => CopilotOut | Promise<CopilotOut>;

/** `realAi`: para la evaluación con la IA real, el Copiloto y lo que sus herramientas le piden a la IA usan ese proveedor. */
export async function createHarness(opts: { realAi?: import('../src/ai/provider.js').AiProvider } = {}) {
  const calls: Req[] = [];
  const summaryCalls: Req[] = [];
  const sent: { kind: string; to: string; text: string; image?: string; file?: string; mime?: string; fileKind?: string }[] = [];
  let script: Script = () => ({ messages: ['Ok'] });
  let summary = '- resumen de prueba';
  let summaryError: Error | null = null;
  let summaryAnalysis: Record<string, unknown> | undefined;
  let summaryFields: { field: string; value: string; source_message_id: number }[] = [];
  const copilotCalls: Req[] = [];
  let copilotScript: CopilotScript = () => 'Listo.';
  let n = 0;
  const ai: import('../src/ai/provider.js').AiProvider = {
    async complete(req: Req) {
      if (opts.realAi && (req.tools?.length || ['prompt_edit', 'flow_board'].includes(req.json_schema?.name ?? ''))) {
        if (req.tools?.length) copilotCalls.push(req);
        return opts.realAi.complete(req);
      }
      // El Copiloto es la única llamada con herramientas: tiene su propio guion.
      if (req.tools?.length) {
        copilotCalls.push(req);
        const index = copilotCalls.length - 1;
        const out = await copilotScript(req, index);
        if (out instanceof Error) throw out;
        const o = typeof out === 'string' ? { content: out } : out;
        const toolCalls = (o.tool_calls ?? []).map((c, i) => ({ id: `call_${index}_${i}`, name: c.name, arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {}) }));
        return { content: o.content ?? '', ...(toolCalls.length ? { tool_calls: toolCalls } : {}), finish_reason: toolCalls.length ? 'tool_calls' : 'stop', model: req.model, latency_ms: 1, usage: { input_tokens: 300, cached_tokens: 0, output_tokens: 30 }, ...('cost_usd' in o ? { cost_usd: o.cost_usd } : {}) };
      }
      if (!req.json_schema || req.json_schema.name === 'conversation_report') {
        summaryCalls.push(req);
        if (summaryError && req.json_schema?.name === 'conversation_report') throw summaryError;
        return { content: req.json_schema ? JSON.stringify({ summary, save_data: summaryFields, ...(summaryAnalysis ? { analysis: summaryAnalysis } : {}) }) : summary, model: req.model, latency_ms: 1, usage: { input_tokens: 50, cached_tokens: 0, output_tokens: 10 } };
      }
      calls.push(req);
      const out = await script(req, calls.length - 1);
      if (out instanceof Error) throw out;
      const content = typeof out === 'string' ? out : JSON.stringify({
        thinking: '', action: 'reply', messages: [], image_ids: [], save_data: [], remember: [], handoff_reason: '', info_not_found: false, ...out,
      });
      return { content, model: req.model, latency_ms: 1, usage: { input_tokens: 100, cached_tokens: 0, output_tokens: 20 } };
    },
    async transcribe() {
      return 'transcripción';
    },
  };
  const failNext = { text: 0, image: 0 };
  // WhatsApp se simula en memoria; Telegram y Meta usan sus adaptadores reales contra el servidor falso.
  const transportFactory = (channel: any, contact: any) => (channel.type !== 'whatsapp' ? defaultTransport(channel, contact) : {
    kind: 'whatsapp' as const,
    typingSimulation: false,
    async sendText(text: string) {
      if (failNext.text > 0) {
        failNext.text--;
        throw new Error('Evolution sendText → HTTP 500: Connection Closed');
      }
      sent.push({ kind: 'text', to: contact.phone, text });
      return `OUT-${++n}`;
    },
    async sendImage(image: any, caption: string) {
      if (failNext.image > 0) {
        failNext.image--;
        throw new Error('Evolution sendMedia → HTTP 400: media inválido');
      }
      sent.push({ kind: 'image', to: contact.phone, text: caption, image: image.code });
      return `OUT-${++n}`;
    },
    async sendFile(file: any, caption: string) {
      sent.push({ kind: 'file', to: contact.phone, text: caption, file: file.name, mime: file.mime, fileKind: file.kind });
      return `OUT-${++n}`;
    },
    async notify(number: string, text: string) {
      sent.push({ kind: 'notify', to: number, text });
    },
  });

  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await migrate();
  await bootstrapSuperadmin();
  const { app, service } = await buildApp({ ai: ai as any, transportFactory: transportFactory as any });
  // El webhook responde antes de procesar el mensaje: se cuentan las llamadas en curso para que idle() espere también a ellas.
  const inflight = { n: 0 };
  const handleIncomingOriginal = service.handleIncoming.bind(service);
  service.handleIncoming = (async (...args: Parameters<typeof handleIncomingOriginal>) => {
    inflight.n++;
    try { return await handleIncomingOriginal(...args); } finally { inflight.n--; }
  }) as typeof service.handleIncoming;
  // Verificación en dos pasos: el arnés la hace solo, por la API, como lo haría la persona con su app. Guarda el secreto
  // de cada correo al configurarlo; `codeFor` reinicia el último paso usado para poder entrar varias veces en 30 s.
  const totpSecrets = new Map<string, string>();
  const cookieFrom = (r: { headers: Record<string, unknown> }, name: string) =>
    [r.headers['set-cookie'] ?? []].flat().map(String).find((c) => c.startsWith(`${name}=`))?.split(';')[0];
  const codeFor = async (email: string) => {
    const secret = totpSecrets.get(email.toLowerCase());
    assert.ok(secret, `El arnés no tiene el secreto de verificación de ${email}`);
    await pool.query(`UPDATE users SET totp_last_step = 0 WHERE lower(email) = lower($1)`, [email]);
    return totpAt(secret, currentStep());
  };
  /** La cookie de sesión que deja una respuesta de entrar, registrarse o aceptar una invitación (completa el 2FA). */
  const sessionFrom = async (res: { statusCode: number; body: string; headers: Record<string, unknown>; json: () => any }, who?: string, extra: Record<string, string> = {}) => {
    // Sin correo: el de la respuesta (registro o invitación devuelven al usuario).
    const email = who ?? (res.statusCode === 200 ? res.json().user?.email : undefined);
    assert.ok(email, `sessionFrom necesita el correo: ${res.body}`);
    const direct = cookieFrom(res, 'cp_session');
    if (direct && !direct.endsWith('=')) return direct;
    const challenge = cookieFrom(res, 'cp_mfa');
    const mfa = res.statusCode === 200 ? res.json().mfa : undefined;
    assert.ok(challenge && mfa, `Sin sesión ni reto de verificación: ${res.statusCode} ${res.body}`);
    const headers = { ...extra, cookie: challenge }; // p. ej. el navegador (user-agent) de la sesión
    if (mfa === 'enroll') {
      const e = await app.inject({ method: 'GET', url: '/api/2fa/enroll', headers });
      assert.equal(e.statusCode, 200, e.body);
      totpSecrets.set(email.toLowerCase(), e.json().secret);
    }
    const url = mfa === 'enroll' ? '/api/2fa/enroll' : '/api/login/2fa';
    const done = await app.inject({ method: 'POST', url, headers, payload: { code: await codeFor(email) } });
    assert.equal(done.statusCode, 200, done.body);
    return cookieFrom(done, 'cp_session')!;
  };
  const loginAs = async (email: string, password: string) => {
    const login = await app.inject({ method: 'POST', url: '/api/login', payload: { email, password } });
    assert.equal(login.statusCode, 200, login.body);
    const cookie = await sessionFrom(login, email);
    return Object.assign((method: string, url: string, payload?: unknown) => app.inject({ method: method as any, url, payload: payload as any, headers: { cookie } }), { cookie });
  };
  const authed = await loginAs('admin@test.mx', 'secreto123');

  let msgN = 0;
  let acceptN = 0;
  const h = {
    app, service, ai, calls, summaryCalls, copilotCalls, sent, authed, loginAs, sessionFrom, codeFor, totpSecrets, cookie: authed.cookie, failNext, token: '', botId: '', accountId: '', channelId: '',
    setScript(s: Script) { script = s; },
    setCopilotScript(s: CopilotScript) { copilotScript = s; },
    setSummary(s: string) { summary = s; },
    setAnalysis(a: Record<string, unknown> | undefined) { summaryAnalysis = a; },
    setSummaryError(error: Error | null) { summaryError = error; },
    setSummaryFields(fields: typeof summaryFields) { summaryFields = fields; },
    reset() { calls.length = 0; summaryCalls.length = 0; copilotCalls.length = 0; sent.length = 0; },
    /**
     * Un usuario nuevo como en el producto: una invitación (con SQL, sin quien invita) que la persona acepta eligiendo
     * su contraseña. Cada aceptación llega desde otra conexión para no topar el límite por conexión. Sin nombre queda
     * sin nombre (al aceptar se pide uno: se borra después). `phone`/`notify_whatsapp`: los guarda el superadministrador.
     */
    async addUser(o: { account_id?: string; name?: string; email: string; password: string; role: 'admin' | 'agent'; phone?: string; notify_whatsapp?: boolean }): Promise<User> {
      const accountId = o.account_id ?? h.accountId;
      assert.ok(accountId, `addUser(${o.email}) necesita la cuenta: account_id o h.accountId`);
      const token = crypto.randomBytes(24).toString('base64url');
      // Como en el producto, reemplaza una invitación pendiente al mismo correo.
      await pool.query(`UPDATE account_invitations SET revoked_at = now() WHERE account_id = $1 AND lower(email) = lower($2) AND accepted_at IS NULL AND revoked_at IS NULL`, [accountId, o.email]);
      await pool.query(
        `INSERT INTO account_invitations (account_id, email, name, role, token_hash, invited_by, expires_at) VALUES ($1, $2, $3, $4, $5, NULL, now() + interval '1 day')`,
        [accountId, o.email, o.name ?? '', o.role, crypto.createHash('sha256').update(token).digest('hex')],
      );
      const n = ++acceptN;
      const r = await app.inject({
        method: 'POST', url: '/api/invitation/accept', remoteAddress: `10.251.${(n >> 8) & 255}.${n & 255}`,
        payload: { token, name: o.name || o.email.split('@')[0], password: o.password, accept_terms: true },
      });
      assert.equal(r.statusCode, 200, `addUser(${o.email}): ${r.body}`);
      let user = r.json().user as User;
      if (!o.name) {
        await pool.query(`UPDATE users SET name = '' WHERE id = $1`, [user.id]);
        user = { ...user, name: '' };
      }
      if (o.phone !== undefined || o.notify_whatsapp !== undefined) {
        const u = await authed('PUT', `/api/users/${user.id}`, { ...(o.phone !== undefined && { phone: o.phone }), ...(o.notify_whatsapp !== undefined && { notify_whatsapp: o.notify_whatsapp }) });
        assert.equal(u.statusCode, 200, u.body);
        user = u.json();
      }
      return user;
    },
    /** Una cuenta nueva (como superadministrador) y, con `admin`, su administrador por invitación. */
    async addAccount(o: { name: string; admin?: { name?: string; email: string; password: string } }): Promise<{ id: string; admin?: User } & Record<string, any>> {
      const r = await authed('POST', '/api/accounts', { name: o.name });
      assert.equal(r.statusCode, 200, r.body);
      const acc = r.json();
      return { ...acc, admin: o.admin ? await h.addUser({ ...o.admin, account_id: acc.id, role: 'admin' }) : undefined };
    },
    /** Otro superadministrador (solo para pruebas que lo necesitan): entra por una cuenta de paso que se borra. */
    async addSuperadmin(email: string, password: string): Promise<User> {
      const step = await h.addAccount({ name: `Paso de ${email}` });
      const user = await h.addUser({ account_id: step.id, email, password, role: 'admin' });
      await pool.query(`UPDATE users SET role = 'superadmin', account_id = NULL WHERE id = $1`, [user.id]);
      await pool.query(`DELETE FROM accounts WHERE id = $1`, [step.id]);
      return { ...user, role: 'superadmin', account_id: null };
    },
    /** Adelanta el reloj: todas las tareas pendientes vencen ya, y se ejecutan. */
    async fastForward() {
      await pool.query(`UPDATE jobs SET run_at = now() - interval '1 second' WHERE status = 'pending'`);
      await service.scheduler.runDue();
      await h.idle();
    },
    /** Espera a que la cola termine todo lo pendiente (evita que una prueba contamine a la siguiente). */
    async idle(ms = 8000) { await waitFor(async () => service.queue.size === 0 && service.inbox.size === 0 && service.zernioEvents.size === 0 && inflight.n === 0 && (await pool.query("SELECT count(*)::int AS n FROM zernio_events WHERE state IN ('pending','running')")).rows[0].n===0 && (await pool.query("SELECT count(*)::int AS n FROM conversation_work WHERE state IN ('pending','running')")).rows[0].n===0 && (await pool.query("SELECT count(*)::int AS n FROM inbound_receipts WHERE state IN ('pending','running')")).rows[0].n===0, ms); },
    webhook(text: string, opts: { fromMe?: boolean; phone?: string; id?: string; timestamp?: number; instance?: string } = {}) {
      const phone = opts.phone ?? '5215511112222';
      return app.inject({
        method: 'POST',
        url: `/webhook/${h.token}`,
        payload: {
          event: 'messages.upsert',
          instance: opts.instance ?? 'palmas',
          data: {
            key: { remoteJid: `${phone}@s.whatsapp.net`, fromMe: !!opts.fromMe, id: opts.id ?? `IN-${++msgN}-${Date.now()}` },
            pushName: 'Ana', message: { conversation: text },
            messageTimestamp: opts.timestamp ?? Math.floor(Date.now() / 1000),
          },
        },
      });
    },
    /** Cuenta de pruebas + chatbot activo + canal de WhatsApp (instancia "palmas") asignado. */
    async createBot(patch: Record<string, unknown> = {}) {
      if (!h.accountId) {
        const acc = await authed('POST', '/api/accounts', { name: 'Cuenta de pruebas' });
        assert.equal(acc.statusCode, 200, acc.body);
        h.accountId = acc.json().id;
      }
      // Las pruebas existentes prueban «transferir y dejar de responder»; las de «avisar y seguir atendiendo» (el modo
      // por omisión) lo piden explícitamente con rules.handoff_mode.
      const rules = { handoff_mode: 'transfer', ...((patch.rules as Record<string, unknown>) ?? {}) };
      const r = await authed('POST', '/api/chatbots', { account_id: h.accountId, name: 'Hotel Palmas', active: true, ai: { debounce_seconds: 0.2 }, ...patch, rules });
      assert.equal(r.statusCode, 200, r.body);
      h.botId = r.json().id;
      const ch = await authed('POST', '/api/channels', { account_id: h.accountId, type: 'whatsapp', name: 'WhatsApp', chatbot_id: h.botId, config: { instance: 'palmas' } });
      assert.equal(ch.statusCode, 200, ch.body);
      h.channelId = ch.json().id;
      h.token = ch.json().webhook_token;
      return r.json();
    },
    /** Sube una foto del catálogo del chatbot de pruebas con su configuración "cuándo se envía". */
    async uploadImage(code: string, name: string, sendWhen: Record<string, unknown>, extra: Record<string, string> = {}) {
      const PNG = Buffer.from('89504E470D0A1A0A0000000D49484452000000010000000108060000001F15C4890000000D49444154789C6360000002000154A24F5D0000000049454E44AE426082', 'hex');
      const b = '----x';
      const part = (n: string, v: string) => `--${b}\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`;
      const fields = { code, name, caption: '', send_when: JSON.stringify(sendWhen), ...extra };
      const body = Buffer.concat([
        Buffer.from(Object.entries(fields).map(([k, v]) => part(k, v)).join('')),
        Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${code}.png"\r\nContent-Type: image/png\r\n\r\n`),
        PNG,
        Buffer.from(`\r\n--${b}--\r\n`),
      ]);
      const r = await app.inject({ method: 'POST', url: `/api/chatbots/${h.botId}/images`, payload: body, headers: { cookie: authed.cookie, 'content-type': `multipart/form-data; boundary=${b}` } });
      assert.equal(r.statusCode, 200, r.body);
      return r.json();
    },
    async conversationFor(phone = '5215511112222') {
      const list = (await authed('GET', `/api/conversations?chatbot_id=${h.botId}&search=${phone}`)).json();
      return list[0];
    },
  };
  return h;
}

export async function waitFor(cond: () => boolean | Promise<boolean>, ms = 4000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Tiempo de espera agotado');
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
