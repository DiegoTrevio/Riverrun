-- Indicaciones de una campaña de redes: lo que el negocio pide para todas sus publicaciones (y lo que no debe aparecer).
ALTER TABLE social_campaigns ADD COLUMN IF NOT EXISTS guidelines text NOT NULL DEFAULT '' CHECK (length(guidelines) <= 1000);
