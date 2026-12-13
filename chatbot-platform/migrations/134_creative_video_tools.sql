-- Higgsfield completo en Contenido y Publicidad (motor-creativo/vidios/video_tools.py y ads_studio.py): corregir un
-- video con una instrucción, alargarlo, poner el producto en un video ya hecho, copiar el movimiento de otro video y
-- conceptos de anuncio con Ads Studio. Solo amplía la lista de trabajos permitidos (la calidad «cine» y sus
-- controles van dentro de las opciones del trabajo, no necesitan columna).
ALTER TABLE creative_jobs DROP CONSTRAINT IF EXISTS creative_jobs_kind_check;
ALTER TABLE creative_jobs ADD CONSTRAINT creative_jobs_kind_check CHECK (kind IN (
  'marca', 'recorte', 'imagenes', 'disenos', 'anuncios', 'video_anuncio', 'comercial',
  'ideas', 'variaciones', 'clonar', 'traducir', 'editar',
  'video_ideas', 'video_guion', 'video_presentador', 'video_clonar', 'video_variaciones', 'video_traducir',
  'video_corregir', 'video_alargar', 'video_cambiar_producto', 'video_mover', 'conceptos'
));
