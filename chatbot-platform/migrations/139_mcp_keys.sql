-- Conexión de asistentes de IA externos (Grok Bot y otros que hablan MCP) con Riverrun: llaves por persona y por cuenta,
-- con áreas permitidas y vencimiento, y la bitácora de cada herramienta que usan. Ver docs/mcp.md.

-- Cada llave abre una sesión propia (via 'mcp'): así las rutas del panel aplican los mismos permisos, la persona la ve
-- en Mi perfil y revocar la llave cierra esa sesión.
ALTER TABLE user_sessions DROP CONSTRAINT IF EXISTS user_sessions_via_check;
ALTER TABLE user_sessions ADD CONSTRAINT user_sessions_via_check
  CHECK (via IN ('password', 'google', 'invite', 'signup', 'password_change', 'mcp'));

CREATE TABLE IF NOT EXISTS mcp_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  prefix text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  -- Áreas del Copiloto que puede leer (src/copilot/registry.ts, `Area`).
  areas text[] NOT NULL CHECK (cardinality(areas) >= 1),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  session_id uuid REFERENCES user_sessions(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS mcp_keys_user_idx ON mcp_keys (user_id);
CREATE INDEX IF NOT EXISTS mcp_keys_account_idx ON mcp_keys (account_id);
CREATE INDEX IF NOT EXISTS mcp_keys_session_idx ON mcp_keys (session_id);

CREATE TABLE IF NOT EXISTS mcp_activity (
  id bigserial PRIMARY KEY,
  key_id uuid NOT NULL REFERENCES mcp_keys(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  tool text NOT NULL CHECK (length(tool) <= 80),
  ok boolean NOT NULL,
  error_code text NOT NULL DEFAULT '' CHECK (length(error_code) <= 40),
  ms integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mcp_activity_key_idx ON mcp_activity (key_id, created_at DESC);
CREATE INDEX IF NOT EXISTS mcp_activity_account_idx ON mcp_activity (account_id, created_at DESC);
