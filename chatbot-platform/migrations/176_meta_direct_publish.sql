-- Publicar directo en Facebook e Instagram (app de Meta propia), sin Zernio.

-- `via`: por dónde se habla con la red. Lo de Zernio (salud, estadísticas, comentarios, cobro por red) solo mira 'zernio'.
ALTER TABLE social_accounts ADD COLUMN IF NOT EXISTS via text NOT NULL DEFAULT 'zernio' CHECK (via IN ('zernio', 'meta'));
-- Una publicación sale por una sola vía: la que mezcla redes de las dos se guarda como dos.
ALTER TABLE social_publications ADD COLUMN IF NOT EXISTS via text NOT NULL DEFAULT 'zernio' CHECK (via IN ('zernio', 'meta'));
-- En qué paso va cada red al publicar directo (contenedor de Instagram, si ya se pidió publicar), para retomarlo sin repetirla.
ALTER TABLE social_publication_targets ADD COLUMN IF NOT EXISTS direct_state jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Token de la página, cifrado (encryptSecret). Aparte de social_accounts para que ninguna consulta de redes lo arrastre.
CREATE TABLE IF NOT EXISTS meta_publish_connections (
  social_account_id uuid PRIMARY KEY REFERENCES social_accounts(id) ON DELETE CASCADE,
  page_id           text NOT NULL,
  -- Id en la red: la página de Facebook o la cuenta de Instagram.
  external_id       text NOT NULL,
  access_token_enc  text NOT NULL,
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- Regreso de Facebook: estado de un solo uso y, mientras se elige, las páginas con sus tokens (cifrado).
CREATE TABLE IF NOT EXISTS meta_publish_sessions (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  state      text UNIQUE,
  nonce_hash text NOT NULL,
  pages_enc  text NOT NULL DEFAULT '',
  created_by uuid REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS meta_publish_sessions_account_idx ON meta_publish_sessions (account_id);
CREATE INDEX IF NOT EXISTS meta_publish_sessions_user_idx ON meta_publish_sessions (created_by);
