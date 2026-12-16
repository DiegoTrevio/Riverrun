-- Estructura del equipo de agentes (etapa 1 de docs/equipo-de-agentes.md, «Cómo funciona en Riverrun»):
--  - El Reporte semanal se junta con el Jefe: sus filas pasan al Jefe sin perder lo que el dueño eligió.
--  - El Probador pasa a Probador de creativos (solo consulta y horario diario); sus notas de pruebas del agente de
--    WhatsApp pasan a Calidad de chats, que ahora tiene esas pruebas.
--  - El Auditor corre cada hora.
--  - Ventas que anota el Vendedor con su anuncio de origen (`team_sales`) y lo que espera al dueño para su resumen
--    diario (`team_digest_items`).
-- Se puede volver a correr: cada paso revisa lo que ya hizo.

-- 1. Reporte → Jefe. Si la cuenta no tenía Jefe, el Jefe toma la fila del Reporte (encendido, tope y modelo) con su
-- horario diario y la autonomía más baja (solo consulta; el dueño la puede subir). Si ya tenía Jefe, se respeta como
-- está. La conversación del Copiloto del Reporte queda como historial; el Jefe usa la suya.
INSERT INTO team_agents (account_id, role, enabled, enabled_at, model, schedule, monthly_budget_usd, autonomy, updated_by, updated_at)
SELECT r.account_id, 'jefe', r.enabled, r.enabled_at, r.model, '{"kind": "daily", "hour": 8}'::jsonb, r.monthly_budget_usd, 'read', r.updated_by, now()
  FROM team_agents r
 WHERE r.role = 'reporte'
ON CONFLICT (account_id, role) DO NOTHING;

-- Sus notas (lo que aprendió del dueño, p. ej. «prefiere cifras en pesos») pasan al Jefe; el Jefe guarda las 50 más nuevas.
UPDATE team_memory SET role = 'jefe' WHERE role = 'reporte';

-- Lo que esperaba en su bandeja (hallazgos) pasa a la del Jefe, que también los recibe; lo que estaba tomado vuelve a la
-- bandeja para que el Jefe lo tome.
UPDATE team_tasks SET to_agent = 'jefe', status = CASE WHEN status = 'claimed' THEN 'open' ELSE status END, lease_until = NULL,
       updated_at = now()
 WHERE to_agent = 'reporte' AND status IN ('open', 'claimed', 'waiting');

DELETE FROM team_agents WHERE role = 'reporte';

-- 2. Probador → Probador de creativos. Su autonomía máxima ahora es solo consulta y trabaja a diario (antes, solo con
-- tareas). Lo que tenía en la bandeja era sobre el agente de WhatsApp: se cancela con su motivo (quien lo mandó se entera
-- al ver la tarea); sus notas pasan a Calidad de chats.
UPDATE team_agents SET autonomy = 'read', updated_at = now() WHERE role = 'probador' AND autonomy <> 'read';
UPDATE team_agents SET schedule = '{"kind": "daily", "hour": 11}'::jsonb, updated_at = now()
 WHERE role = 'probador' AND schedule = '{"kind": "off"}'::jsonb;
UPDATE team_tasks SET status = 'cancelled', lease_until = NULL, finished_at = now(), updated_at = now(),
       error = 'El Probador ahora prueba creativos; las pruebas del agente de WhatsApp las hace Calidad de chats.'
 WHERE to_agent = 'probador' AND kind = 'plan' AND status IN ('open', 'claimed', 'waiting');
UPDATE team_memory SET role = 'calidad_chats' WHERE role = 'probador';

-- Nadie guarda más de 50 notas (el Jefe y Calidad pudieron recibir notas de otro).
DELETE FROM team_memory m USING (
  SELECT id, row_number() OVER (PARTITION BY account_id, role ORDER BY created_at DESC, id DESC) AS n FROM team_memory WHERE role IN ('jefe', 'calidad_chats')
) old
 WHERE m.id = old.id AND old.n > 50;

-- 3. El Auditor corre cada hora (antes, cada día a las 7); un horario que el dueño cambió se respeta.
UPDATE team_agents SET schedule = '{"kind": "hourly"}'::jsonb, updated_at = now()
 WHERE role = 'auditor' AND schedule = '{"kind": "daily", "hour": 7}'::jsonb;

-- 4. Ventas que anota el Vendedor: una por tarjeta del embudo que llegó a una columna «ganado», con el anuncio del que
-- vino el chat (si vino de uno) y, cuando la mide el Auditor, la decisión del revisor que estaba vigente para ese anuncio.
CREATE TABLE IF NOT EXISTS team_sales (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  card_id          bigint NOT NULL REFERENCES pipeline_cards(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  value            numeric(14, 2) NOT NULL DEFAULT 0 CHECK (value >= 0),
  currency         text NOT NULL DEFAULT '' CHECK (length(currency) <= 3),
  -- Cuando la tarjeta entró a la columna «ganado».
  won_at           timestamptz NOT NULL,
  -- El anuncio de Meta que trajo el chat (ad_referrals), el borrador de Riverrun que lo lanzó y su nombre.
  platform_ad_id   text CHECK (platform_ad_id IS NULL OR length(platform_ad_id) BETWEEN 1 AND 120),
  draft_id         uuid REFERENCES ad_whatsapp_drafts(id) ON DELETE SET NULL,
  ad_name          text NOT NULL DEFAULT '' CHECK (length(ad_name) <= 200),
  -- La tarea `venta` que se le pasó al Auditor, y lo que él midió.
  task_id          uuid REFERENCES team_tasks(id) ON DELETE SET NULL,
  judgment_id      bigint REFERENCES ad_judgments(id) ON DELETE SET NULL,
  measured_at      timestamptz,
  recorded_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS team_sales_card_idx ON team_sales (card_id);
CREATE INDEX IF NOT EXISTS team_sales_account_idx ON team_sales (account_id, won_at DESC);
CREATE INDEX IF NOT EXISTS team_sales_conversation_idx ON team_sales (conversation_id);
CREATE INDEX IF NOT EXISTS team_sales_draft_idx ON team_sales (draft_id) WHERE draft_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_sales_task_idx ON team_sales (task_id) WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_sales_judgment_idx ON team_sales (judgment_id) WHERE judgment_id IS NOT NULL;

-- 5. Lo que el equipo le dice al dueño. `aprobacion`, `campana_lista` y `hallazgo` esperan (sent_at vacío) al resumen
-- diario que se manda en el turno del Jefe; `urgente` se manda en el momento y queda anotado (sent_at) para no repetirlo;
-- `resumen` anota cada resumen mandado (uno al día como mucho).
CREATE TABLE IF NOT EXISTS team_digest_items (
  id          bigserial PRIMARY KEY,
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('aprobacion', 'campana_lista', 'hallazgo', 'urgente', 'resumen')),
  urgency     text CHECK (urgency IS NULL OR urgency IN ('campana_pausada', 'pago_o_precio', 'agente_sin_presupuesto')),
  -- Quién lo manda: la clave del agente o 'sistema'.
  source      text NOT NULL CHECK (source ~ '^[a-z_]{2,40}$'),
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  body        text NOT NULL DEFAULT '' CHECK (length(body) <= 2000),
  link        text NOT NULL DEFAULT '' CHECK (length(link) <= 200),
  -- Para no repetir un aviso urgente (p. ej. el mismo agente sin presupuesto el mismo día).
  dedupe_key  text CHECK (dedupe_key IS NULL OR length(dedupe_key) <= 200),
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz
);
CREATE INDEX IF NOT EXISTS team_digest_items_pending_idx ON team_digest_items (account_id, created_at) WHERE sent_at IS NULL;
CREATE INDEX IF NOT EXISTS team_digest_items_dedupe_idx ON team_digest_items (account_id, dedupe_key, created_at DESC) WHERE dedupe_key IS NOT NULL;
