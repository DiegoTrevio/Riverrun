-- Campaña de redes: de un objetivo salen varias publicaciones (borradores con fecha) que se revisan y programan juntas.
CREATE TABLE IF NOT EXISTS social_campaigns (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- Una por formulario: enviarlo dos veces devuelve la misma campaña.
  client_ref  uuid,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  goal        text NOT NULL DEFAULT '' CHECK (length(goal) <= 600),
  offer       text NOT NULL DEFAULT '' CHECK (length(offer) <= 600),
  starts_on   date NOT NULL,
  ends_on     date NOT NULL CHECK (ends_on >= starts_on),
  created_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, account_id),
  UNIQUE (account_id, client_ref)
);
CREATE INDEX IF NOT EXISTS social_campaigns_account_idx ON social_campaigns (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS social_campaigns_user_idx ON social_campaigns (created_by) WHERE created_by IS NOT NULL;

-- Una publicación puede ser de una campaña del mismo negocio. Borrar la campaña no borra lo que ya salió.
ALTER TABLE social_publications ADD COLUMN IF NOT EXISTS campaign_id uuid;
-- {visual: idea para la foto o el video, review: [datos que la IA escribió y no están en la información del negocio]}
ALTER TABLE social_publications ADD COLUMN IF NOT EXISTS plan jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE social_publications DROP CONSTRAINT IF EXISTS social_publications_campaign_fk;
ALTER TABLE social_publications ADD CONSTRAINT social_publications_campaign_fk
  FOREIGN KEY (campaign_id, account_id) REFERENCES social_campaigns (id, account_id) ON DELETE SET NULL (campaign_id);
CREATE INDEX IF NOT EXISTS social_publications_campaign_idx ON social_publications (campaign_id) WHERE campaign_id IS NOT NULL;
