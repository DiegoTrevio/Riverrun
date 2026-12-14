-- Anuncios de todas las redes por Zernio Ads: las conexiones de anuncios del negocio (una por red y login), sus cuentas
-- publicitarias, sus campañas con las cifras del periodo y el gasto diario. Se llenan con la sincronización (cada hora o
-- con «Actualizar»): la pantalla Anuncios lee de aquí, sin llamar a Zernio en cada visita.

CREATE TABLE IF NOT EXISTS ad_connections (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- La cuenta de anuncios en Zernio (metaads, googleads, tiktokads…): una sola vez en toda la instalación.
  zernio_account_id text NOT NULL UNIQUE,
  profile_id        text NOT NULL DEFAULT '',
  network           text NOT NULL,
  platform          text NOT NULL DEFAULT '',
  username          text NOT NULL DEFAULT '',
  display_name      text NOT NULL DEFAULT '',
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'needs_reconnect', 'error')),
  -- Problemas que señala Zernio (anuncio rechazado, pago, sin entrega…), ya en palabras del negocio.
  alerts            jsonb NOT NULL DEFAULT '[]'::jsonb,
  sync_error        text NOT NULL DEFAULT '',
  synced_at         timestamptz,
  sync_started_at   timestamptz,
  connected_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  connected_at      timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- Las tablas hijas repiten el negocio; esta llave obliga a que sea el mismo de su conexión.
  UNIQUE (id, account_id)
);
CREATE INDEX IF NOT EXISTS ad_connections_account_idx ON ad_connections (account_id);
CREATE INDEX IF NOT EXISTS ad_connections_connected_by_idx ON ad_connections (connected_by) WHERE connected_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS ad_accounts (
  connection_id     uuid NOT NULL,
  account_id        uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  platform_id       text NOT NULL,
  name              text NOT NULL DEFAULT '',
  currency          text NOT NULL DEFAULT '',
  status            text NOT NULL DEFAULT '',
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, platform_id),
  FOREIGN KEY (connection_id, account_id) REFERENCES ad_connections (id, account_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ad_accounts_account_idx ON ad_accounts (account_id);

CREATE TABLE IF NOT EXISTS ad_campaigns (
  connection_id     uuid NOT NULL,
  account_id        uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  platform_id       text NOT NULL,
  ad_account_id     text NOT NULL DEFAULT '',
  ad_account_name   text NOT NULL DEFAULT '',
  name              text NOT NULL DEFAULT '',
  status            text NOT NULL DEFAULT '',
  review_status     text NOT NULL DEFAULT '',
  goal              text NOT NULL DEFAULT '',
  budget_amount     numeric,
  budget_type       text NOT NULL DEFAULT '',
  currency          text NOT NULL DEFAULT '',
  ad_count          integer NOT NULL DEFAULT 0,
  -- Cifras de los últimos 30 días (gasto, impresiones, clics, resultados…), tal como las da la red.
  metrics           jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, platform_id),
  FOREIGN KEY (connection_id, account_id) REFERENCES ad_connections (id, account_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ad_campaigns_account_idx ON ad_campaigns (account_id);

CREATE TABLE IF NOT EXISTS ad_daily (
  connection_id     uuid NOT NULL,
  account_id        uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  ad_account_id     text NOT NULL DEFAULT '',
  day               date NOT NULL,
  currency          text NOT NULL DEFAULT '',
  spend             numeric NOT NULL DEFAULT 0,
  impressions       bigint NOT NULL DEFAULT 0,
  clicks            bigint NOT NULL DEFAULT 0,
  conversions       numeric NOT NULL DEFAULT 0,
  PRIMARY KEY (connection_id, ad_account_id, day),
  FOREIGN KEY (connection_id, account_id) REFERENCES ad_connections (id, account_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ad_daily_account_day_idx ON ad_daily (account_id, day);
