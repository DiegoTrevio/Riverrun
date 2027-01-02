import { adsLaunchSettings } from '../ads/launch-settings.js';
import { networkOf, zernioEnabled } from '../channels/zernio.js';
import { query, queryOne } from '../db.js';
import { answersWhatsapp } from '../panorama/issues.js';
import { postableAccounts } from './posts.js';

/**
 * Lo que un negocio tiene listo para hacer campañas: publicar en sus redes y anunciarse con un anuncio a WhatsApp. Sale
 * de lo que ya guarda la cuenta (nada se marca a mano). El servidor manda datos; el panel pone las palabras y el
 * siguiente paso (`public/js/campaign-steps.js`).
 */

const RECENT_ADS = 5;

export interface CampaignSetup {
  zernio: boolean;
  /** Un agente encendido (la IA escribe con su estilo) y cuántos datos del negocio tiene para no inventar. */
  agent: { id: string | null; active: boolean; knowledge: number };
  networks: { ready: number; broken: number };
  /** `ready`: cuentas publicitarias; `connected`: conexiones activas (las cuentas tardan unos minutos en llegar). */
  meta_ads: { ready: number; connected: number; broken: number };
  /** Un agente contesta el WhatsApp del negocio: quien toque el anuncio recibe respuesta. */
  whatsapp_answers: boolean;
  launch: { enabled: boolean; max_daily_budget: number };
}

export async function campaignSetup(accountId: string): Promise<CampaignSetup> {
  const [row, postable, answers, launch] = await Promise.all([
    queryOne<{ bot_id: string | null; active: boolean | null; knowledge: number; networks_broken: string[]; ads_ready: number; ads_connected: number; ads_broken: number }>(
      `SELECT b.id AS bot_id, b.active,
              (SELECT count(*)::int FROM knowledge_items k WHERE k.chatbot_id = b.id AND k.active) AS knowledge,
              ARRAY(SELECT platform FROM social_accounts WHERE account_id = $1 AND status IN ('needs_reconnect', 'stale')) AS networks_broken,
              (SELECT count(*)::int FROM ad_accounts a JOIN ad_connections c ON c.id = a.connection_id
                WHERE a.account_id = $1 AND c.network = 'meta' AND c.platform <> 'meta_mcp' AND c.status = 'active') AS ads_ready,
              (SELECT count(*)::int FROM ad_connections WHERE account_id = $1 AND network = 'meta' AND platform <> 'meta_mcp' AND status = 'active') AS ads_connected,
              (SELECT count(*)::int FROM ad_connections WHERE account_id = $1 AND network = 'meta' AND platform <> 'meta_mcp' AND status <> 'active') AS ads_broken
         FROM (SELECT 1) one LEFT JOIN LATERAL (
           -- El mismo agente que escribe la campaña: el primero encendido (o el primero, si todos están en pausa).
           SELECT id, active FROM chatbots WHERE account_id = $1 ORDER BY active DESC, created_at LIMIT 1) b ON true`, [accountId]),
    postableAccounts(accountId),
    answersWhatsapp(accountId),
    adsLaunchSettings(),
  ]);
  return {
    zernio: zernioEnabled(),
    agent: { id: row?.bot_id ?? null, active: !!row?.active, knowledge: row?.knowledge ?? 0 },
    networks: { ready: postable.length, broken: (row?.networks_broken ?? []).filter((p) => networkOf(p)?.posts).length },
    meta_ads: { ready: row?.ads_ready ?? 0, connected: row?.ads_connected ?? 0, broken: row?.ads_broken ?? 0 },
    whatsapp_answers: answers,
    launch: { enabled: launch.enabled, max_daily_budget: launch.max_daily_budget },
  };
}

/** Los últimos anuncios pagados, para verlos junto a las campañas de redes. */
export const recentAds = (accountId: string) => query<{ id: string; name: string; status: string; destination: string; daily_budget: number | null; currency: string; created_at: string }>(
  `SELECT id, name, status, destination, daily_budget::float8 AS daily_budget, currency, created_at FROM ad_whatsapp_drafts
    WHERE account_id = $1 ORDER BY created_at DESC LIMIT ${RECENT_ADS}`, [accountId]);
