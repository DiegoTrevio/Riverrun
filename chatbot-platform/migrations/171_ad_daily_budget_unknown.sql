-- Campañas que Meta trae sin presupuesto diario (está en el conjunto de anuncios o es un total): NULL, no un $1 inventado.
-- Los anuncios que se arman en Riverrun lo siguen necesitando para poder publicarse.
ALTER TABLE ad_whatsapp_drafts ALTER COLUMN daily_budget DROP NOT NULL;
ALTER TABLE ad_whatsapp_drafts DROP CONSTRAINT IF EXISTS ad_whatsapp_drafts_daily_budget_known;
ALTER TABLE ad_whatsapp_drafts ADD CONSTRAINT ad_whatsapp_drafts_daily_budget_known
  CHECK (daily_budget IS NOT NULL OR status IN ('launched', 'paused'));

-- Las que ya se guardaron con el $1 inventado o con el total como si fuera diario.
UPDATE ad_whatsapp_drafts d SET daily_budget = NULL
  FROM ad_connections k
 WHERE k.id = d.connection_id AND k.platform = 'meta_mcp' AND d.status IN ('launched', 'paused') AND d.daily_budget IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM ad_campaigns c WHERE c.connection_id = d.connection_id AND c.platform_id = d.platform_campaign_id
                      AND c.budget_type = 'daily' AND c.budget_amount > 0);
