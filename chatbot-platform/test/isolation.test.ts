/**
 * Auditoría de aislamiento: recorre TODAS las rutas autenticadas del panel (leídas del código fuente,
 * así una ruta nueva queda cubierta sin tocar esta prueba) con usuarios de otra cuenta, y revisa
 * que ninguna respuesta exponga secretos.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, dbAvailable, pool, waitFor } from './harness.js';

const ok = await dbAvailable();
const t = (name: string, fn: () => Promise<void>) => test(name, { skip: !ok && 'PostgreSQL de pruebas no disponible' }, fn);
let h: Awaited<ReturnType<typeof createHarness>>;
type Api = Awaited<ReturnType<typeof h.loginAs>>;
let adminA: Api, agentA: Api, adminB: Api;

const MARK = 'SECRETO-B';
const B: Record<string, string> = {};

/** Lo que vale cada `${…}` en las rutas armadas con una plantilla (ver creative.ts, receivables.ts y team.ts). */
const TEMPLATE_VALUES: Record<string, string[]> = {
  base: ['/api/creative', '/api/advertising'],
  path: ['paid', 'cancel'],
  action: ['approve', 'reject', 'retire'],
};
/** Solo existen para aprobar y rechazar. */
const NOT_A_ROUTE = new Set(['/api/team/levels/:id/retire']);

/** Rutas autenticadas declaradas en src/ (método + ruta), también las de plantilla y las de fuera de src/routes. */
function routes() {
  const src = path.resolve(import.meta.dirname, '../src');
  const files = [
    ...fs.readdirSync(path.join(src, 'routes')).map((f) => path.join(src, 'routes', f)),
    ...['copilot/routes.ts', 'mcp/routes.ts', 'mcp/oauth.ts'].map((f) => path.join(src, f)),
  ];
  const out: { method: string; url: string }[] = [];
  for (const f of files) {
    const code = fs.readFileSync(f, 'utf8');
    for (const m of code.matchAll(/\bapi\.(get|post|put|patch|delete)(?:<[^(]*>)?\((['`])([^'`]+)\2/g)) {
      let urls = [m[3]];
      for (const [, name] of m[3].matchAll(/\$\{(\w+)\}/g)) {
        assert.ok(TEMPLATE_VALUES[name], `ruta con \${${name}} sin valores en la prueba (agrégalos a TEMPLATE_VALUES): ${m[3]}`);
        urls = urls.flatMap((u) => TEMPLATE_VALUES[name].map((v) => u.replace(`\${${name}}`, v)));
      }
      for (const url of urls) if (!NOT_A_ROUTE.has(url)) out.push({ method: m[1].toUpperCase(), url });
    }
  }
  return out;
}

/** Sustituye cada parámetro por el recurso equivalente de la cuenta B. */
function fillParams(url: string): string | null {
  const byPrefix: [RegExp, string][] = [
    [/^\/api\/ai-budget\/review\/:id/, 'budget_entry'],
    [/^\/api\/contact-views\/:id/, 'contact_view'],
    [/^\/api\/accounts\/:id/, 'account'],
    [/^\/api\/appointments\/:id/, 'appointment'],
    [/^\/api\/automations\/:id/, 'automation'],
    [/^\/api\/attachments\/:id/, 'attachment'],
    [/^\/api\/tasks\/:id/, 'task'],
    [/^\/api\/campaigns\/:id/, 'campaign'],
    [/^\/api\/channels\/:id/, 'channel'],
    [/^\/api\/meta\/sessions\/:id/, 'meta_session'],
    // Solo el superadministrador: la cuenta A recibe 403 con cualquier id.
    [/^\/api\/meta-publish\/sessions\/:id/, 'meta_session'],
    [/^\/api\/chatbots\/:id/, 'bot'],
    [/^\/api\/contacts\/:id/, 'contact'],
    [/^\/api\/conversations\/:cid/, 'conv'],
    [/^\/api\/images\/:iid/, 'image'],
    [/^\/api\/messages\/:mid/, 'message'],
    [/^\/api\/knowledge\/:kid/, 'knowledge'],
    [/^\/api\/sequences\/:id/, 'sequence'],
    [/^\/api\/flow-boards\/:id/, 'flow_board'],
    [/^\/api\/services\/:id/, 'service'],
    [/^\/api\/users\/:id/, 'user'],
    [/^\/api\/ai-prices\/:model/, 'model'],
    // Los planes son globales (solo el superadmin los edita): la cuenta A debe recibir 403 sea cual sea la clave.
    [/^\/api\/plans\/:key/, 'bot'],
    // El tipo de cambio de un pago lo captura solo el superadmin: la cuenta A recibe 403 con cualquier id.
    [/^\/api\/billing\/payments\/:id/, 'bot'],
    [/^\/api\/webhook-endpoints\/:id/, 'endpoint'],
    [/^\/api\/api-keys\/:id/, 'apikey'],
    [/^\/api\/wa-pools\/:id/, 'wapool'],
    [/^\/api\/brands\/:id/, 'brand'],
    [/^\/api\/pipelines\/:id/, 'pipeline'],
    [/^\/api\/pipeline-cards\/:id/, 'card'],
    [/^\/api\/price-items\/:id/, 'price_item'],
    [/^\/api\/quotes\/:id/, 'quote'],
    [/^\/api\/quote-templates\/:id/, 'quote_template'],
    [/^\/api\/quote-calculators\/:id/, 'calculator'],
    [/^\/api\/team\/:userId/, 'user'],
    // Equipo de agentes: una tarea de B no la ve ni la cancela nadie de A. Los agentes (:role) son siempre los de la
    // cuenta de quien pregunta (no hay un id de otra cuenta que probar): un nombre que no es de un agente da 400.
    [/^\/api\/team\/tasks\/:id/, 'team_task'],
    [/^\/api\/team\/agents\/:role/, 'team_role'],
    // Lecciones y propuestas de nivel de B (etapa 3): nadie de A las aprueba, rechaza ni retira.
    [/^\/api\/team\/lessons\/:id/, 'team_lesson'],
    [/^\/api\/team\/levels\/:id/, 'team_level'],
    [/^\/api\/social-accounts\/:id/, 'social'],
    [/^\/api\/ads\/connections\/:id/, 'ad_connection'],
    [/^\/api\/ads\/whatsapp\/assets\/:id/, 'ad_manual_asset'],
    [/^\/api\/ads\/whatsapp\/:id/, 'ad_whatsapp'],
    [/^\/api\/wa-templates\/:id/, 'wa_template'],
    [/^\/api\/booking-links\/:id/, 'booking_link'],
    [/^\/api\/social-comments\/:id/, 'social_comment'],
    [/^\/api\/social-reviews\/:id/, 'social_review'],
    [/^\/api\/social-publications\/:id/, 'social_publication'],
    [/^\/api\/social-campaigns\/:id/, 'social_campaign'],
    [/^\/api\/billing\/invoices\/:id/, 'cfdi'],
    [/^\/api\/invitations\/:id/, 'invitation'],
    [/^\/api\/receivables\/:id/, 'receivable'],
    [/^\/api\/receivable-plans\/:id/, 'receivable_plan'],
    [/^\/api\/contact-fields\/:id/, 'contact_field'],
    // Una sesión del admin de B: nadie de A la cierra.
    [/^\/api\/me\/sessions\/:id/, 'user_session'],
    // Un dispositivo recordado del admin de B: nadie de A lo olvida.
    [/^\/api\/me\/devices\/:id/, 'user_device'],
    [/^\/api\/alert-deliveries\/:id/, 'alert_receipt'],
    [/^\/api\/creative\/products\/:id/, 'creative_product'],
    [/^\/api\/creative\/jobs\/:id/, 'creative_job'],
    [/^\/api\/creative\/assets\/:id/, 'creative_asset'],
    [/^\/api\/creative\/ideas\/:id/, 'creative_idea'],
    [/^\/api\/advertising\/jobs\/:id/, 'advertising_job'],
    [/^\/api\/advertising\/assets\/:id/, 'advertising_asset'],
    [/^\/api\/team\/notices\/:id/, 'team_notice'],
    // Llaves de asistentes de IA y Copiloto de B (con sus conversaciones, pedidos, propuestas y archivos).
    [/^\/api\/mcp-keys\/:id/, 'mcp_key'],
    // El pedido de conexión no es de ninguna cuenta hasta que alguien lo aprueba en la suya: uno que no existe da 404.
    [/^\/api\/mcp-oauth\/requests\/:id/, 'account'],
    [/^\/api\/copilot\/threads\/:id/, 'copilot_thread'],
    [/^\/api\/copilot\/turns\/:id/, 'copilot_turn'],
    [/^\/api\/copilot\/actions\/:id/, 'copilot_action'],
    [/^\/api\/copilot\/files\/:id/, 'copilot_file'],
    // Solo el superadmin: la cuenta A debe recibir 403.
    [/^\/api\/system\/zernio\/tenants\/:id/, 'account'],
    [/^\/api\/system\/zernio\/webhook-logs\/:id/, 'bot'],
  ];
  const hit = byPrefix.find(([re]) => re.test(url));
  if (!hit) return null;
  return url
    .replace(/:(id|cid|iid|kid|model|key|mid|userId|role)\b/, B[hit[1]])
    .replace(':session', 'sesion-b')
    .replace(':photoId', B.creative_photo).replace(':sid', B.sequence).replace(':receipt','1').replace(':format', 'pdf');
}

/** Lo que nunca debe aparecer en una respuesta del panel. */
const FORBIDDEN = [/password_hash/, /key_hash/, /refresh_token/, /token_hash/, /access_token_enc/, /"qr_code"/, /"pairing_code"/, /llave-global-de-pruebas/, /TG-SECRETO-123/, /APP-SECRETO-456/, /PAGE-SECRETO-789/];

/** Lo de B que vive fuera de src/routes (Copiloto y llaves de asistentes de IA) y lo de rutas armadas con plantilla. */
async function seedAssistants() {
  const insert = async (sql: string, params: unknown[]) => String((await pool.query(`${sql} RETURNING id`, params)).rows[0].id);
  const ownerB = (await pool.query(`SELECT id FROM users WHERE email = 'admin@b.mx'`)).rows[0].id;
  // Encendido en las dos cuentas: así A llega hasta la revisión de la cuenta y no se queda en «no está activado».
  await pool.query('UPDATE accounts SET copilot_enabled = true');
  B.copilot_thread = await insert(`INSERT INTO copilot_threads (account_id, user_id, title) VALUES ($1, $2, $3)`, [B.account, ownerB, `Plática ${MARK}`]);
  B.copilot_turn = await insert(`INSERT INTO copilot_turns (thread_id, account_id, user_id, status) VALUES ($1, $2, $3, 'done')`, [B.copilot_thread, B.account, ownerB]);
  B.copilot_action = await insert(
    `INSERT INTO copilot_actions (thread_id, turn_id, account_id, user_id, tool, risk, status, title) VALUES ($1, $2, $3, $4, 'crear_etiqueta', 'confirm', 'proposed', $5)`,
    [B.copilot_thread, B.copilot_turn, B.account, ownerB, `Propuesta ${MARK}`]);
  B.copilot_file = await insert(
    `INSERT INTO copilot_files (account_id, thread_id, user_id, name, mime, kind, size_bytes, sha256, file_path, expires_at) VALUES ($1, $2, $3, $4, 'text/csv', 'document', 4, 'x', $5, now() + interval '1 day')`,
    [B.account, B.copilot_thread, ownerB, `lista-${MARK}.csv`, `${B.account}/copiloto.csv`]);
  B.mcp_key = await insert(
    `INSERT INTO mcp_keys (user_id, account_id, name, prefix, key_hash, areas, expires_at) VALUES ($1, $2, $3, 'rr_b', 'huella-b', ARRAY['inicio'], now() + interval '7 days')`,
    [ownerB, B.account, `Asistente ${MARK}`]);
  B.team_notice = await insert(`INSERT INTO seller_notices (account_id, from_role, kind, text) VALUES ($1, 'calidad_chats', 'regla', $2)`, [B.account, `Aviso al Vendedor ${MARK}`]);
  B.creative_idea = await insert(`INSERT INTO creative_ideas (account_id, job_id, position, title, brief) VALUES ($1, $2, 0, $3, 'Una idea')`, [B.account, B.creative_job, `Idea ${MARK}`]);
  B.advertising_job = await insert(`INSERT INTO creative_jobs (account_id, product_id, kind, status, idempotency_key, settled_at) VALUES ($1, $2, 'anuncios', 'done', 'llave-de-b-0002', now())`, [B.account, B.creative_product]);
  B.advertising_asset = await insert(
    `INSERT INTO creative_assets (account_id, job_id, product_id, kind, motor_output_id, file_path, sha256, bytes, meta) VALUES ($1, $2, $3, 'image', 'out-b-2', 'b/anuncio.png', $4, 10, $5)`,
    [B.account, B.advertising_job, B.creative_product, 'd'.repeat(64), JSON.stringify({ copy: { headline: `Anuncio ${MARK}` } })]);
}

before(async () => {
  if (!ok) return;
  h = await createHarness();
  h.setScript(() => ({ messages: ['Hola'] }));
  for (const [name, email] of [['Cuenta A', 'admin@a.mx'], [`Cuenta ${MARK}`, 'admin@b.mx']]) {
    const r = await h.addAccount({ name, admin: { name: 'Admin', email, password: 'Pz-144-Qx-344-Kv' } });
    if (email === 'admin@b.mx') B.account = r.id;
  }
  adminA = await h.loginAs('admin@a.mx', 'Pz-144-Qx-344-Kv');
  adminB = await h.loginAs('admin@b.mx', 'Pz-144-Qx-344-Kv');
  await h.addUser({ account_id: (await adminA('GET', '/api/me')).json().user.account_id, email: 'agente@a.mx', name: 'Agente', password: 'Pz-144-Qx-344-Kv', role: 'agent' });
  agentA = await h.loginAs('agente@a.mx', 'Pz-144-Qx-344-Kv');

  // Recursos de la cuenta B (con un marcador para detectar fugas).
  const ok200 = async (p: Promise<any>) => { const r = await p; assert.ok(r.statusCode < 300, r.body); return r.json(); };
  B.bot = (await ok200(adminB('POST', '/api/chatbots', { name: `Bot ${MARK}`, active: true, ai: { debounce_seconds: 0.1 } }))).id;
  B.knowledge = (await ok200(adminB('POST', `/api/chatbots/${B.bot}/knowledge`, { title: `Precios ${MARK}`, content: `Dato ${MARK}: $999` }))).id;
  const att = await pool.query(`INSERT INTO attachments (account_id, name, mime, kind, size_bytes, file_path) VALUES ($1, $2, 'application/pdf', 'document', 10, 'b.pdf') RETURNING id`, [B.account, `Archivo ${MARK}.pdf`]);
  B.attachment = att.rows[0].id;
  const img = await pool.query(`INSERT INTO images (chatbot_id, code, name, file_path, mime_type) VALUES ($1, 'foto_b', $2, 'x.jpg', 'image/jpeg') RETURNING id`, [B.bot, `Foto ${MARK}`]);
  B.image = img.rows[0].id;
  const wa = await ok200(adminB('POST', '/api/channels', { type: 'whatsapp', name: `WA ${MARK}`, chatbot_id: B.bot }));
  B.channel = wa.id;
  await ok200(adminB('POST', '/api/channels', { type: 'telegram', name: 'TG B', config: { bot_token: 'TG-SECRETO-123' } }));
  await ok200(adminB('POST', '/api/channels', { type: 'messenger', name: 'FB B', config: { app_secret: 'APP-SECRETO-456', page_access_token: 'PAGE-SECRETO-789' } }));
  await pool.query(`UPDATE channels SET qr_code = 'data:image/png;base64,QRSECRETO', pairing_code = 'PAIRSECR' WHERE id = $1`, [B.channel]);
  h.token = wa.webhook_token;
  await h.webhook('hola', { instance: wa.config.instance, phone: '5215599990000' });
  await waitFor(async () => (await adminB('GET', '/api/conversations')).json().length === 1);
  const conv = (await adminB('GET', '/api/conversations')).json()[0];
  B.conv = conv.id;
  B.contact = conv.contact_id;
  const task = await pool.query(`INSERT INTO contact_tasks (account_id, contact_id, kind, body) VALUES ($1, $2, 'nota', $3) RETURNING id`, [B.account, B.contact, `Nota ${MARK}`]);
  B.task = task.rows[0].id;
  B.budget_entry = (await pool.query("INSERT INTO ai_spend(account_id,kind,models,state,cost_source) VALUES($1,'decision',ARRAY['privado'],'unknown','unknown') RETURNING id",[B.account])).rows[0].id;
  B.contact_view = (await ok200(adminB('POST','/api/contact-views',{name:`Vista ${MARK}`,filters:{view:'pending'}}))).id;
  // Una foto del cliente de la cuenta B con su archivo real: si A la alcanzara, la descarga respondería 200 y la fuga se vería.
  const photo = await pool.query(
    `INSERT INTO messages (conversation_id, direction, sender, type, content, external_message_id, processed, status, meta)
     VALUES ($1, 'in', 'customer', 'image', $2, 'FOTO-B', true, 'ok', '{}') RETURNING id`,
    [conv.id, `Foto ${MARK}`],
  );
  B.message = String(photo.rows[0].id);
  fs.mkdirSync(path.join(process.env.UPLOADS_DIR as string, 'inbound', B.account), { recursive: true });
  fs.writeFileSync(path.join(process.env.UPLOADS_DIR as string, 'inbound', B.account, 'foto-b.png'), `PNG-${MARK}`);
  await pool.query(
    `INSERT INTO message_media (message_id, kind, mime, file_name, size_bytes, sha256, file_path) VALUES ($1, 'image', 'image/png', 'foto.png', $2, $3, $4)`,
    [B.message, Buffer.byteLength(`PNG-${MARK}`), '0'.repeat(64), `inbound/${B.account}/foto-b.png`],
  );
  B.automation = (await ok200(adminB('POST', '/api/automations', { name: `Regla ${MARK}`, trigger: { type: 'new_contact' }, actions: [{ type: 'add_tag', tag: 'b' }] }))).id;
  B.sequence = (await ok200(adminB('POST', '/api/sequences', { name: `Secuencia ${MARK}`, steps: [{ delay_value: 1, delay_unit: 'days', text: 'hola' }] }))).id;
  B.flow_board = (await ok200(adminB('POST', '/api/flow-boards', { name: `Lienzo ${MARK}`, board: { nodes: [{ id: 't1', type: 'trigger', x: 0, y: 0, data: { trigger: null } }, { id: 'm1', type: 'message', x: 0, y: 200, data: { text: `hola ${MARK}` } }], edges: [{ id: 'e1', from: 't1', port: 'out', to: 'm1' }] } }))).id;
  B.campaign = (await ok200(adminB('POST', '/api/campaigns', { name: `Campaña ${MARK}`, channel_id: B.channel, message: 'promo' }))).id;
  B.service = (await ok200(adminB('POST', '/api/services', { name: `Servicio ${MARK}`, duration_minutes: 30 }))).id;
  const slot = (await adminB('GET', `/api/services/${B.service}/slots`)).json()[0];
  B.appointment = (await ok200(adminB('POST', '/api/appointments', { service_id: B.service, slot: slot.key, customer_name: `Cliente ${MARK}`, notify_customer: false }))).id;
  B.user = (await h.addUser({ account_id: B.account, email: 'agente@b.mx', name: `Agente ${MARK}`, password: 'Pz-144-Qx-344-Kv', role: 'agent' })).id;
  B.endpoint = (await ok200(adminB('POST', '/api/webhook-endpoints', { url: 'https://example.com/hook', description: `Hook ${MARK}` }))).id;
  B.apikey = (await ok200(adminB('POST', '/api/api-keys', { name: `Llave ${MARK}` }))).id;
  // Sesión de «Conectar con Facebook» de B, con una página y su token: A no la ve ni la aplica.
  B.meta_session = (await pool.query(`INSERT INTO meta_connect_sessions (account_id, pages, expires_at) VALUES ($1, $2, now() + interval '30 minutes') RETURNING id`,
    [B.account, JSON.stringify([{ id: 'PAGEB', name: `Página ${MARK}`, picture: '', access_token: `tok-${MARK}`, instagram: null }])])).rows[0].id;
  B.wapool = (await pool.query(`INSERT INTO wa_pools (account_id, name, token) VALUES ($1, $2, 'tok-b-aislamiento') RETURNING id`, [B.account, `Grupo ${MARK}`])).rows[0].id;
  B.brand = (await pool.query(`INSERT INTO brands (name) VALUES ('Marca B') RETURNING id`)).rows[0].id;
  B.model = 'gpt-4.1-mini';
  B.pipeline = (await ok200(adminB('POST', '/api/pipelines', { name: `Pipeline ${MARK}`, stages: [{ name: 'Nuevo' }, { name: 'Ganado', kind: 'won' }] }))).id;
  B.social = (await pool.query(`INSERT INTO social_accounts (account_id, zernio_account_id, profile_id, platform, username, display_name) VALUES ($1, 'acc_b_aislamiento', 'prof_b', 'linkedin', 'b', $2) RETURNING id`, [B.account, `Red ${MARK}`])).rows[0].id;
  B.ad_connection = (await pool.query(`INSERT INTO ad_connections (account_id, zernio_account_id, profile_id, network, platform, display_name) VALUES ($1, 'ads_b_aislamiento', 'prof_b', 'google', 'googleads', $2) RETURNING id`, [B.account, `Anuncios ${MARK}`])).rows[0].id;
  B.ad_whatsapp = (await pool.query(`INSERT INTO ad_whatsapp_drafts (account_id, connection_id, ad_account_id, name, body, daily_budget, currency) VALUES ($1, $2, 'act_b', $3, 'Escríbenos', 100, 'MXN') RETURNING id`, [B.account, B.ad_connection, `Anuncio ${MARK}`])).rows[0].id;
  B.wa_template = (await pool.query(`INSERT INTO wa_templates (account_id, social_account_id, name, language, status, components) VALUES ($1, $2, 'aviso_b', 'es_MX', 'APPROVED', $3) RETURNING id`, [B.account, B.social, JSON.stringify([{ type: 'BODY', text: `Hola ${MARK}` }])])).rows[0].id;
  const postB = (await pool.query(`INSERT INTO social_posts (account_id, social_account_id, platform_post_id, caption) VALUES ($1, $2, 'post_b', $3) RETURNING id`, [B.account, B.social, `Post ${MARK}`])).rows[0].id;
  B.social_comment = (await pool.query(`INSERT INTO social_comments (account_id, social_account_id, post_id, platform, platform_post_id, comment_id, text) VALUES ($1, $2, $3, 'linkedin', 'post_b', 'cb1', $4) RETURNING id`, [B.account, B.social, postB, `Comentario ${MARK}`])).rows[0].id;
  B.social_review = (await pool.query(`INSERT INTO social_reviews (account_id, social_account_id, platform, review_id, rating, text) VALUES ($1, $2, 'googlebusiness', 'rb1', 5, $3) RETURNING id`, [B.account, B.social, `Reseña ${MARK}`])).rows[0].id;
  B.social_campaign = (await pool.query(`INSERT INTO social_campaigns (account_id, name, goal, starts_on, ends_on) VALUES ($1, $2, 'Vender', '2027-01-01', '2027-01-10') RETURNING id`, [B.account, `Campaña ${MARK}`])).rows[0].id;
  B.social_publication = (await pool.query(`INSERT INTO social_publications (account_id, text, status) VALUES ($1, $2, 'borrador') RETURNING id`, [B.account, `Publicación ${MARK}`])).rows[0].id;
  await pool.query(`INSERT INTO social_publication_targets (publication_id, account_id, social_account_id, zernio_account_id, platform, username) VALUES ($1, $2, $3, 'acc_b_aislamiento', 'linkedin', $4)`, [B.social_publication, B.account, B.social, `b_${MARK}`]);
  await pool.query(`INSERT INTO social_account_stats (social_account_id, account_id, day, followers, impressions) VALUES ($1, $2, current_date - 1, 4321, 98765)`, [B.social, B.account]);
  B.cfdi = (await pool.query(`INSERT INTO cfdi_invoices (kind, account_id, status, provider_invoice_id, sat_uuid, receiver) VALUES ('payment', $1, 'issued', 'fac_b', 'UUID-B', $2) RETURNING id`, [B.account, JSON.stringify({ legal_name: `Receptor ${MARK}` })])).rows[0].id;
  B.invitation = (await pool.query(`INSERT INTO account_invitations (account_id, email, name, role, token_hash, expires_at) VALUES ($1, 'invitada@b.mx', $2, 'agent', 'hash-b-aislamiento', now() + interval '7 days') RETURNING id`, [B.account, `Invitada ${MARK}`])).rows[0].id;
  B.booking_link = (await pool.query(`INSERT INTO booking_links (account_id, token, name) VALUES ($1, 'tok-b-reservas', $2) RETURNING id`, [B.account, `Reservas ${MARK}`])).rows[0].id;
  B.card = String((await pool.query(`INSERT INTO pipeline_cards (account_id, pipeline_id, conversation_id, stage_id) VALUES ($1, $2, $3, 'nuevo') RETURNING id`, [B.account, B.pipeline, B.conv])).rows[0].id);
  B.price_item = (await ok200(adminB('POST', '/api/price-items', { code: 'B1', name: `Concepto ${MARK}`, price_mode: 'exact', price_min: 99900 }))).id;
  // Contenido (motor creativo) de B: producto con foto, trabajo y pieza.
  B.creative_photo = '0b0b0b0b-0000-4000-8000-00000000000b';
  B.creative_product = (await pool.query(`INSERT INTO creative_products (account_id, title, photos) VALUES ($1, $2, $3) RETURNING id`, [B.account, `Producto ${MARK}`, JSON.stringify([{ id: B.creative_photo, name: '01-b.jpg', file_path: 'b/foto.jpg', sha256: 'a'.repeat(64), mime: 'image/jpeg', size: 10 }])])).rows[0].id;
  B.creative_job = (await pool.query(`INSERT INTO creative_jobs (account_id, product_id, kind, status, idempotency_key, settled_at) VALUES ($1, $2, 'imagenes', 'done', 'llave-de-b-0001', now()) RETURNING id`, [B.account, B.creative_product])).rows[0].id;
  B.creative_asset = (await pool.query(`INSERT INTO creative_assets (account_id, job_id, product_id, kind, motor_output_id, file_path, sha256, bytes, meta) VALUES ($1, $2, $3, 'image', 'out-b', 'b/pieza.png', $4, 10, $5) RETURNING id`, [B.account, B.creative_job, B.creative_product, 'b'.repeat(64), JSON.stringify({ copy: { headline: `Pieza ${MARK}` } })])).rows[0].id;
  B.ad_manual_asset = (await pool.query(`INSERT INTO creative_assets (account_id, job_id, kind, platform, format, motor_output_id, file_path, sha256, bytes, meta) VALUES ($1, NULL, 'image', 'manual', 'png', 'manual-b', 'b/manual.png', $2, 10, $3) RETURNING id`, [B.account, 'c'.repeat(64), JSON.stringify({ original_name: `manual-${MARK}.png`, source: 'manual' })])).rows[0].id;
  B.calculator = (await ok200(adminB('POST', '/api/quote-calculators', { name: `Calculadora ${MARK}`, definition: { inputs: [{ key: 'n', label: 'Cantidad', type: 'number' }], lines: [{ family: 'x', qty: 'n' }] } }))).id;
  const { createQuote, insertTemplate } = await import('../src/store/quotes.js');
  const { exampleTemplate } = await import('../src/quotes/template.js');
  const { attachmentAbsolutePath } = await import('../src/attachments.js');
  const tplPath = `${B.account}/quote-templates/b.docx`;
  fs.mkdirSync(path.dirname(attachmentAbsolutePath(tplPath)), { recursive: true });
  fs.writeFileSync(attachmentAbsolutePath(tplPath), exampleTemplate());
  B.quote_template = (await insertTemplate({ id: crypto.randomUUID(), accountId: B.account, name: `Formato ${MARK}`, filePath: tplPath, sha256: 'x', size: 1, placeholders: [], createdBy: null })).id;
  B.quote = (await createQuote({ accountId: B.account, kind: 'approximate', status: 'sent', source: 'panel', today: '2026-10-20', notes: `Nota ${MARK}`,
    lines: [{ name: `Concepto ${MARK}`, qty: 1, price_mode: 'exact', price_min: 99900, price_max: null, iva_mode: 'plus' }] })).id;
  const due = new Date(Date.now() + 10 * 86400_000).toISOString().slice(0, 10);
  const rec = await adminB('POST', '/api/receivables', { contact_id: B.contact, concept: `Cobro ${MARK}`, amount_cents: 12300, due_date: due });
  assert.equal(rec.statusCode, 201, rec.body);
  B.receivable = rec.json().receivable.id;
  const plan = await adminB('POST', '/api/receivable-plans', { contact_id: B.contact, concept: `Plan ${MARK}`, amount_cents: 45600, frequency: 'monthly', day: 5, starts_on: due });
  assert.equal(plan.statusCode, 201, plan.body);
  B.receivable_plan = plan.json().plan.id;
  const cf = await adminB('POST', '/api/contact-fields', { label: `Campo ${MARK}`, key: 'campo_b', type: 'text' });
  assert.equal(cf.statusCode, 201, cf.body);
  B.contact_field = cf.json().id;
  B.alert_receipt = (await pool.query(
    `INSERT INTO alert_receipts (account_id, alert_key, channel, destination, payload, status, last_error)
     VALUES ((SELECT account_id FROM users WHERE email = 'admin@b.mx'), gen_random_uuid(), 'email', 'equipo@b.mx', $1, 'failed', 'falla') RETURNING id`,
    [{ title: `Aviso ${MARK}`, body: MARK }])).rows[0].id;
  B.user_device = (await pool.query(
    `INSERT INTO user_devices (user_id, device_hash, trust_hash, trusted_until) VALUES ((SELECT id FROM users WHERE email = 'admin@b.mx'), 'disp-b', 'confianza-b', now() + interval '30 days') RETURNING id`)).rows[0].id;
  B.team_task = (await pool.query(
    `INSERT INTO team_tasks (account_id, kind, from_agent, to_agent, title, payload) VALUES ($1, 'objetivo', 'owner', 'jefe', $2, $3) RETURNING id`,
    [B.account, `Meta ${MARK}`, JSON.stringify({ objetivo: MARK })])).rows[0].id;
  B.team_role = B.account;
  await pool.query(`INSERT INTO team_memory (account_id, role, note) VALUES ($1, 'jefe', $2)`, [B.account, `Nota ${MARK}`]);
  // Gasto del equipo de B (lo que muestra «Gasto de IA del equipo»): no debe aparecer en ninguna lectura de A.
  await pool.query(`INSERT INTO team_runs (account_id, role, trigger, status, cost_usd, summary) VALUES ($1, 'jefe', 'manual', 'ok', 1.2345, $2)`, [B.account, `Turno ${MARK}`]);
  // Una venta de B anotada por su Vendedor (con su anuncio) y lo que espera su resumen diario: A no los ve ni los manda.
  B.team_sale = (await pool.query(
    `INSERT INTO team_sales (account_id, card_id, conversation_id, value, currency, won_at, platform_ad_id, draft_id, ad_name) VALUES ($1, $2, $3, 999, 'MXN', now(), 'pad_b', $4, $5) RETURNING id`,
    [B.account, B.card, B.conv, B.ad_whatsapp, `Venta ${MARK}`])).rows[0].id;
  // Calificación del equipo de B (decisiones medidas, pruebas y foto del día): A no las ve.
  await pool.query(
    `INSERT INTO team_decisions (account_id, role, source, source_id, kind, summary, made_at, outcome, measured_at, measured_by, rule)
     VALUES ($1, 'jefe', 'tarea', 'aislamiento-b', 'plan', $2, now(), 'acierto', now(), 'regla', 'aislamiento')`,
    [B.account, `Decisión ${MARK}`]);
  await pool.query(`INSERT INTO team_evals (account_id, role, reason, status, error) VALUES ($1, 'jefe', 'dueno', 'error', $2)`, [B.account, `Prueba ${MARK}`]);
  await pool.query(`INSERT INTO team_scores (account_id, role, day, aciertos, errores, rate) VALUES ($1, 'jefe', current_date, 987, 1, 99.9)`, [B.account]);
  // Lecciones y niveles del equipo de B: una activa, una propuesta y una propuesta de nivel con su historial.
  B.team_lesson = (await pool.query(
    `INSERT INTO team_lessons (account_id, role, text, basis_kind, evidence, status, decided_at, activated_at) VALUES ($1, 'jefe', $2, 'propuesta', '{"decisiones": []}', 'activa', now(), now()) RETURNING id`,
    [B.account, `Lección activa ${MARK}`])).rows[0].id;
  B.team_lesson_pending = (await pool.query(
    `INSERT INTO team_lessons (account_id, role, text, basis_kind, evidence) VALUES ($1, 'jefe', $2, 'propuesta', '{"decisiones": []}') RETURNING id`,
    [B.account, `Lección propuesta ${MARK}`])).rows[0].id;
  await pool.query(`INSERT INTO team_agents (account_id, role, autonomy) VALUES ($1, 'jefe', 'read') ON CONFLICT (account_id, role) DO UPDATE SET autonomy = 'read'`, [B.account]);
  B.team_level = (await pool.query(
    `INSERT INTO team_level_proposals (account_id, role, from_autonomy, to_autonomy, evidence) VALUES ($1, 'jefe', 'read', 'approve', '{"porcentaje": 99.9}') RETURNING id`,
    [B.account])).rows[0].id;
  await pool.query(`INSERT INTO team_level_history (account_id, role, from_autonomy, to_autonomy, changed_by, reason) VALUES ($1, 'jefe', 'approve', 'read', 'sistema', $2)`, [B.account, `Bajó ${MARK}`]);
  B.team_digest = (await pool.query(
    `INSERT INTO team_digest_items (account_id, kind, source, title, body, link) VALUES ($1, 'campana_lista', 'campana', $2, $3, '#/equipo?aprobar=1') RETURNING id`,
    [B.account, `Campaña ${MARK}`, `Resumen ${MARK}`])).rows[0].id;
  await seedAssistants();
  B.user_session = (await pool.query(`SELECT s.id FROM user_sessions s JOIN users u ON u.id = s.user_id WHERE u.email = 'admin@b.mx' AND s.revoked_at IS NULL ORDER BY s.created_at DESC LIMIT 1`)).rows[0].id;
  await h.idle();
});
after(async () => {
  if (h) await h.app.close();
  await pool.end();
});

t('todas las rutas con :id de la cuenta B: el admin y el agente de A reciben 403/404 y nada de B', async () => {
  const all = routes();
  assert.ok(all.length >= 90, `se encontraron ${all.length} rutas`);
  const checked: string[] = [];
  for (const r of all.filter((x) => x.url.includes(':'))) {
    const url = fillParams(r.url);
    assert.ok(url, `ruta sin mapear en la prueba (agrégala a fillParams): ${r.method} ${r.url}`);
    for (const [who, api] of [['admin A', adminA], ['agente A', agentA]] as const) {
      const res = await api(r.method, url!, r.method === 'GET' || r.method === 'DELETE' ? undefined : {});
      const where = `${who} → ${r.method} ${r.url}`;
      assert.ok([400, 403, 404].includes(res.statusCode), `${where} respondió ${res.statusCode}: ${res.body.slice(0, 200)}`);
      assert.ok(!res.body.includes(MARK), `${where} filtró datos de B`);
    }
    checked.push(`${r.method} ${r.url}`);
  }
  assert.ok(checked.length >= 55, `${checked.length} rutas con parámetros revisadas`);

  // Nada de B se modificó ni se borró.
  const bot = (await adminB('GET', `/api/chatbots/${B.bot}`)).json();
  assert.equal(bot.name, `Bot ${MARK}`);
  assert.equal((await adminB('GET', '/api/automations')).json().length, 1);
  assert.equal((await adminB('GET', '/api/sequences')).json().length, 1);
  assert.equal((await adminB('GET', `/api/flow-boards/${B.flow_board}`)).json().revision, 0, 'nadie de A guardó ni publicó el lienzo de B');
  assert.equal((await adminB('GET', `/api/appointments`)).json().find((a: any) => a.id === B.appointment).status, 'confirmed');
  assert.equal((await adminB('GET', '/api/users')).json().length, 2);
  assert.equal((await adminB('GET','/api/contact-views')).json().length,1);
  assert.equal((await pool.query('SELECT state FROM ai_spend WHERE id=$1',[B.budget_entry])).rows[0].state,'unknown');
  assert.equal((await adminB('GET', `/api/conversations/${B.conv}`)).json().conversation.status, 'bot');
  assert.equal((await pool.query('SELECT trust_hash FROM user_devices WHERE id = $1', [B.user_device])).rows[0].trust_hash, 'confianza-b', 'nadie de A olvidó su dispositivo');
  assert.equal((await pool.query('SELECT status FROM team_tasks WHERE id = $1', [B.team_task])).rows[0].status, 'open', 'nadie de A canceló la tarea del equipo de B');
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM team_memory WHERE account_id = $1`, [B.account])).rows[0].n, 1, 'nadie de A borró la memoria del equipo de B');
  for (const url of ['/api/team/agents/jefe/notes', `/api/team/agents/jefe/notes?account_id=${B.account}`, `/api/team?account_id=${B.account}`,
    '/api/team/agents/jefe/decisions', `/api/team/agents/jefe/decisions?account_id=${B.account}`]) {
    const res = await adminA('GET', url);
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(!res.body.includes(MARK), `admin A → GET ${url} filtró el equipo de B`);
  }
  // Lo de B sigue igual: su venta anotada y su resumen sin mandar (nadie de A lo mandó ni lo vació).
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM team_sales WHERE account_id = $1 AND id = $2`, [B.account, B.team_sale])).rows[0].n, 1);
  assert.equal((await pool.query(`SELECT sent_at FROM team_digest_items WHERE id = $1`, [B.team_digest])).rows[0].sent_at, null);
  // Control: B sí ve lo que espera su resumen (la prueba de arriba no pasa solo porque el panel no lo muestre).
  const own = await adminB('GET', '/api/team');
  assert.equal(own.statusCode, 200, own.body);
  assert.ok(own.json().approvals.queued.some((q: any) => q.title === `Campaña ${MARK}`), 'B ve su campaña en cola');
  // Control: B ve sus decisiones medidas y su prueba (A no las vio porque son de B, no porque la ruta no las muestre).
  const decisionsB = await adminB('GET', '/api/team/agents/jefe/decisions');
  assert.equal(decisionsB.statusCode, 200, decisionsB.body);
  assert.deepEqual(decisionsB.json().decisions.map((d: any) => d.summary), [`Decisión ${MARK}`]);
  assert.equal(own.json().agents.find((a: any) => a.role === 'jefe').evals.last.status, 'error');
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM team_decisions WHERE account_id = $1`, [B.account])).rows[0].n, 1, 'nadie de A midió ni borró las decisiones de B');
  // Lecciones y niveles de B: siguen igual (nadie de A aprobó, rechazó ni retiró) y solo B los ve en su panel.
  const lessonStatus = async (id: string) => (await pool.query(`SELECT status FROM team_lessons WHERE id = $1`, [id])).rows[0].status;
  assert.equal(await lessonStatus(B.team_lesson), 'activa', 'nadie de A retiró la lección de B');
  assert.equal(await lessonStatus(B.team_lesson_pending), 'propuesta', 'nadie de A aprobó ni rechazó la lección de B');
  assert.equal((await pool.query(`SELECT status FROM team_level_proposals WHERE id = $1`, [B.team_level])).rows[0].status, 'propuesta', 'nadie de A decidió el nivel de B');
  assert.equal((await pool.query(`SELECT autonomy FROM team_agents WHERE account_id = $1 AND role = 'jefe'`, [B.account])).rows[0].autonomy, 'read', 'nadie de A subió al Jefe de B');
  for (const action of ['approve', 'reject', 'retire']) {
    const res = await adminA('POST', `/api/team/lessons/${B.team_lesson_pending}/${action}`, { account_id: B.account });
    assert.ok([403, 404].includes(res.statusCode), `admin A → ${action} lección de B con ?account_id: ${res.statusCode}`);
  }
  const jefeB = own.json().agents.find((a: any) => a.role === 'jefe');
  assert.deepEqual(jefeB.lessons.active.map((l: any) => l.text), [`Lección activa ${MARK}`]);
  assert.deepEqual(jefeB.lessons.proposed.map((l: any) => l.text), [`Lección propuesta ${MARK}`]);
  assert.equal(jefeB.level.pending.id, B.team_level);
  assert.equal(jefeB.level.history[0].reason, `Bajó ${MARK}`);
});

t('con un cuerpo válido tampoco: lo que se valida antes de la cuenta responde 403/404 a A', async () => {
  // Con el cuerpo vacío estas rutas responden 400 antes de mirar de quién es el recurso: aquí llevan datos buenos.
  const valid: [string, string, Record<string, unknown>][] = [
    ['PUT', `/api/ads/whatsapp/${B.ad_whatsapp}`, { connection_id: B.ad_connection, ad_account_id: 'act_b', name: 'x', headline: 'x', body: 'x', daily_budget: 10 }],
    ['POST', `/api/ads/whatsapp/${B.ad_whatsapp}/launch`, { confirm_budget: 100 }],
    ['POST', `/api/ads/whatsapp/${B.ad_whatsapp}/resolve`, { published: false }],
    ['PATCH', `/api/creative/ideas/${B.creative_idea}`, { status: 'saved' }],
    ['POST', `/api/social-campaigns/${B.social_campaign}/posts/${B.social_publication}/confirm`, {}],
    ['POST', `/api/social-comments/${B.social_comment}/reply`, { text: 'hola' }],
    ['POST', `/api/social-comments/${B.social_comment}/private-reply`, { text: 'hola' }],
    ['POST', `/api/social-reviews/${B.social_review}/reply`, { text: 'hola' }],
    ['PUT', `/api/social-publications/${B.social_publication}`, { text: 'cambiada', targets: [{ social_account_id: B.social }] }],
    ['PUT', `/api/social-accounts/${B.social}`, { chatbot_id: B.bot }],
    ['POST', `/api/social-accounts/${B.social}/whatsapp-pin`, { pin: '123456' }],
  ];
  for (const [method, url, body] of valid) {
    for (const [who, api] of [['admin A', adminA], ['agente A', agentA]] as const) {
      const res = await api(method, url, body);
      assert.ok([403, 404].includes(res.statusCode), `${who} → ${method} ${url} respondió ${res.statusCode}: ${res.body.slice(0, 300)}`);
      assert.ok(!res.body.includes(MARK), `${who} → ${method} ${url} filtró datos de B`);
    }
  }
  assert.equal((await pool.query('SELECT text FROM social_publications WHERE id = $1', [B.social_publication])).rows[0].text, `Publicación ${MARK}`);
});

t('el Copiloto, las llaves de asistentes y lo armado con plantilla de B siguen intactos, y B sí los ve', async () => {
  const value = async (sql: string, id: string) => Object.values((await pool.query(sql, [id])).rows[0] ?? {})[0];
  assert.equal(await value('SELECT title FROM copilot_threads WHERE id = $1', B.copilot_thread), `Plática ${MARK}`, 'nadie de A renombró ni borró la plática');
  assert.equal(await value('SELECT status FROM copilot_actions WHERE id = $1', B.copilot_action), 'proposed', 'nadie de A confirmó ni rechazó la propuesta');
  assert.ok(await value('SELECT id FROM copilot_files WHERE id = $1', B.copilot_file), 'nadie de A borró el archivo');
  assert.equal(await value('SELECT revoked_at FROM mcp_keys WHERE id = $1', B.mcp_key), null, 'nadie de A revocó la llave');
  assert.equal(await value('SELECT status FROM seller_notices WHERE id = $1', B.team_notice), 'propuesto');
  assert.equal(await value('SELECT status FROM creative_ideas WHERE id = $1', B.creative_idea), 'new');
  // Control: las rutas existen y B las alcanza (lo de arriba no pasa solo porque respondan 404 a todos).
  for (const url of [`/api/copilot/threads/${B.copilot_thread}`, '/api/copilot/threads', '/api/mcp-keys', '/api/creative/ideas', '/api/advertising/assets']) {
    const res = await adminB('GET', url);
    assert.equal(res.statusCode, 200, `${url}: ${res.body.slice(0, 200)}`);
    assert.ok(res.body.includes(MARK), `B ve lo suyo en ${url}`);
  }
});

t('listados y rutas sin parámetros: A nunca ve datos de B (aunque pida ?account_id=B)', async () => {
  for (const r of routes().filter((x) => x.method === 'GET' && !x.url.includes(':'))) {
    for (const [who, api] of [['admin A', adminA], ['agente A', agentA]] as const) {
      for (const qs of ['', `?account_id=${B.account}`]) {
        const res = await api('GET', `${r.url}${qs}`);
        assert.ok(!res.body.includes(MARK), `${who} → GET ${r.url}${qs} filtró datos de B`);
      }
    }
  }
});

t('ninguna respuesta del panel expone secretos (ni a la propia cuenta ni al superadmin)', async () => {
  const gets = routes().filter((x) => x.method === 'GET');
  for (const [who, api] of [['admin B', adminB], ['superadmin', h.authed]] as const) {
    for (const r of gets) {
      const url = r.url.includes(':') ? fillParams(r.url) : `${r.url}${who === 'superadmin' ? `?account_id=${B.account}` : ''}`;
      if (!url || url.endsWith('/file')) continue;
      const res = await api('GET', url);
      for (const re of FORBIDDEN) assert.ok(!re.test(res.body), `${who} → GET ${r.url} expone ${re}`);
    }
  }
});

t('el agente no puede usar rutas de administración de su propia cuenta', async () => {
  const adminOnly = [
    ['POST', '/api/chatbots', { name: 'x' }],
    ['POST', '/api/channels', { type: 'webchat', name: 'x' }],
    ['POST', '/api/invitations', { email: 'x@a.mx', name: 'x', role: 'admin' }],
    ['PUT', '/api/settings', { timezone: 'America/Bogota' }],
    ['POST', '/api/automations', { name: 'x', trigger: { type: 'new_contact' }, actions: [] }],
    ['POST', '/api/campaigns', { name: 'x', message: 'x' }],
    ['GET', '/api/logs'],
    ['GET', '/api/usage'],
    ['GET', '/api/onboarding'],
    ['POST', '/api/onboarding/whatsapp'],
    ['GET', '/api/ai-prices'],
    ['POST', '/api/accounts', { name: 'x' }],
  ] as const;
  for (const [method, url, body] of adminOnly) {
    const res = await agentA(method, url, body as any);
    assert.equal(res.statusCode, 403, `agente → ${method} ${url} respondió ${res.statusCode}`);
  }
});
