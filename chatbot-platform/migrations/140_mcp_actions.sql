-- Asistentes de IA externos (MCP), etapa 2: además de consultar, pueden pedir cambios. Cada llave dice cuánta autonomía
-- tiene y lo que pide queda en un hilo del Copiloto de la persona dueña de la llave (con sus tarjetas de confirmar y
-- deshacer). Ver docs/mcp.md.

-- read: solo consulta (lo de la etapa 1, y el valor de las llaves que ya existen).
-- approve: puede pedir cambios, y todos esperan a que una persona los apruebe en Riverrun.
-- reversible: lo que se puede deshacer se aplica solo (con «Deshacer»); lo demás espera aprobación.
ALTER TABLE mcp_keys ADD COLUMN IF NOT EXISTS autonomy text NOT NULL DEFAULT 'read'
  CHECK (autonomy IN ('read', 'approve', 'reversible'));
-- Hilo del Copiloto donde quedan sus cambios y propuestas (se crea con la primera).
ALTER TABLE mcp_keys ADD COLUMN IF NOT EXISTS thread_id uuid REFERENCES copilot_threads(id) ON DELETE SET NULL;

-- Los turnos que abre un asistente externo (uno por cambio) se distinguen de los del Copiloto.
ALTER TABLE copilot_turns DROP CONSTRAINT IF EXISTS copilot_turns_origin_check;
ALTER TABLE copilot_turns ADD CONSTRAINT copilot_turns_origin_check CHECK (origin IN ('user', 'continuation', 'mcp'));
CREATE INDEX IF NOT EXISTS mcp_keys_thread_idx ON mcp_keys (thread_id);
-- Hasta cuándo cuenta como que la llave leyó texto escrito por clientes (conversaciones, notas): mientras tanto, ni con
-- autonomía «reversible» cambia sin aprobación la configuración ni registros que no leyó.
ALTER TABLE mcp_keys ADD COLUMN IF NOT EXISTS tainted_until timestamptz;
