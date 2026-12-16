/**
 * Publicar anuncios a WhatsApp gasta dinero de verdad, así que viene apagado. Se enciende de dos maneras:
 * - en el servidor, con `ADS_LAUNCH_ENABLED` en el .env: manda siempre (también `false`, que lo deja apagado aunque el
 *   panel diga otra cosa);
 * - desde el panel (Sistema › Publicar anuncios), solo el superadministrador y con su código, si el .env no lo define.
 * El tope diario por anuncio sale del panel si se guardó uno; si el .env trae `ADS_MAX_DAILY_BUDGET`, ese es el máximo
 * que el panel puede poner. Se lee de la base en cada uso: un cambio vale al instante en todos los procesos.
 */
import { config } from '../config.js';
import { queryOne } from '../db.js';

const KEY = 'ads_launch';
/** Tope más alto que se puede guardar desde el panel (en la moneda de la cuenta publicitaria). */
export const PANEL_MAX_BUDGET = 1_000_000;

export interface AdsLaunchSettings {
  enabled: boolean;
  max_daily_budget: number;
  /** Quién decide si está encendido: el .env del servidor o el panel. */
  source: 'env' | 'panel';
  /** Tope que puso el servidor (`ADS_MAX_DAILY_BUDGET`); el panel no lo puede pasar. null = sin tope del servidor. */
  budget_ceiling: number | null;
  updated_at: string | null;
}

const envSet = (name: string) => (process.env[name] ?? '') !== '';
export const launchOwnedByEnv = () => envSet('ADS_LAUNCH_ENABLED');

export async function adsLaunchSettings(): Promise<AdsLaunchSettings> {
  const row = await queryOne<{ value: { enabled?: boolean; max_daily_budget?: number }; updated_at: string }>(
    `SELECT value, updated_at FROM system_state WHERE key = $1`, [KEY]).catch(() => null);
  const saved = row?.value ?? {};
  const ceiling = envSet('ADS_MAX_DAILY_BUDGET') ? config.ads.maxDailyBudget : null;
  const fromPanel = Number(saved.max_daily_budget);
  const budget = Number.isFinite(fromPanel) && fromPanel > 0
    ? (ceiling === null ? fromPanel : Math.min(fromPanel, ceiling))
    : config.ads.maxDailyBudget;
  const owned = launchOwnedByEnv();
  return {
    // Sin la variable en el .env decide el panel (o una prueba que encienda config.ads.launchEnabled).
    enabled: owned ? config.ads.launchEnabled : config.ads.launchEnabled || saved.enabled === true,
    max_daily_budget: budget,
    source: owned ? 'env' : 'panel',
    budget_ceiling: ceiling,
    updated_at: row?.updated_at ?? null,
  };
}

export async function saveAdsLaunchSettings(input: { enabled: boolean; max_daily_budget: number }, userId: string | null): Promise<AdsLaunchSettings> {
  await queryOne(
    `INSERT INTO system_state (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = now() RETURNING key`,
    [KEY, JSON.stringify({ enabled: input.enabled, max_daily_budget: input.max_daily_budget, updated_by: userId })]);
  return adsLaunchSettings();
}
