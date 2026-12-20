-- Conexión al servidor oficial de Meta Ads MCP (https://mcp.facebook.com/ads) por negocio.
-- Guarda el token cifrado (encryptSecret), las cuentas publicitarias descubiertas, la caché de
-- herramientas descubiertas por tools/list, las reglas de escritura/activación de la cuenta y
-- una bitácora de llamadas para auditoría.

CREATE TABLE IF NOT EXISTS meta_mcp_connections (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  server_url text NOT NULL DEFAULT 'https://mcp.facebook.com/ads',
  auth_mode text NOT NULL DEFAULT 'token' CHECK (auth_mode IN ('oauth', 'token')),
  access_token_enc text NOT NULL,
  token_expires_at timestamptz,
  scopes text[] NOT NULL DEFAULT ARRAY[]::text[],
  default_ad_account_id text NOT NULL DEFAULT '',
  ad_accounts jsonb NOT NULL DEFAULT '[]'::jsonb,
  tools_cache jsonb NOT NULL DEFAULT '[]'::jsonb,
  tools_synced_at timestamptz,
  allow_writes boolean NOT NULL DEFAULT false,
  allow_activate boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'error', 'expired')),
  last_error text NOT NULL DEFAULT '',
  connected_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS meta_mcp_oauth_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  state text UNIQUE,
  nonce_hash text NOT NULL,
  read_only boolean NOT NULL DEFAULT false,
  server_url text NOT NULL DEFAULT 'https://mcp.facebook.com/ads',
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS meta_mcp_connections_connected_by_idx ON meta_mcp_connections (connected_by);
CREATE INDEX IF NOT EXISTS meta_mcp_oauth_sessions_account_idx ON meta_mcp_oauth_sessions (account_id);
CREATE INDEX IF NOT EXISTS meta_mcp_oauth_sessions_created_by_idx ON meta_mcp_oauth_sessions (created_by);
CREATE INDEX IF NOT EXISTS meta_mcp_oauth_sessions_exp_idx ON meta_mcp_oauth_sessions (expires_at);

CREATE TABLE IF NOT EXISTS meta_mcp_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  tool_name text NOT NULL,
  risk text NOT NULL DEFAULT 'read',
  ok boolean NOT NULL DEFAULT true,
  error text NOT NULL DEFAULT '',
  ms integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS meta_mcp_calls_account_idx ON meta_mcp_calls (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS meta_mcp_calls_user_idx ON meta_mcp_calls (user_id);
