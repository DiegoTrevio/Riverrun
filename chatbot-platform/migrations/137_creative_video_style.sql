-- Funciones extra de Higgsfield en el motor creativo: «Cambiar el estilo de un video» (Genjutsu Restyle,
-- motor-creativo/vidios/video_tools.py). Solo amplía la lista de trabajos permitidos; el modelo de video por trabajo,
-- la versión económica de «mover» y el presentador que hace el movimiento van dentro de las opciones. El 136 es el de
-- Marketing Studio (PR #211); si otro PR también usa el 136, este número no choca con él.
ALTER TABLE creative_jobs DROP CONSTRAINT IF EXISTS creative_jobs_kind_check;
ALTER TABLE creative_jobs ADD CONSTRAINT creative_jobs_kind_check CHECK (kind IN (
  'marca', 'recorte', 'imagenes', 'disenos', 'anuncios', 'video_anuncio', 'comercial',
  'ideas', 'variaciones', 'clonar', 'traducir', 'editar',
  'video_ideas', 'video_guion', 'video_presentador', 'video_clonar', 'video_variaciones', 'video_traducir',
  'video_corregir', 'video_alargar', 'video_cambiar_producto', 'video_mover', 'conceptos',
  'fotos_estudio', 'marketplace', 'anuncios_graficos', 'personaje', 'video_estilo'
));
