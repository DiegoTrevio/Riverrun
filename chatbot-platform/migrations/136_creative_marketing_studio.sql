-- Estudios de imagen de Higgsfield (motor-creativo/vidios/marketing_studio.py y ai_influencer.py): fotos de estudio
-- (Product shots), fichas para tiendas en línea (Marketplace design), anuncios gráficos (Graphic ads, Publicidad) y el
-- personaje de marca (AI Influencer). Solo amplía la lista de trabajos permitidos; los modelos de imagen que se eligen
-- por trabajo van dentro de sus opciones. El 135 lo usa el inventario de unidades (otro cambio).
ALTER TABLE creative_jobs DROP CONSTRAINT IF EXISTS creative_jobs_kind_check;
ALTER TABLE creative_jobs ADD CONSTRAINT creative_jobs_kind_check CHECK (kind IN (
  'marca', 'recorte', 'imagenes', 'disenos', 'anuncios', 'video_anuncio', 'comercial',
  'ideas', 'variaciones', 'clonar', 'traducir', 'editar',
  'video_ideas', 'video_guion', 'video_presentador', 'video_clonar', 'video_variaciones', 'video_traducir',
  'video_corregir', 'video_alargar', 'video_cambiar_producto', 'video_mover', 'conceptos',
  'fotos_estudio', 'marketplace', 'anuncios_graficos', 'personaje'
));
