-- Ventas a Meta (Conversions API para mensajes de negocio, vía Zernio): cuando un chat que llegó por un anuncio de
-- WhatsApp termina en venta (su tarjeta del embudo entra a una columna «ganado»), Riverrun le avisa a Meta con un evento
-- Purchase para que el anuncio aprenda a buscar compradores, no solo chats. Ver docs/anuncios.md y src/ads/meta-sales.ts.
--  - `ad_referrals.click_id`: el id del clic (ctwa_clid) que Meta pone en el primer mensaje del chat.
--  - `ad_conversion_settings`: el interruptor por negocio. APAGADO por defecto: sin fila o con enabled = false no se
--    manda nada a Meta.
--  - `ad_conversions`: cada venta que se mandó (o se intentó, o no se pudo mandar y por qué). Una sola por tarjeta.
-- Para deshacerla: DROP TABLE ad_conversions, ad_conversion_settings; ALTER TABLE ad_referrals DROP COLUMN click_id.

ALTER TABLE ad_referrals ADD COLUMN IF NOT EXISTS click_id text NOT NULL DEFAULT '' CHECK (length(click_id) <= 200);

CREATE TABLE IF NOT EXISTS ad_conversion_settings (
  account_id   uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  enabled      boolean NOT NULL DEFAULT false,
  -- Desde cuándo está encendido: solo se mandan ventas de esa fecha en adelante (nunca las de antes).
  enabled_at   timestamptz,
  -- Código de prueba de Meta (pestaña «Eventos de prueba»): con él, los eventos no cuentan para los anuncios.
  test_code    text NOT NULL DEFAULT '' CHECK (test_code ~ '^[A-Za-z0-9_-]{0,40}$'),
  updated_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ad_conversion_settings_updated_by_idx ON ad_conversion_settings (updated_by) WHERE updated_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS ad_conversions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  card_id          bigint NOT NULL REFERENCES pipeline_cards(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  platform_ad_id   text NOT NULL CHECK (length(platform_ad_id) BETWEEN 1 AND 120),
  value            numeric(14, 2) NOT NULL DEFAULT 0 CHECK (value >= 0),
  currency         text NOT NULL DEFAULT '' CHECK (length(currency) <= 3),
  won_at           timestamptz NOT NULL,
  -- pendiente: espera su envío (o su siguiente intento); enviada: Meta la recibió; fallida: no se pudo tras varios
  -- intentos; omitida: no se puede mandar (motivo en last_error) y no se vuelve a intentar.
  status           text NOT NULL DEFAULT 'pendiente' CHECK (status IN ('pendiente', 'enviada', 'fallida', 'omitida')),
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_try_at      timestamptz NOT NULL DEFAULT now(),
  last_error       text NOT NULL DEFAULT '' CHECK (length(last_error) <= 300),
  -- Id de rastreo de Meta (fbtrace_id) y si fue de prueba.
  trace_id         text NOT NULL DEFAULT '' CHECK (length(trace_id) <= 120),
  test             boolean NOT NULL DEFAULT false,
  sent_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ad_conversions_card_idx ON ad_conversions (card_id);
CREATE INDEX IF NOT EXISTS ad_conversions_due_idx ON ad_conversions (account_id, next_try_at) WHERE status = 'pendiente';
CREATE INDEX IF NOT EXISTS ad_conversions_recent_idx ON ad_conversions (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ad_conversions_conversation_idx ON ad_conversions (conversation_id);
