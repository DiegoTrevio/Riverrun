-- Inventario de unidades (casas, autos): cada concepto de la lista de precios puede ser una unidad con estado,
-- ubicación, enlace de su ficha y fotos reales. Lo que no está disponible deja de ofrecerse en el chat.
ALTER TABLE price_items
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'reserved', 'sold')),
  ADD COLUMN IF NOT EXISTS location text NOT NULL DEFAULT '' CHECK (char_length(location) <= 200),
  ADD COLUMN IF NOT EXISTS listing_url text NOT NULL DEFAULT '' CHECK (char_length(listing_url) <= 500),
  ADD COLUMN IF NOT EXISTS status_changed_at timestamptz;

-- Fotos de la unidad, en orden; vienen de los archivos de la cuenta (solo imágenes, lo revisa el servidor).
CREATE TABLE IF NOT EXISTS price_item_photos (
  item_id       uuid NOT NULL REFERENCES price_items(id) ON DELETE CASCADE,
  attachment_id uuid NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  sort          integer NOT NULL DEFAULT 0,
  PRIMARY KEY (item_id, attachment_id)
);
CREATE INDEX IF NOT EXISTS price_item_photos_attachment_idx ON price_item_photos (attachment_id);
