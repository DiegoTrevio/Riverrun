-- Avisos al Vendedor (el que contesta en WhatsApp): lo que hallan Calidad de chats e Inventario y precios deja de ser
-- solo una nota y cambia lo que dice el Vendedor. Ver src/team/seller-notices.ts y docs/equipo-de-agentes.md.
--  - `regla` (Calidad de chats): algo que el Vendedor debe hacer distinto, con al menos 2 chats como prueba. Espera el
--    sí del dueño.
--  - `inventario` (Inventario y precios): algo del inventario que el Vendedor debe tener presente, con al menos una
--    pieza como prueba. Espera el sí del dueño. Caduca a los 14 días.
-- Aparte (sin fila aquí): si un chat llegó por un anuncio cuya foto o video es de una pieza del inventario que ya está
-- apartada o vendida, Riverrun se lo dice al Vendedor en ese chat por su cuenta, mientras siga así.
-- Un aviso nunca cambia precios, reglas del negocio ni cuándo pasar con una persona. Todo es por cuenta y se borra con
-- ella. Para deshacerla: DROP TABLE seller_notices.

CREATE TABLE IF NOT EXISTS seller_notices (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  from_role       text NOT NULL CHECK (from_role IN ('calidad_chats', 'inventario_precios')),
  kind            text NOT NULL CHECK (kind IN ('regla', 'inventario')),
  -- Una línea, revisada por src/team/seller-notices.ts (sin enlaces, teléfonos, cantidades, descuentos ni órdenes de
  -- cobrar, escribir a clientes o saltarse reglas).
  text            text NOT NULL CHECK (length(text) BETWEEN 10 AND 300 AND position(E'\n' IN text) = 0),
  -- Solo para los chats que llegaron por este anuncio (vacío: para todos los chats).
  platform_ad_id  text CHECK (platform_ad_id IS NULL OR length(platform_ad_id) BETWEEN 1 AND 120),
  status          text NOT NULL DEFAULT 'propuesto' CHECK (status IN ('propuesto', 'activo', 'rechazado', 'retirado')),
  -- Solo ids (chats o piezas), nunca texto de los chats.
  evidence        jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object' AND length(evidence::text) <= 2000),
  run_id          uuid REFERENCES team_runs(id) ON DELETE SET NULL,
  proposed_at     timestamptz NOT NULL DEFAULT now(),
  decided_at      timestamptz,
  decided_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  activated_at    timestamptz,
  expires_at      timestamptz,
  retired_at      timestamptz,
  retired_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  retire_reason   text NOT NULL DEFAULT '' CHECK (length(retire_reason) <= 300),
  CHECK ((kind = 'regla') = (from_role = 'calidad_chats')),
  CHECK (status <> 'propuesto' OR decided_at IS NULL),
  CHECK (status <> 'activo' OR (activated_at IS NOT NULL AND retired_at IS NULL)),
  CHECK (status <> 'retirado' OR (activated_at IS NOT NULL AND retired_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS seller_notices_account_idx ON seller_notices (account_id, status, proposed_at DESC);
CREATE INDEX IF NOT EXISTS seller_notices_active_idx ON seller_notices (account_id) WHERE status = 'activo';
-- El mismo aviso no se manda dos veces mientras espera o está activo.
CREATE UNIQUE INDEX IF NOT EXISTS seller_notices_text_idx ON seller_notices (account_id, lower(text)) WHERE status IN ('propuesto', 'activo');
CREATE INDEX IF NOT EXISTS seller_notices_run_idx ON seller_notices (run_id) WHERE run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS seller_notices_decided_by_idx ON seller_notices (decided_by) WHERE decided_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS seller_notices_retired_by_idx ON seller_notices (retired_by) WHERE retired_by IS NOT NULL;
