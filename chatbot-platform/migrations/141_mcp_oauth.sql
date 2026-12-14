-- Asistentes de IA externos (MCP), etapa 4: conectar con OAuth 2.1 (registro dinámico de clientes y PKCE) en vez de pegar
-- una llave. La persona aprueba la conexión en el panel y elige áreas, autonomía y vencimiento, como con una llave.
-- Ver docs/mcp.md.

-- Asistentes que se registraron solos (RFC 7591). Clientes públicos: sin secreto, con PKCE obligatorio.
CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
  client_id text PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  redirect_uris text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 5),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);

-- Pedido de autorización esperando que la persona lo apruebe en el panel (10 minutos).
CREATE TABLE IF NOT EXISTS mcp_oauth_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id text NOT NULL REFERENCES mcp_oauth_clients(client_id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  state text NOT NULL DEFAULT '',
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mcp_oauth_requests_client_idx ON mcp_oauth_requests (client_id);

-- Código de autorización (un uso, 5 minutos): se cambia por la llave de acceso en /oauth/token.
CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
  code_hash text PRIMARY KEY,
  key_id uuid NOT NULL REFERENCES mcp_keys(id) ON DELETE CASCADE,
  client_id text NOT NULL REFERENCES mcp_oauth_clients(client_id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE INDEX IF NOT EXISTS mcp_oauth_codes_key_idx ON mcp_oauth_codes (key_id);
CREATE INDEX IF NOT EXISTS mcp_oauth_codes_client_idx ON mcp_oauth_codes (client_id);

-- Una llave de OAuth: su llave de acceso dura una hora y se renueva con la de renovación (que cambia en cada uso).
ALTER TABLE mcp_keys ADD COLUMN IF NOT EXISTS oauth_client_id text REFERENCES mcp_oauth_clients(client_id) ON DELETE SET NULL;
ALTER TABLE mcp_keys ADD COLUMN IF NOT EXISTS access_expires_at timestamptz;
ALTER TABLE mcp_keys ADD COLUMN IF NOT EXISTS refresh_hash text UNIQUE;
-- La llave de renovación anterior: si alguien la vuelve a usar, la copiaron y se revoca la conexión.
ALTER TABLE mcp_keys ADD COLUMN IF NOT EXISTS prev_refresh_hash text;
CREATE INDEX IF NOT EXISTS mcp_keys_prev_refresh_idx ON mcp_keys (prev_refresh_hash) WHERE prev_refresh_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS mcp_keys_oauth_client_idx ON mcp_keys (oauth_client_id);
