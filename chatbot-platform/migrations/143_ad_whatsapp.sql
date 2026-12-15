-- Anuncios que abren WhatsApp (Click-to-WhatsApp de Meta, por Zernio Ads): el negocio arma el anuncio con una pieza de
-- Publicidad, Riverrun lo revisa con Meta sin crear nada («Revisar») y solo se lanza con la aprobación de un administrador
-- (código de verificación), con el lanzamiento encendido en la instalación (ADS_LAUNCH_ENABLED) y dentro del tope diario.

CREATE TABLE IF NOT EXISTS ad_whatsapp_drafts (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- La conexión de anuncios de Meta del negocio (Meta muestra el anuncio con la página de esa conexión) y la cuenta
  -- publicitaria (act_…) con la que se paga.
  connection_id       uuid NOT NULL,
  ad_account_id       text NOT NULL CHECK (length(ad_account_id) BETWEEN 1 AND 120),
  -- La pieza de Publicidad (por ahora una foto del motor creativo). Si se borra la pieza, el borrador se queda sin ella.
  asset_id            uuid REFERENCES creative_assets(id) ON DELETE SET NULL,
  name                text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  headline            text NOT NULL DEFAULT '' CHECK (length(headline) <= 60),
  body                text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
  daily_budget        numeric NOT NULL CHECK (daily_budget > 0),
  currency            text NOT NULL DEFAULT '' CHECK (length(currency) <= 8),
  countries           text[] NOT NULL DEFAULT ARRAY['MX']::text[],
  age_min             integer NOT NULL DEFAULT 18 CHECK (age_min BETWEEN 13 AND 65),
  age_max             integer NOT NULL DEFAULT 65 CHECK (age_max BETWEEN 13 AND 65 AND age_max >= age_min),
  -- Mensaje con que se abre el chat y texto que el cliente ya trae escrito.
  welcome_text        text NOT NULL DEFAULT '' CHECK (length(welcome_text) <= 300),
  prefill_text        text NOT NULL DEFAULT '' CHECK (length(prefill_text) <= 160),
  -- borrador → revisado (Meta lo aceptaría) → lanzando → lanzado / falló; un lanzado se puede pausar y reanudar.
  status              text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'checked', 'launching', 'launched', 'paused', 'failed')),
  -- Sube con cada cambio: «Lanzar» solo procede con la versión que se revisó.
  version             integer NOT NULL DEFAULT 1,
  checked_version     integer,
  problems            jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(problems) = 'array'),
  warnings            jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(warnings) = 'array'),
  error               text NOT NULL DEFAULT '' CHECK (length(error) <= 500),
  -- Dirección pública de la foto ya subida para Meta (se reutiliza mientras no cambie la pieza).
  media_url           text NOT NULL DEFAULT '' CHECK (length(media_url) <= 1000),
  media_asset_id      uuid,
  -- Lo que creó Meta al lanzar.
  platform_campaign_id text NOT NULL DEFAULT '' CHECK (length(platform_campaign_id) <= 120),
  platform_ad_id      text NOT NULL DEFAULT '' CHECK (length(platform_ad_id) <= 120),
  created_by          uuid REFERENCES users(id) ON DELETE SET NULL,
  launched_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  launched_at         timestamptz,
  launch_started_at   timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (connection_id, account_id) REFERENCES ad_connections (id, account_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ad_whatsapp_drafts_account_idx ON ad_whatsapp_drafts (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ad_whatsapp_drafts_connection_idx ON ad_whatsapp_drafts (connection_id);
CREATE INDEX IF NOT EXISTS ad_whatsapp_drafts_asset_idx ON ad_whatsapp_drafts (asset_id) WHERE asset_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ad_whatsapp_drafts_created_by_idx ON ad_whatsapp_drafts (created_by) WHERE created_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS ad_whatsapp_drafts_launched_by_idx ON ad_whatsapp_drafts (launched_by) WHERE launched_by IS NOT NULL;
