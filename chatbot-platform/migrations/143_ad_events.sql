-- Actividad (A4): lo que cambió en los anuncios del negocio. La sincronización compara la foto nueva con la guardada y
-- anota campañas nuevas, cambios de estado (activa, pausada, rechazada…) y de presupuesto, y las que ya no están; al
-- conectar o desconectar una red queda quién lo hizo. Desconectar borra la conexión pero no su historia (connection_id
-- queda vacío y la red queda escrita en network).
CREATE TABLE IF NOT EXISTS ad_events (
  id            bigserial PRIMARY KEY,
  account_id    uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  connection_id uuid REFERENCES ad_connections(id) ON DELETE SET NULL,
  network       text NOT NULL CHECK (length(network) BETWEEN 1 AND 20),
  kind          text NOT NULL CHECK (kind IN ('connected', 'disconnected', 'created', 'status', 'budget', 'removed')),
  campaign_id   text NOT NULL DEFAULT '' CHECK (length(campaign_id) <= 120),
  name          text NOT NULL DEFAULT '' CHECK (length(name) <= 300),
  before        text NOT NULL DEFAULT '' CHECK (length(before) <= 40),
  after         text NOT NULL DEFAULT '' CHECK (length(after) <= 40),
  currency      text NOT NULL DEFAULT '' CHECK (length(currency) <= 8),
  user_id       uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ad_events_account_idx ON ad_events (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ad_events_connection_idx ON ad_events (connection_id) WHERE connection_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ad_events_user_idx ON ad_events (user_id) WHERE user_id IS NOT NULL;

-- La línea de tiempo de Actividad lee cada tabla por negocio y por la fecha que muestra.
CREATE INDEX IF NOT EXISTS social_publications_activity_idx ON social_publications (account_id, (COALESCE(published_at, updated_at)) DESC);
CREATE INDEX IF NOT EXISTS creative_jobs_activity_idx ON creative_jobs (account_id, (COALESCE(finished_at, started_at, created_at)) DESC);
CREATE INDEX IF NOT EXISTS campaigns_activity_idx ON campaigns (account_id, updated_at DESC);
