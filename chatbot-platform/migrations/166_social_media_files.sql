-- Copia propia de las fotos y videos de las publicaciones. Zernio borra a los 7 días lo que se sube y no se publica: con
-- la copia, un borrador (o una campaña) de hace semanas se programa sin volver a subir nada. `url` es la dirección con
-- que se guardó en la publicación; `current_url`, la de la última subida.
CREATE TABLE IF NOT EXISTS social_media_files (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  url          text NOT NULL,
  current_url  text NOT NULL,
  mime         text NOT NULL,
  -- Vacío: la copia ya se borró (la publicación salió hace meses); para usarla otra vez hay que subirla.
  file_path    text NOT NULL DEFAULT '',
  -- La pieza de Contenido o Publicidad con la que comparte el archivo: mientras exista, el espacio lo cuenta ella.
  asset_id     uuid REFERENCES creative_assets(id) ON DELETE SET NULL,
  size_bytes   bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  -- Vacío: Zernio ya no la tiene (se canceló la publicación), se vuelve a subir al usarla.
  uploaded_at  timestamptz DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (account_id, url)
);
CREATE INDEX IF NOT EXISTS social_media_files_created_idx ON social_media_files (created_at);
CREATE INDEX IF NOT EXISTS social_media_files_asset_idx ON social_media_files (asset_id) WHERE asset_id IS NOT NULL;

-- Cuándo se subió la foto o el video del anuncio (vacío: no se sabe, se vuelve a subir).
ALTER TABLE ad_whatsapp_drafts ADD COLUMN IF NOT EXISTS media_uploaded_at timestamptz;
