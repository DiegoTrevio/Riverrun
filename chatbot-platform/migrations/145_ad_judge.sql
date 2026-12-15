-- Revisor de campañas: de qué anuncio vino cada chat (Click-to-WhatsApp, Messenger o Instagram) y las decisiones del
-- revisor sobre cada anuncio a WhatsApp publicado (seguir, vigilar, esperar, pausar, sugerir más presupuesto), cada una con
-- su regla, su porqué, las cifras que vio y lo que hizo. Pausar solo es automático si el negocio lo enciende; subir
-- presupuesto o reanudar nunca lo hace el revisor (son sugerencias que aprueba una persona).

-- Un renglón por conversación y anuncio: el primer mensaje que trajo el anuncio y cuántas veces volvió a llegar por él.
CREATE TABLE IF NOT EXISTS ad_referrals (
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  contact_id       uuid REFERENCES contacts(id) ON DELETE SET NULL,
  -- El id del anuncio en Meta (el mismo que se guarda al lanzar el anuncio a WhatsApp).
  platform_ad_id   text NOT NULL CHECK (length(platform_ad_id) BETWEEN 1 AND 120),
  source_url       text NOT NULL DEFAULT '' CHECK (length(source_url) <= 500),
  headline         text NOT NULL DEFAULT '' CHECK (length(headline) <= 200),
  first_at         timestamptz NOT NULL DEFAULT now(),
  last_at          timestamptz NOT NULL DEFAULT now(),
  hits             integer NOT NULL DEFAULT 1,
  PRIMARY KEY (conversation_id, platform_ad_id)
);
CREATE INDEX IF NOT EXISTS ad_referrals_ad_idx ON ad_referrals (account_id, platform_ad_id, first_at);
CREATE INDEX IF NOT EXISTS ad_referrals_contact_idx ON ad_referrals (contact_id) WHERE contact_id IS NOT NULL;

-- Las metas del negocio con las que decide el revisor (una fila por negocio; sin fila, el revisor solo espera).
CREATE TABLE IF NOT EXISTS ad_judge_settings (
  account_id            uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  enabled               boolean NOT NULL DEFAULT true,
  -- Pausar sola una campaña que la regla manda pausar (apagado: solo lo sugiere).
  auto_pause            boolean NOT NULL DEFAULT false,
  -- Cuánto está dispuesto a pagar el negocio por un chat y por una venta (en la moneda de la cuenta publicitaria).
  target_cost_per_chat  numeric CHECK (target_cost_per_chat IS NULL OR target_cost_per_chat > 0),
  target_cost_per_sale  numeric CHECK (target_cost_per_sale IS NULL OR target_cost_per_sale > 0),
  -- Antes de decidir: días corriendo (Meta aprende los primeros días) e impresiones mínimas.
  min_days              integer NOT NULL DEFAULT 3 CHECK (min_days BETWEEN 1 AND 30),
  min_impressions       integer NOT NULL DEFAULT 1000 CHECK (min_impressions BETWEEN 0 AND 1000000),
  updated_by            uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ad_judge_settings_updated_by_idx ON ad_judge_settings (updated_by) WHERE updated_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS ad_judgments (
  id          bigserial PRIMARY KEY,
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  draft_id    uuid NOT NULL REFERENCES ad_whatsapp_drafts(id) ON DELETE CASCADE,
  verdict     text NOT NULL CHECK (verdict IN ('esperar', 'seguir', 'vigilar', 'pausar', 'escalar', 'revisar')),
  -- La regla que decidió (sin_meta, datos_viejos, sin_chats, aprendizaje, pocos_datos, chat_caro, sin_ventas, venta_cara,
  -- escalar, vigilar, seguir, rechazado) y su explicación con las cifras.
  rule        text NOT NULL CHECK (length(rule) <= 40),
  reason      text NOT NULL CHECK (length(reason) <= 600),
  metrics     jsonb NOT NULL DEFAULT '{}'::jsonb,
  settings    jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- none: solo se registró; paused: el revisor la pausó; pause_failed: intentó pausarla y Meta o Zernio no lo aceptaron;
  -- suggested: dejó la sugerencia para que una persona la apruebe.
  action      text NOT NULL DEFAULT 'none' CHECK (action IN ('none', 'paused', 'pause_failed', 'suggested')),
  action_error text NOT NULL DEFAULT '' CHECK (length(action_error) <= 500),
  decided_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ad_judgments_draft_idx ON ad_judgments (draft_id, decided_at DESC);
CREATE INDEX IF NOT EXISTS ad_judgments_account_idx ON ad_judgments (account_id, decided_at DESC);
