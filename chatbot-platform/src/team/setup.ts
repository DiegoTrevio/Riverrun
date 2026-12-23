/**
 * «Primeros pasos» del Equipo de agentes: qué le falta a la cuenta para que los agentes trabajen con datos reales
 * (complemento, metas de anuncios, voz de marca, WhatsApp, anuncios conectados, motor de contenido) y qué agentes
 * conviene encender primero. `enableRecommended` enciende, en ese orden, solo los recomendados que ya tienen lo que
 * necesitan, y dice cuáles se saltó y por qué. Todo es de la cuenta: cada consulta va por `account_id`.
 */
import { queryOne } from '../db.js';
import { motorConfigured } from '../creative/motor-client.js';
import { teamAccess, type TeamAccess } from './access.js';
import { CATALOG, type Role } from './catalog.js';
import * as ts from './store.js';

export interface SetupItem {
  key: 'addon' | 'ad_targets' | 'brand' | 'whatsapp' | 'ads' | 'content';
  label: string;
  done: boolean;
  optional: boolean;
  href: string;
  action: string;
  hint: string;
}

/** Los primeros agentes, en el orden en que conviene encenderlos. */
export const RECOMMENDED: Role[] = ['auditor', 'inventario_precios', 'revisor_marca', 'vendedor', 'jefe'];

interface Signals {
  ad_targets: boolean; brand: boolean; whatsapp: boolean; ads: boolean; prices: boolean; creative: boolean;
}

async function signals(accountId: string): Promise<Signals> {
  const s = await queryOne<Signals>(
    `SELECT
       EXISTS (SELECT 1 FROM ad_judge_settings WHERE account_id = $1 AND (target_cost_per_chat IS NOT NULL OR target_cost_per_sale IS NOT NULL)) AS ad_targets,
       EXISTS (SELECT 1 FROM creative_brand b, jsonb_each(b.confirmed) e WHERE b.account_id = $1 AND e.key LIKE 'voice.%' AND e.value = 'true'::jsonb) AS brand,
       EXISTS (
         SELECT 1 FROM channels
         WHERE account_id = $1 AND connection_state = 'open'
           AND (type = 'whatsapp' OR (type = 'zernio' AND config->>'platform' = 'whatsapp'))
       ) AS whatsapp,
       (EXISTS (SELECT 1 FROM ad_connections WHERE account_id = $1 AND status = 'active')
         OR EXISTS (SELECT 1 FROM meta_mcp_connections WHERE account_id = $1 AND status = 'active')) AS ads,
       EXISTS (SELECT 1 FROM price_items WHERE account_id = $1 AND active) AS prices,
       COALESCE((SELECT creative_enabled FROM accounts WHERE id = $1), false) AS creative`,
    [accountId],
  );
  return s!;
}

/** Por qué un agente recomendado todavía no se puede encender (vacío si ya puede). */
function missingFor(role: Role, s: Signals): string {
  if (role === 'auditor') {
    if (!s.ads) return 'Conecta tu cuenta de anuncios para que tenga campañas que revisar.';
    if (!s.ad_targets) return 'Pon tus metas de costo por chat o por venta en Anuncios.';
  }
  if (role === 'inventario_precios' && !s.prices) return 'Agrega al menos un producto con su precio en Cotizaciones › Precios.';
  if (role === 'revisor_marca' && !s.brand) return 'Confirma la voz de tu marca (trato y palabras) en Ajustes › Identidad.';
  if (role === 'vendedor' && !s.whatsapp) return 'Conecta tu WhatsApp para que tenga chats que vigilar.';
  return '';
}

export async function teamSetup(accountId: string): Promise<{ access: TeamAccess; items: SetupItem[]; recommended: { role: Role; title: string; enabled: boolean; ready: boolean; missing: string }[] }> {
  const [access, s, agents] = await Promise.all([teamAccess(accountId), signals(accountId), ts.listAgents(accountId)]);
  const items: SetupItem[] = [
    { key: 'addon', label: 'Enciende el Equipo de agentes', done: access.allowed, optional: false, href: '#/equipo', action: 'Ver precio',
      hint: access.reason === 'trial' ? 'Lo estás probando gratis durante tu prueba.' : 'Es un complemento de tu plan; ves el nuevo total antes de confirmar.' },
    { key: 'ad_targets', label: 'Pon tus metas de anuncios', done: s.ad_targets, optional: false, href: '#/anuncios', action: 'Poner metas',
      hint: 'Cuánto quieres pagar por chat o por venta: con eso el Auditor sabe qué pausar o escalar.' },
    { key: 'brand', label: 'Confirma la voz de tu marca', done: s.brand, optional: false, href: '#/identidad', action: 'Confirmar',
      hint: 'El trato y las palabras que usas o evitas: el Revisor de marca revisa contra eso.' },
    { key: 'whatsapp', label: 'Conecta tu WhatsApp', done: s.whatsapp, optional: false, href: '#/empezar', action: 'Conectar',
      hint: 'El Vendedor de WhatsApp anota las ventas con su anuncio de origen y vigila los chats que esperan a una persona.' },
    { key: 'ads', label: 'Conecta tu cuenta de anuncios', done: s.ads, optional: false, href: '#/anuncios', action: 'Conectar',
      hint: 'Con tus campañas conectadas, el Auditor y el Jefe usan cifras reales.' },
  ];
  // El motor de contenido solo importa si la cuenta tiene encendido el complemento de contenido.
  if (s.creative) {
    items.push({ key: 'content', label: 'Motor de contenido listo', done: motorConfigured(), optional: true, href: '#/contenido', action: 'Ver contenido',
      hint: motorConfigured() ? 'Contenido y Orgánico pueden pedir piezas nuevas.' : 'El motor de contenido no está configurado en el servidor; avisa a soporte.' });
  }
  const enabled = new Map(agents.map((a) => [a.role, a.enabled]));
  const recommended = RECOMMENDED.map((role) => {
    const missing = access.allowed ? missingFor(role, s) : access.message;
    return { role, title: CATALOG[role].title, enabled: !!enabled.get(role), ready: !missing, missing };
  });
  return { access, items, recommended };
}

/** Enciende los recomendados que ya tienen lo que necesitan (en orden). Devuelve los encendidos y los saltados con su razón. */
export async function enableRecommended(accountId: string, userId: string | null): Promise<{ enabled: Role[]; already: Role[]; skipped: { role: Role; title: string; reason: string }[] }> {
  const { recommended } = await teamSetup(accountId);
  const out = { enabled: [] as Role[], already: [] as Role[], skipped: [] as { role: Role; title: string; reason: string }[] };
  for (const r of recommended) {
    if (r.enabled) out.already.push(r.role);
    else if (!r.ready) out.skipped.push({ role: r.role, title: r.title, reason: r.missing });
    else {
      await ts.updateAgent(accountId, r.role, { enabled: true }, userId);
      out.enabled.push(r.role);
    }
  }
  return out;
}
