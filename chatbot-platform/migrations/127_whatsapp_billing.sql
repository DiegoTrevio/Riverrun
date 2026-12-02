-- WhatsApp Business: Meta cobra los mensajes a la tarjeta del negocio. Queda registrado quién aceptó el aviso, cuándo,
-- por dónde (panel o enlace de conexión) y qué versión de precios vio.
CREATE TABLE IF NOT EXISTS whatsapp_billing_acceptances (
  id bigserial PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  via text NOT NULL CHECK (via IN ('panel', 'link')),
  version text NOT NULL,
  ip text NOT NULL DEFAULT '',
  user_agent text NOT NULL DEFAULT '',
  accepted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS whatsapp_billing_acceptances_account ON whatsapp_billing_acceptances (account_id, accepted_at DESC);
CREATE INDEX IF NOT EXISTS whatsapp_billing_acceptances_user ON whatsapp_billing_acceptances (user_id) WHERE user_id IS NOT NULL;

-- Última vez que se avisó que Meta rechazó mensajes del número por falta de pago (un aviso al día).
ALTER TABLE social_accounts ADD COLUMN IF NOT EXISTS meta_payment_issue_at timestamptz;
