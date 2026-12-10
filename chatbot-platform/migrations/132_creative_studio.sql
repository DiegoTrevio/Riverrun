-- Contenido: estudio de imagen (docs/motor-creativo.md). Trabajos nuevos del motor: ideas, variaciones, clonar,
-- traducir y editar. El hilo de video agrega los suyos en otra migración; las dos recrean la misma lista completa para
-- que el orden en que corran no importe.
ALTER TABLE creative_jobs DROP CONSTRAINT IF EXISTS creative_jobs_kind_check;
ALTER TABLE creative_jobs ADD CONSTRAINT creative_jobs_kind_check CHECK (kind IN (
  'marca', 'recorte', 'imagenes', 'disenos', 'anuncios', 'video_anuncio', 'comercial',
  'ideas', 'variaciones', 'clonar', 'traducir', 'editar',
  'video_ideas', 'video_guion', 'video_presentador', 'video_clonar', 'video_variaciones', 'video_traducir'
));

-- Ideas que propuso el motor para un producto (trabajo `ideas`). El negocio guarda o descarta cada una; con una idea
-- guardada pide variaciones (su `pedido` se vuelve el pedido de ese trabajo). Nunca traen precios ni cifras inventadas.
CREATE TABLE IF NOT EXISTS creative_ideas (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  product_id uuid REFERENCES creative_products(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES creative_jobs(id) ON DELETE CASCADE,
  position int NOT NULL CHECK (position BETWEEN 0 AND 20),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
  angle text NOT NULL DEFAULT '' CHECK (length(angle) <= 300),
  brief text NOT NULL CHECK (length(brief) BETWEEN 1 AND 1500),
  copy jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(copy) = 'object'),
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'saved', 'discarded')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, position)
);
CREATE INDEX IF NOT EXISTS creative_ideas_account ON creative_ideas (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS creative_ideas_product ON creative_ideas (product_id) WHERE product_id IS NOT NULL;
