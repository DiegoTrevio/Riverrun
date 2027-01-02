-- Campañas de pago más allá de WhatsApp: el mismo anuncio (foto o video, presupuesto diario, revisión de Meta) puede llevar a
-- WhatsApp, Messenger, Instagram o a una página web, terminar en una fecha y declarar la categoría especial que Meta exige
-- en empleo, vivienda y crédito.

ALTER TABLE ad_whatsapp_drafts ADD COLUMN IF NOT EXISTS destination text NOT NULL DEFAULT 'whatsapp';
-- Solo con destino «web»: la página que se abre y el texto del botón (uno de los que ofrece Meta).
ALTER TABLE ad_whatsapp_drafts ADD COLUMN IF NOT EXISTS link_url text NOT NULL DEFAULT '';
ALTER TABLE ad_whatsapp_drafts ADD COLUMN IF NOT EXISTS cta text NOT NULL DEFAULT '';
ALTER TABLE ad_whatsapp_drafts ADD COLUMN IF NOT EXISTS special_category text NOT NULL DEFAULT '';
-- Último día que se muestra; vacío: sigue hasta que alguien lo pausa.
ALTER TABLE ad_whatsapp_drafts ADD COLUMN IF NOT EXISTS ends_on date;
-- El video ya subido a la cuenta publicitaria (Meta solo revisa un video que ya tiene) y de qué pieza y cuenta es.
ALTER TABLE ad_whatsapp_drafts ADD COLUMN IF NOT EXISTS ads_video_id text NOT NULL DEFAULT '';
ALTER TABLE ad_whatsapp_drafts ADD COLUMN IF NOT EXISTS ads_video_key text NOT NULL DEFAULT '';
-- Meta creó el anuncio pero no lo encendió: al reanudar hay que encender también el conjunto y el anuncio, no solo la campaña.
ALTER TABLE ad_whatsapp_drafts ADD COLUMN IF NOT EXISTS platform_adset_id text NOT NULL DEFAULT '';
ALTER TABLE ad_whatsapp_drafts ADD COLUMN IF NOT EXISTS needs_activation boolean NOT NULL DEFAULT false;

ALTER TABLE ad_whatsapp_drafts DROP CONSTRAINT IF EXISTS ad_whatsapp_drafts_destination_check;
ALTER TABLE ad_whatsapp_drafts ADD CONSTRAINT ad_whatsapp_drafts_destination_check CHECK (destination IN ('whatsapp', 'messenger', 'instagram', 'web'));
ALTER TABLE ad_whatsapp_drafts DROP CONSTRAINT IF EXISTS ad_whatsapp_drafts_link_check;
ALTER TABLE ad_whatsapp_drafts ADD CONSTRAINT ad_whatsapp_drafts_link_check
  CHECK (length(link_url) <= 500 AND length(cta) <= 40 AND (destination <> 'web' OR (link_url LIKE 'https://%' AND cta <> '')));
ALTER TABLE ad_whatsapp_drafts DROP CONSTRAINT IF EXISTS ad_whatsapp_drafts_special_check;
ALTER TABLE ad_whatsapp_drafts ADD CONSTRAINT ad_whatsapp_drafts_special_check CHECK (special_category IN ('', 'HOUSING', 'EMPLOYMENT', 'FINANCIAL_PRODUCTS_SERVICES'));

UPDATE ad_whatsapp_drafts SET needs_activation = true
 WHERE status = 'paused' AND NOT needs_activation AND warnings::text LIKE '%Meta creó el anuncio pero no lo encendió%';
-- Repetir un anuncio en duda solo es seguro dentro de los primeros 15 minutos (antes se permitían 23 horas): los que ya pasaron
-- ese plazo se resuelven viendo en Meta si salieron. El plazo viejo era el primer intento más 23 horas; el nuevo, más 14 minutos.
UPDATE ad_whatsapp_drafts SET retry_until = retry_until - interval '22 hours 46 minutes' WHERE status IN ('unconfirmed', 'launching') AND retry_until IS NOT NULL;
