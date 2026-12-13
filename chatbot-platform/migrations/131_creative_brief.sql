-- Contenido: lo que pide el negocio para las fotos y videos de un producto («en una terraza al atardecer, para Día de las
-- Madres»), en sus palabras. El motor lo vuelve dirección de arte para cada pieza (docs/motor-creativo.md).
ALTER TABLE creative_products
  ADD COLUMN IF NOT EXISTS brief text NOT NULL DEFAULT '' CHECK (length(brief) <= 1500);
