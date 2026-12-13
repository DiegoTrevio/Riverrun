-- Contenido (motor creativo, ver docs/motor-creativo.md): fotos de producto, diseños, anuncios y comerciales.
-- Es un complemento de pago por cuenta: lo enciende la plataforma y puede llevar su propio tope de gasto al mes (USD),
-- aparte del presupuesto de IA de la cuenta (que también se respeta: cada trabajo aparta su costo en ai_spend).
ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS creative_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS creative_monthly_usd numeric(12,2) CHECK (creative_monthly_usd IS NULL OR creative_monthly_usd >= 0);

-- Perfil de marca de la cuenta (contrato brand.yaml del motor). `confirmed`: {campo: true|false} por campo con puntos
-- (colors.primary, contact.whatsapp…); al motor solo van los confirmados. `sources`: {campo: {quote, url}}.
CREATE TABLE IF NOT EXISTS creative_brand (
  account_id uuid PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  profile jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(profile) = 'object'),
  confirmed jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(confirmed) = 'object'),
  sources jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(sources) = 'object'),
  logo_path text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Productos: cada uno es un proyecto del motor. Las fotos se guardan del lado de Riverrun y se copian al motor
-- (`photos[].name` es el nombre que les dio el motor; vacío = falta copiarla).
CREATE TABLE IF NOT EXISTS creative_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 5000),
  price text NOT NULL DEFAULT '' CHECK (length(price) <= 60),
  price_before text NOT NULL DEFAULT '' CHECK (length(price_before) <= 60),
  currency text NOT NULL DEFAULT '' CHECK (currency = '' OR currency ~ '^[A-Z]{3}$'),
  subject_type text NOT NULL DEFAULT '' CHECK (length(subject_type) <= 40),
  copy jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(copy) = 'object'),
  specs jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(specs) = 'array'),
  photos jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(photos) = 'array'),
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'shopify', 'motor')),
  source_ref text NOT NULL DEFAULT '' CHECK (length(source_ref) <= 300),
  cutout_status text NOT NULL DEFAULT 'none' CHECK (cutout_status IN ('none', 'pending', 'review', 'approved', 'rejected', 'error')),
  cutout_approved boolean NOT NULL DEFAULT false,
  -- El motor tiene la última versión de los datos (no las fotos: esas llevan su propio nombre del motor).
  motor_synced boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS creative_products_account ON creative_products (account_id, created_at DESC);
-- Un producto importado de la tienda no se duplica al volver a importar.
CREATE UNIQUE INDEX IF NOT EXISTS creative_products_source_ref ON creative_products (account_id, source, source_ref) WHERE source_ref <> '';

-- Trabajos del motor. `reserved_usd` es lo apartado del presupuesto (el peor caso del estimado); al terminar se liquida
-- con `spent_usd` (lo que cobró el motor) y lo demás vuelve. `ai_spend_id` es la reserva (null en trabajos gratis).
CREATE TABLE IF NOT EXISTS creative_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  product_id uuid REFERENCES creative_products(id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN ('marca', 'recorte', 'imagenes', 'disenos', 'anuncios', 'video_anuncio', 'comercial')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'error', 'canceled')),
  options jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(options) = 'object'),
  estimate_usd numeric(14,6) NOT NULL DEFAULT 0 CHECK (estimate_usd >= 0),
  worst_usd numeric(14,6) NOT NULL DEFAULT 0 CHECK (worst_usd >= 0),
  reserved_usd numeric(14,6) NOT NULL DEFAULT 0 CHECK (reserved_usd >= 0),
  spent_usd numeric(14,6) CHECK (spent_usd IS NULL OR spent_usd >= 0),
  charged_usd numeric(14,6) CHECK (charged_usd IS NULL OR charged_usd >= 0),
  ai_spend_id uuid REFERENCES ai_spend(id) ON DELETE SET NULL,
  motor_job_id text CHECK (motor_job_id IS NULL OR length(motor_job_id) BETWEEN 1 AND 200),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  progress real NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 1),
  log jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(log) = 'array'),
  error jsonb CHECK (error IS NULL OR jsonb_typeof(error) = 'object'),
  -- Intentos seguidos sin poder hablar con el motor; al pasar el tope el trabajo termina en error y se libera lo apartado.
  poll_failures integer NOT NULL DEFAULT 0 CHECK (poll_failures >= 0),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  settled_at timestamptz,
  CHECK (reserved_usd <= worst_usd + 0.000001),
  CHECK (charged_usd IS NULL OR charged_usd <= reserved_usd + 0.000001),
  CHECK ((kind = 'marca') = (product_id IS NULL) OR status IN ('done', 'error', 'canceled')),
  UNIQUE (account_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS creative_jobs_account ON creative_jobs (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS creative_jobs_product ON creative_jobs (product_id, created_at DESC) WHERE product_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS creative_jobs_open ON creative_jobs (created_at) WHERE status IN ('queued', 'running');
CREATE INDEX IF NOT EXISTS creative_jobs_spend ON creative_jobs (ai_spend_id) WHERE ai_spend_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS creative_jobs_user ON creative_jobs (created_by) WHERE created_by IS NOT NULL;
-- Un solo trabajo abierto por producto (el motor también lo exige: `busy`).
CREATE UNIQUE INDEX IF NOT EXISTS creative_jobs_one_open ON creative_jobs (product_id) WHERE status IN ('queued', 'running') AND product_id IS NOT NULL;
-- Una sola importación de marca abierta por cuenta (no tiene producto, así que el índice de arriba no la cubre).
CREATE UNIQUE INDEX IF NOT EXISTS creative_jobs_one_brand ON creative_jobs (account_id) WHERE kind = 'marca' AND status IN ('queued', 'running');
-- La revisión periódica busca trabajos abiertos sin su tarea de sondeo pendiente (creative/jobs.ts, ensurePolls).
CREATE INDEX IF NOT EXISTS jobs_creative_poll ON jobs ((payload->>'creative_job_id')) WHERE type = 'creative_poll' AND status IN ('pending', 'running');

-- Piezas que produjo un trabajo, copiadas del motor a la carpeta de la cuenta (con su huella verificada).
CREATE TABLE IF NOT EXISTS creative_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES creative_jobs(id) ON DELETE CASCADE,
  product_id uuid REFERENCES creative_products(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('image', 'video', 'zip', 'csv', 'json')),
  platform text NOT NULL DEFAULT '' CHECK (length(platform) <= 40),
  format text NOT NULL DEFAULT '' CHECK (length(format) <= 80),
  motor_output_id text NOT NULL CHECK (length(motor_output_id) BETWEEN 1 AND 300),
  motor_path text NOT NULL DEFAULT '' CHECK (length(motor_path) <= 500),
  file_path text NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint NOT NULL CHECK (bytes >= 0),
  meta jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(meta) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, motor_output_id)
);
CREATE INDEX IF NOT EXISTS creative_assets_account ON creative_assets (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS creative_assets_product ON creative_assets (product_id, created_at DESC) WHERE product_id IS NOT NULL;
