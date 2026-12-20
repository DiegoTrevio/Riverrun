-- Piezas subidas a mano para anuncios a WhatsApp (sin depender del motor creativo): permiten que un negocio sin
-- motor creativo (o con fotos/videos propios listos) suba imágenes JPG/PNG/WEBP o videos MP4 directo en Anuncios y
-- los use en borradores, revisiones con Meta y con el Equipo de agentes.
--
-- Para deshacerla: DELETE FROM creative_assets WHERE job_id IS NULL; DROP INDEX IF EXISTS creative_assets_manual_unique;
-- ALTER TABLE creative_assets ALTER COLUMN job_id SET NOT NULL.

ALTER TABLE creative_assets ALTER COLUMN job_id DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS creative_assets_manual_unique
  ON creative_assets (account_id, motor_output_id)
  WHERE job_id IS NULL;
