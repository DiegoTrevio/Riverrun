-- Estudio de video del módulo Contenido: guiones, video desde guion o foto, presentador con IA, clonar un video,
-- variaciones y traducción (motor-creativo/vidios/video_studio.py). Solo amplía la lista de trabajos permitidos.
-- La lista es la de los dos cambios del estudio (imagen, migración 132; video, esta), para que el orden en que se
-- apliquen no importe: la que corra al final deja la misma lista.
ALTER TABLE creative_jobs DROP CONSTRAINT IF EXISTS creative_jobs_kind_check;
ALTER TABLE creative_jobs ADD CONSTRAINT creative_jobs_kind_check CHECK (kind IN (
  'marca', 'recorte', 'imagenes', 'disenos', 'anuncios', 'video_anuncio', 'comercial',
  'ideas', 'variaciones', 'clonar', 'traducir', 'editar',
  'video_ideas', 'video_guion', 'video_presentador', 'video_clonar', 'video_variaciones', 'video_traducir'
));
