-- Equipo de agentes (docs/equipo-de-agentes.md): 13 agentes por negocio, cada uno independiente (su ficha, sus
-- herramientas, su autonomía, su memoria, su horario, su tope de gasto y su historial) que trabajan juntos por una bandeja
-- de tareas con contratos (src/team/contracts.ts). Ningún agente depende de que otro esté corriendo: el trabajo espera en
-- la bandeja, se reintenta o caduca, y quien lo mandó (o el dueño) lo ve.

-- La configuración de cada agente en cada negocio. Sin fila = apagado con los valores del catálogo (src/team/catalog.ts).
CREATE TABLE IF NOT EXISTS team_agents (
  account_id          uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role                text NOT NULL CHECK (role ~ '^[a-z_]{2,40}$'),
  enabled             boolean NOT NULL DEFAULT false,
  -- Cuándo se encendió por última vez: un horario solo cuenta desde entonces (no corre por las semanas que estuvo apagado).
  enabled_at          timestamptz,
  -- Modelo de IA propio (vacío: el del Copiloto).
  model               text CHECK (model IS NULL OR length(model) BETWEEN 2 AND 120),
  -- {"kind": "off"} | {"kind": "daily", "hour": 8} | {"kind": "weekly", "day": "mon", "hour": 9}, en la zona del negocio.
  schedule            jsonb NOT NULL DEFAULT '{"kind": "off"}',
  monthly_budget_usd  numeric NOT NULL DEFAULT 5 CHECK (monthly_budget_usd >= 0 AND monthly_budget_usd <= 10000),
  -- Nunca más que la del catálogo (lo revisa la ruta): read, approve o reversible.
  autonomy            text NOT NULL DEFAULT 'approve' CHECK (autonomy IN ('read', 'approve', 'reversible')),
  -- Conversación del Copiloto donde quedan sus propuestas («Equipo: Contenido»).
  thread_id           uuid REFERENCES copilot_threads(id) ON DELETE SET NULL,
  -- Mientras corre: el mismo agente nunca corre dos veces a la vez (vence solo si el proceso se cae).
  running_until       timestamptz,
  updated_by          uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, role)
);
CREATE INDEX IF NOT EXISTS team_agents_enabled_idx ON team_agents (enabled, account_id) WHERE enabled;
CREATE INDEX IF NOT EXISTS team_agents_thread_idx ON team_agents (thread_id) WHERE thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_agents_updated_by_idx ON team_agents (updated_by) WHERE updated_by IS NOT NULL;

-- Memoria de cada agente: notas cortas que solo él guarda y lee (las 50 más nuevas).
CREATE TABLE IF NOT EXISTS team_memory (
  id          bigserial PRIMARY KEY,
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role ~ '^[a-z_]{2,40}$'),
  note        text NOT NULL CHECK (length(note) BETWEEN 1 AND 500),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS team_memory_agent_idx ON team_memory (account_id, role, created_at DESC);

-- La bandeja: tareas tipadas de un agente (o del dueño) a otro. `waiting`: su agente pasó partes a otros y espera sus
-- resultados; al terminar todas, vuelve a `open` para que la retome. `lease_until`: una tarea tomada cuyo plazo venció
-- (el proceso se cayó o se trabó) vuelve a `open` y cuenta como intento.
CREATE TABLE IF NOT EXISTS team_tasks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind ~ '^[a-z_]{2,40}$'),
  -- 'owner' (el dueño), 'sistema' (avisos) o la clave de un agente.
  from_agent    text NOT NULL CHECK (from_agent ~ '^[a-z_]{2,40}$'),
  to_agent      text NOT NULL CHECK (to_agent ~ '^[a-z_]{2,40}$'),
  title         text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  payload       jsonb NOT NULL DEFAULT '{}',
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'waiting', 'done', 'failed', 'cancelled', 'expired')),
  attempts      integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts  integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  lease_until   timestamptz,
  due_at        timestamptz,
  expires_at    timestamptz,
  parent_id     uuid REFERENCES team_tasks(id) ON DELETE SET NULL,
  result        jsonb,
  error         text NOT NULL DEFAULT '' CHECK (length(error) <= 500),
  created_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);
CREATE INDEX IF NOT EXISTS team_tasks_inbox_idx ON team_tasks (account_id, to_agent, status, created_at);
CREATE INDEX IF NOT EXISTS team_tasks_sent_idx ON team_tasks (account_id, from_agent, created_at DESC);
CREATE INDEX IF NOT EXISTS team_tasks_recent_idx ON team_tasks (account_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS team_tasks_lease_idx ON team_tasks (lease_until) WHERE status = 'claimed';
CREATE INDEX IF NOT EXISTS team_tasks_expires_idx ON team_tasks (expires_at) WHERE status IN ('open', 'waiting');
CREATE INDEX IF NOT EXISTS team_tasks_parent_idx ON team_tasks (parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS team_tasks_created_by_idx ON team_tasks (created_by) WHERE created_by IS NOT NULL;

-- Historial: cada vez que un agente corre (o se saltó, con el porqué), con lo que gastó.
CREATE TABLE IF NOT EXISTS team_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role         text NOT NULL CHECK (role ~ '^[a-z_]{2,40}$'),
  task_id      uuid REFERENCES team_tasks(id) ON DELETE SET NULL,
  trigger      text NOT NULL CHECK (trigger IN ('horario', 'tarea', 'manual')),
  status       text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'error', 'skipped')),
  cost_usd     numeric NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
  tokens       integer NOT NULL DEFAULT 0 CHECK (tokens >= 0),
  steps        integer NOT NULL DEFAULT 0 CHECK (steps >= 0),
  summary      text NOT NULL DEFAULT '' CHECK (length(summary) <= 1000),
  error        text NOT NULL DEFAULT '' CHECK (length(error) <= 500),
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);
CREATE INDEX IF NOT EXISTS team_runs_agent_idx ON team_runs (account_id, role, started_at DESC);
CREATE INDEX IF NOT EXISTS team_runs_task_idx ON team_runs (task_id) WHERE task_id IS NOT NULL;

-- Los agentes llaman a las rutas del panel con una sesión propia del dueño (via 'team'), como las llaves MCP.
ALTER TABLE user_sessions DROP CONSTRAINT IF EXISTS user_sessions_via_check;
ALTER TABLE user_sessions ADD CONSTRAINT user_sessions_via_check
  CHECK (via IN ('password', 'google', 'invite', 'signup', 'password_change', 'mcp', 'team'));

-- Lo que hace un agente del equipo queda en un turno propio del Copiloto (origen 'team'), con sus tarjetas.
ALTER TABLE copilot_turns DROP CONSTRAINT IF EXISTS copilot_turns_origin_check;
ALTER TABLE copilot_turns ADD CONSTRAINT copilot_turns_origin_check CHECK (origin IN ('user', 'continuation', 'mcp', 'team'));
