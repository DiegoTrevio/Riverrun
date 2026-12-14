-- Capa de proveedores: cada negocio conecta servicios externos (por ahora, su inventario de EasyBroker) con su llave.
-- La llave se guarda cifrada; el estado de la última sincronización queda aquí para avisar si falla.
CREATE TABLE IF NOT EXISTS provider_connections (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  function         text NOT NULL CHECK (function IN ('inventory')),
  provider         text NOT NULL CHECK (provider ~ '^[a-z][a-z0-9_]{1,39}$'),
  secret           text NOT NULL DEFAULT '',
  auto_sync        boolean NOT NULL DEFAULT true,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ok', 'error')),
  last_error       text NOT NULL DEFAULT '' CHECK (char_length(last_error) <= 500),
  last_result      jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_sync_at     timestamptz,
  sync_started_at  timestamptz,
  -- Quién tiene la sincronización en curso: renueva sync_started_at mientras avanza y solo ella la puede cerrar.
  sync_token       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, provider)
);
CREATE INDEX IF NOT EXISTS provider_connections_due_idx ON provider_connections (last_sync_at NULLS FIRST) WHERE auto_sync;

-- De dónde viene cada unidad: '' si se capturó en Riverrun; el proveedor si se importó. Así una sincronización solo
-- apaga lo suyo cuando desaparece del proveedor, y nunca toca lo que el negocio capturó a mano.
ALTER TABLE price_items
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT '' CHECK (char_length(source) <= 40),
  -- Versión que dio el proveedor la última vez (su fecha de cambio): si no cambió, no se vuelve a pedir el detalle.
  ADD COLUMN IF NOT EXISTS source_version text NOT NULL DEFAULT '' CHECK (char_length(source_version) <= 100),
  -- true si la apagó la sincronización (el proveedor dejó de publicarla): solo esas se vuelven a encender solas. Una
  -- unidad que el negocio apagó a mano se queda apagada.
  ADD COLUMN IF NOT EXISTS synced_off boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS price_items_source_idx ON price_items (account_id, source) WHERE source <> '';

-- De qué dirección vino cada foto importada, para no bajarla dos veces.
ALTER TABLE price_item_photos
  ADD COLUMN IF NOT EXISTS source_url text NOT NULL DEFAULT '' CHECK (char_length(source_url) <= 1000);
