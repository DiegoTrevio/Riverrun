-- Todos los anuncios de la campaña que sigue el revisor (Meta Ads MCP). Antes solo se guardaba uno (platform_ad_id) y los
-- chats de los demás anuncios de la misma campaña no se contaban. Lo llena la siguiente sincronización.
ALTER TABLE ad_whatsapp_drafts ADD COLUMN IF NOT EXISTS platform_ad_ids text[] NOT NULL DEFAULT '{}'::text[];
