-- Dos módulos que se contratan por separado: Atención (el chatbot de siempre) y Vendedor (el vendedor automatizado).
-- Las cuentas que ya existen quedan con Atención encendido y Vendedor apagado: para ellas nada cambia.
ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS support_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS sales_enabled boolean NOT NULL DEFAULT false;

-- Qué módulo atiende cada conversación: uno a la vez, así el cliente nunca recibe dos respuestas.
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS owner_module text NOT NULL DEFAULT 'support' CHECK (owner_module IN ('support', 'sales'));

-- Mensajes entre módulos: ninguno llama directo al otro; cada uno lee los que le tocan.
CREATE TABLE IF NOT EXISTS module_messages (
  id              bigserial PRIMARY KEY,
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  from_module     text NOT NULL CHECK (from_module IN ('support', 'sales')),
  to_module       text NOT NULL CHECK (to_module IN ('support', 'sales')),
  kind            text NOT NULL CHECK (kind IN ('lead_ready', 'not_sales', 'unit_status', 'appointment')),
  conversation_id uuid REFERENCES conversations(id) ON DELETE CASCADE,
  payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  claimed_at      timestamptz,  -- tomado por el módulo que lo atiende; si no termina a tiempo, se vuelve a entregar
  handled_at      timestamptz,  -- atendido: ya no se entrega
  CHECK (from_module <> to_module)
);
CREATE INDEX IF NOT EXISTS module_messages_pending_idx ON module_messages (to_module, id) WHERE handled_at IS NULL;
CREATE INDEX IF NOT EXISTS module_messages_account_idx ON module_messages (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS module_messages_conversation_idx ON module_messages (conversation_id);
