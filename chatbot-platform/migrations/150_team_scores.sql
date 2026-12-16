-- Medir y calificar al equipo (etapa 2 de docs/equipo-de-agentes.md, pasos 1 a 3):
--  - `team_decisions`: cada decisión que tomó un agente (o el revisor de campañas por el Auditor) y, cuando se puede
--    medir, si fue acierto, error o neutral, quién la midió y con qué cifras (src/team/measure.ts).
--  - `team_scores`: la foto diaria del porcentaje de aciertos de cada agente en 30 días (la escribe el Entrenador).
--  - `team_evals`: las pruebas fijas de cada agente de IA (src/team/evals.ts) y su resultado.
-- Nada de esto cambia lo que un agente puede hacer. Todo es por cuenta.
-- Para deshacerla: DROP TABLE team_evals, team_scores, team_decisions (nada más depende de ellas).

CREATE TABLE IF NOT EXISTS team_decisions (
  id           bigserial PRIMARY KEY,
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role         text NOT NULL CHECK (role ~ '^[a-z_]{2,40}$'),
  -- El turno del agente en que se tomó (si se sabe).
  run_id       uuid REFERENCES team_runs(id) ON DELETE SET NULL,
  -- De dónde salió: un juicio del revisor de campañas, una tarea del equipo, una propuesta al dueño o un chat calificado.
  -- (source, source_id) no se repite: anotar dos veces la misma decisión no hace nada.
  source       text NOT NULL CHECK (source IN ('juicio_anuncio', 'tarea', 'propuesta', 'chat_calificado')),
  source_id    text NOT NULL CHECK (length(source_id) BETWEEN 1 AND 120),
  kind         text NOT NULL CHECK (kind ~ '^[a-z_]{2,40}$'),
  summary      text NOT NULL DEFAULT '' CHECK (length(summary) <= 200),
  -- Sobre qué decidió: un anuncio (borrador), una tarjeta del embudo, una conversación, una tarea, una propuesta o una prueba.
  target_kind  text CHECK (target_kind IS NULL OR target_kind IN ('anuncio', 'tarjeta', 'conversacion', 'tarea', 'accion', 'prueba')),
  target_id    text CHECK (target_id IS NULL OR length(target_id) BETWEEN 1 AND 120),
  made_at      timestamptz NOT NULL,
  -- El resultado: vacío mientras no se puede medir (o nunca, si no hay nada medible).
  outcome      text CHECK (outcome IS NULL OR outcome IN ('acierto', 'error', 'neutral')),
  measured_at  timestamptz,
  -- Quién lo midió: la clave de un agente, 'dueno' (aprobó o rechazó) o 'regla'.
  measured_by  text CHECK (measured_by IS NULL OR measured_by ~ '^[a-z_]{2,40}$'),
  -- La regla de medición que decidió (src/team/measure.ts).
  rule         text CHECK (rule IS NULL OR length(rule) <= 40),
  -- Solo cifras e ids (nunca texto de chats, correos o tareas).
  evidence     jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence) = 'object' AND length(evidence::text) <= 2000),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((outcome IS NULL) = (measured_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS team_decisions_source_idx ON team_decisions (account_id, source, source_id);
CREATE INDEX IF NOT EXISTS team_decisions_agent_idx ON team_decisions (account_id, role, made_at DESC);
CREATE INDEX IF NOT EXISTS team_decisions_pending_idx ON team_decisions (account_id, made_at) WHERE outcome IS NULL;
CREATE INDEX IF NOT EXISTS team_decisions_run_idx ON team_decisions (run_id) WHERE run_id IS NOT NULL;

-- La calificación de cada agente cada día (aciertos ÷ (aciertos + errores) en 30 días); `rate` vacío con menos de 20
-- decisiones medidas («sin datos suficientes»).
CREATE TABLE IF NOT EXISTS team_scores (
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role         text NOT NULL CHECK (role ~ '^[a-z_]{2,40}$'),
  day          date NOT NULL,
  aciertos     integer NOT NULL DEFAULT 0 CHECK (aciertos >= 0),
  errores      integer NOT NULL DEFAULT 0 CHECK (errores >= 0),
  neutrales    integer NOT NULL DEFAULT 0 CHECK (neutrales >= 0),
  pendientes   integer NOT NULL DEFAULT 0 CHECK (pendientes >= 0),
  rate         numeric(5, 2) CHECK (rate IS NULL OR (rate >= 0 AND rate <= 100)),
  computed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, role, day)
);

-- Las pruebas fijas de un agente de IA: se piden al cambiarle el modelo o la ficha (o a mano) y las corre el Entrenador.
CREATE TABLE IF NOT EXISTS team_evals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role          text NOT NULL CHECK (role ~ '^[a-z_]{2,40}$'),
  reason        text NOT NULL CHECK (reason IN ('modelo', 'ficha', 'entrenador', 'dueno')),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'passed', 'failed', 'error')),
  model         text CHECK (model IS NULL OR length(model) <= 120),
  -- Huella de la ficha con la que se corrió (si cambia, hace falta correrlas de nuevo).
  ficha_hash    text CHECK (ficha_hash IS NULL OR length(ficha_hash) <= 64),
  passed        integer NOT NULL DEFAULT 0 CHECK (passed >= 0),
  total         integer NOT NULL DEFAULT 0 CHECK (total >= 0),
  -- Por caso: nombre, si pasó y qué revisión falló (sin el texto del modelo).
  results       jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(results) = 'array' AND length(results::text) <= 8000),
  error         text NOT NULL DEFAULT '' CHECK (length(error) <= 500),
  cost_usd      numeric NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  run_id        uuid REFERENCES team_runs(id) ON DELETE SET NULL,
  requested_by  uuid REFERENCES users(id) ON DELETE SET NULL,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  started_at    timestamptz,
  finished_at   timestamptz,
  -- Cuándo el Entrenador le avisó al Jefe (o al dueño) de que falló (una sola vez).
  reported_at   timestamptz
);
CREATE INDEX IF NOT EXISTS team_evals_agent_idx ON team_evals (account_id, role, requested_at DESC);
-- Una sola prueba pendiente por agente: pedirla otra vez no la duplica.
CREATE UNIQUE INDEX IF NOT EXISTS team_evals_pending_idx ON team_evals (account_id, role) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS team_evals_run_idx ON team_evals (run_id) WHERE run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_evals_requested_by_idx ON team_evals (requested_by) WHERE requested_by IS NOT NULL;
