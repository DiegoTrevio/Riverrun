-- Contenido toma productos del inventario del bot (la lista de precios con sus fotos): cada concepto traído queda como
-- producto de Contenido con `source = 'inventario'` y `source_ref` = id del concepto, así traerlo otra vez actualiza el
-- mismo producto (nombre, precio y fotos nuevas) en lugar de duplicarlo.
ALTER TABLE creative_products DROP CONSTRAINT IF EXISTS creative_products_source_check;
ALTER TABLE creative_products ADD CONSTRAINT creative_products_source_check CHECK (source IN ('manual', 'shopify', 'motor', 'inventario'));
