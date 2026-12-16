-- Lecciones y niveles del equipo (etapa 3 de docs/equipo-de-agentes.md, pasos 4 a 6):
--  - `team_lessons`: lecciones que propone el Entrenador con evidencia medida (solo cifras e ids de `team_decisions`) y
--    que el dueño aprueba o rechaza. Cada agente lleva hasta 10 activas (lo revisa el código con la fila del agente
--    bloqueada). Se retiran solas si los resultados las contradicen.
--  - `team_level_proposals`: propuestas del Entrenador para subir un escalón la autonomía de un agente (80 % de aciertos
--    en 20 o más decisiones y su última prueba aprobada). Solo el dueño las aprueba.
--  - `team_level_history`: cada cambio de autonomía con quién y por qué (el dueño, al aprobar o en el panel, o el sistema
--    al bajarlo un escalón porque cayó de 60 %).
-- Todo es por cuenta y se borra con ella. Para deshacerla: DROP TABLE team_level_history, team_level_proposals,
-- team_lessons; y devolver las dos restricciones de abajo a su lista anterior.

CREATE TABLE IF NOT EXISTS team_lessons (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role ~ '^[a-z_]{2,40}$'),
  -- Escrita por el Entrenador con sus palabras, en una línea (sin enlaces, teléfonos, precios ni órdenes de gastar,
  -- publicar, escribir a clientes o cambiar precios: lo revisa src/team/lessons.ts antes de guardarla).
  text            text NOT NULL CHECK (length(text) BETWEEN 10 AND 300 AND position(E'\n' IN text) = 0),
  status          text NOT NULL DEFAULT 'propuesta' CHECK (status IN ('propuesta', 'activa', 'rechazada', 'retirada')),
  -- Sobre qué decisiones medidas se apoya: el tipo de decisión (`team_decisions.kind`) del agente.
  basis_kind      text NOT NULL CHECK (basis_kind ~ '^[a-z_]{2,40}$'),
  -- Solo cifras e ids de decisiones medidas (nunca texto de chats, correos o tareas).
  evidence        jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object' AND length(evidence::text) <= 4000),
  -- La base medida: aciertos y errores de ese tipo antes de activarla (al proponerla y al aprobarla) y después.
  basis           jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(basis) = 'object' AND length(basis::text) <= 2000),
  baseline_rate   numeric(5, 2) CHECK (baseline_rate IS NULL OR (baseline_rate >= 0 AND baseline_rate <= 100)),
  run_id          uuid REFERENCES team_runs(id) ON DELETE SET NULL,
  proposed_at     timestamptz NOT NULL DEFAULT now(),
  decided_at      timestamptz,
  decided_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  activated_at    timestamptz,
  retired_at      timestamptz,
  -- Quién la retiró: el dueño (su id) o, si está vacío con retired_at, el sistema porque los resultados la contradijeron.
  retired_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  retire_reason   text NOT NULL DEFAULT '' CHECK (length(retire_reason) <= 300),
  CHECK (status <> 'propuesta' OR decided_at IS NULL),
  CHECK (status <> 'activa' OR (activated_at IS NOT NULL AND retired_at IS NULL)),
  -- Solo se retira una lección que estuvo activa.
  CHECK (status <> 'retirada' OR (activated_at IS NOT NULL AND retired_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS team_lessons_agent_idx ON team_lessons (account_id, role, status, proposed_at DESC);
CREATE INDEX IF NOT EXISTS team_lessons_active_idx ON team_lessons (account_id, role) WHERE status = 'activa';
-- La misma lección no se propone dos veces mientras espera o está activa.
CREATE UNIQUE INDEX IF NOT EXISTS team_lessons_text_idx ON team_lessons (account_id, role, lower(text)) WHERE status IN ('propuesta', 'activa');
CREATE INDEX IF NOT EXISTS team_lessons_run_idx ON team_lessons (run_id) WHERE run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_lessons_decided_by_idx ON team_lessons (decided_by) WHERE decided_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_lessons_retired_by_idx ON team_lessons (retired_by) WHERE retired_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS team_level_proposals (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role ~ '^[a-z_]{2,40}$'),
  from_autonomy   text NOT NULL CHECK (from_autonomy IN ('read', 'approve', 'reversible')),
  to_autonomy     text NOT NULL CHECK (to_autonomy IN ('read', 'approve', 'reversible')),
  -- `caducada`: el nivel del agente cambió antes de que el dueño decidiera, o pasaron 14 días.
  status          text NOT NULL DEFAULT 'propuesta' CHECK (status IN ('propuesta', 'aprobada', 'rechazada', 'caducada')),
  -- Las cifras con que se propuso: calificación, aciertos, errores y la última prueba (solo números e ids).
  evidence        jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object' AND length(evidence::text) <= 2000),
  run_id          uuid REFERENCES team_runs(id) ON DELETE SET NULL,
  proposed_at     timestamptz NOT NULL DEFAULT now(),
  decided_at      timestamptz,
  decided_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  -- Solo un escalón hacia arriba.
  CHECK ((from_autonomy, to_autonomy) IN (('read', 'approve'), ('approve', 'reversible')))
);
CREATE UNIQUE INDEX IF NOT EXISTS team_level_proposals_pending_idx ON team_level_proposals (account_id, role) WHERE status = 'propuesta';
CREATE INDEX IF NOT EXISTS team_level_proposals_agent_idx ON team_level_proposals (account_id, role, proposed_at DESC);
CREATE INDEX IF NOT EXISTS team_level_proposals_run_idx ON team_level_proposals (run_id) WHERE run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_level_proposals_decided_by_idx ON team_level_proposals (decided_by) WHERE decided_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS team_level_history (
  id              bigserial PRIMARY KEY,
  account_id      uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role ~ '^[a-z_]{2,40}$'),
  from_autonomy   text NOT NULL CHECK (from_autonomy IN ('read', 'approve', 'reversible')),
  to_autonomy     text NOT NULL CHECK (to_autonomy IN ('read', 'approve', 'reversible')),
  -- 'dueno' (aprobó una propuesta o lo cambió en el panel) o 'sistema' (lo bajó por caer de 60 %). Nunca sube solo.
  changed_by      text NOT NULL CHECK (changed_by IN ('dueno', 'sistema')),
  user_id         uuid REFERENCES users(id) ON DELETE SET NULL,
  reason          text NOT NULL CHECK (length(reason) BETWEEN 1 AND 300),
  evidence        jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object' AND length(evidence::text) <= 2000),
  proposal_id     uuid REFERENCES team_level_proposals(id) ON DELETE SET NULL,
  changed_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (from_autonomy <> to_autonomy),
  CHECK (changed_by = 'dueno' OR (from_autonomy, to_autonomy) IN (('approve', 'read'), ('reversible', 'approve')))
);
CREATE INDEX IF NOT EXISTS team_level_history_agent_idx ON team_level_history (account_id, role, changed_at DESC);
CREATE INDEX IF NOT EXISTS team_level_history_user_idx ON team_level_history (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_level_history_proposal_idx ON team_level_history (proposal_id) WHERE proposal_id IS NOT NULL;

-- Las pruebas de un agente también se piden cuando cambian sus lecciones activas.
ALTER TABLE team_evals DROP CONSTRAINT IF EXISTS team_evals_reason_check;
ALTER TABLE team_evals ADD CONSTRAINT team_evals_reason_check CHECK (reason IN ('modelo', 'ficha', 'entrenador', 'dueno', 'lecciones'));

-- Aviso urgente nuevo (lista cerrada URGENT de src/team/contracts.ts): un agente bajó de nivel solo por caer de 60 %.
ALTER TABLE team_digest_items DROP CONSTRAINT IF EXISTS team_digest_items_urgency_check;
ALTER TABLE team_digest_items ADD CONSTRAINT team_digest_items_urgency_check
  CHECK (urgency IS NULL OR urgency IN ('campana_pausada', 'pago_o_precio', 'agente_sin_presupuesto', 'agente_bajo_nivel'));
