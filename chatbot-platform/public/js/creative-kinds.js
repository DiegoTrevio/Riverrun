/**
 * Qué se puede pedir en Contenido y Publicidad y con qué opciones. Cada tipo dice sus campos (el formulario los dibuja)
 * y `collect` arma las opciones tal como las valida el servidor (`JobInput` en src/creative/jobs.ts). Los valores de
 * cine son una selección de `models.cinema-studio-4.controls` en motor-creativo/config/settings.yaml (una prueba
 * revisa que todos existan allí).
 */

/** Calidades del comercial (las mismas que la herramienta de video usa para elegir «el comercial»). */
export const QUALITIES = [
  ['borrador', 'Borrador (barato, para probar)'], ['economico', 'Económico'], ['final', 'Final'],
  ['realista', 'Realista (tu producto real en cada toma)'], ['realista_hd', 'Realista en 1080p (para la entrega final)'],
  ['realista_kling', 'Realista con manos o personas'], ['cine', 'Cine (cámara, lente, luz y colores a elegir)'],
];

/** Calidades que arrancan de tu producto real: permiten ver primero los cuadros de inicio y fin. */
export const PREVIEW_QUALITIES = ['economico', 'realista', 'realista_hd', 'realista_kling'];

export const CINE_CONTROLS = {
  camara: { label: 'Movimiento de cámara', values: [['dolly-in', 'Acercarse despacio'], ['dolly-out', 'Alejarse despacio'], ['slow-zoom-in', 'Zoom lento hacia adentro'], ['drone-orbit', 'Dron girando alrededor'], ['crane-up', 'Grúa que sube'], ['tracking', 'Seguir al sujeto'], ['side-tracking', 'Seguir de lado'], ['arc-left', 'Arco a la izquierda'], ['arc-right', 'Arco a la derecha'], ['pan-left', 'Paneo a la izquierda'], ['pan-right', 'Paneo a la derecha'], ['tilt-up', 'Inclinar hacia arriba'], ['handheld', 'Cámara en mano'], ['static-shot', 'Cámara fija'], ['robot-arm', 'Brazo robótico'], ['aerial-pullback', 'Toma aérea que se aleja'], ['bullet-time', 'Tiempo congelado'], ['whip-pan', 'Barrido rápido'], ['dolly-zoom', 'Efecto vértigo'], ['rack-focus', 'Cambio de foco'], ['pov', 'Punto de vista']] },
  lente: { label: 'Lente', values: [['clean-sharp', 'Nítido y limpio'], ['anamorphic', 'Anamórfico (de cine)'], ['vintage-anamorphic', 'Anamórfico antiguo'], ['warm-vintage', 'Antiguo cálido'], ['halation-vintage', 'Antiguo con halo de luz']] },
  camara_tipo: { label: 'Tipo de cámara', values: [['modern', 'Digital moderna'], ['35mm-film', 'Película de 35 mm'], ['8mm-film', 'Película de 8 mm'], ['dv-camcorder', 'Videocámara casera']] },
  apertura: { label: 'Fondo', values: [['f14-wide-open', 'Muy desenfocado'], ['f4-moderate', 'Algo desenfocado'], ['f11-deep-focus', 'Todo enfocado']] },
  luz: { label: 'Luz', values: [['window', 'Luz de ventana'], ['soft-cross', 'Suave cruzada'], ['practicals', 'Lámparas de la escena'], ['overhead-fall', 'Desde arriba'], ['contre-jour', 'Contraluz'], ['silhouette', 'Silueta']] },
  ritmo: { label: 'Ritmo', values: [['calm', 'Tranquilo'], ['dynamic', 'Dinámico'], ['chaotic', 'Acelerado'], ['single-shot', 'Una sola toma']] },
  epoca: { label: 'Época', values: [['2020s', 'Actual'], ['2000s', 'Años 2000'], ['1990s', 'Años 90'], ['1980s', 'Años 80'], ['1960s', 'Años 60']] },
  genero: { label: 'Estilo de película', values: [['epic', 'Épico'], ['drama', 'Drama'], ['action', 'Acción'], ['comedy', 'Comedia'], ['noir', 'Cine negro'], ['horror', 'Suspenso']] },
  paleta: { label: 'Colores', values: [['static-noon', 'Mediodía claro'], ['twilight-fable', 'Atardecer de cuento'], ['the-morning-after-rain', 'Mañana después de la lluvia'], ['neon-rain-at-midnight', 'Neón y lluvia de noche'], ['gasoline-sunset', 'Atardecer intenso'], ['oil-ochre', 'Ocre cálido'], ['pink-velvet', 'Rosa terciopelo'], ['turquoise-mirage', 'Turquesa'], ['industrial-fog', 'Neblina industrial'], ['after-dark', 'De noche'], ['bubblegum-boulevard', 'Colores pop'], ['amber-wasteland', 'Ámbar desértico'], ['the-grey-channel', 'Gris sobrio'], ['bioluminescent-night', 'Noche luminosa']] },
};

const FORMATS = [['vertical', 'Vertical 9:16 (historias, reels, TikTok)'], ['cuadrado', 'Cuadrado 1:1'], ['retrato', 'Retrato 4:5 (feed)'], ['horizontal', 'Horizontal 16:9 (YouTube)']];
const IMAGE_FORMATS = [['4:5', 'Retrato 4:5 (feed)'], ['1:1', 'Cuadrado 1:1'], ['9:16', 'Vertical 9:16 (historias)'], ['16:9', 'Horizontal 16:9']];
const LANGUAGES = [['es', 'Español'], ['en', 'Inglés'], ['pt', 'Portugués'], ['fr', 'Francés']];
const RESOLUTIONS = [['', 'La recomendada'], ['480p', '480p (más barato)'], ['720p', '720p'], ['1080p', '1080p (la más nítida)']];
const PRESENTERS = [['sofia', 'Sofía'], ['mateo', 'Mateo'], ['valeria', 'Valeria']];
const OBJECTIVES = [['whatsapp', 'Que te escriban por WhatsApp'], ['formulario', 'Que dejen sus datos'], ['visita', 'Que visiten tu negocio'], ['sitio', 'Que entren a tu sitio']];
const DESIGNS = [['post-feed', 'Post de feed'], ['historia', 'Historia'], ['banner', 'Banner'], ['carrusel', 'Carrusel'], ['oferta', 'Oferta'], ['financiamiento', 'Financiamiento'], ['ficha-tecnica', 'Ficha técnica']];

/** Formatos de Marketing Studio (no acepta 4:5). */
const MS_FORMATS = [['1:1', 'Cuadrado 1:1'], ['3:4', 'Retrato 3:4 (feed)'], ['9:16', 'Vertical 9:16 (historias)'], ['16:9', 'Horizontal 16:9'], ['auto', 'El que mejor le quede al estilo']];
const MS_RESOLUTIONS = [['', 'La recomendada (2K)'], ['1k', '1K (más barato)'], ['2k', '2K'], ['4k', '4K (para imprimir)']];
/** Estilos de cada estudio: los mismos de motor-creativo/config/settings.yaml → marketing_studio (una prueba lo revisa). */
export const MS_STYLES = {
  fotos_estudio: [['estudio', 'Estudio con fondo limpio'], ['lifestyle', 'En un lugar real (lifestyle)'], ['con_modelo', 'Con una persona usándolo'], ['editorial', 'Editorial de revista']],
  marketplace: [['fondo_blanco', 'Fondo blanco (foto principal)'], ['podio', 'Producto en podio'], ['detalle', 'Detalle y materiales'], ['en_uso', 'En uso']],
  anuncios_graficos: [['moderno', 'Moderno y limpio'], ['llamativo', 'Llamativo y colorido'], ['elegante', 'Elegante (premium)'], ['producto_heroe', 'Producto protagonista']],
};
/**
 * Modelos de imagen de Higgsfield a elegir (claves de settings.yaml → image_models; deben ser los de PHOTO_MODELS y
 * SCENE_MODELS en src/creative/jobs.ts). El precio es por imagen.
 */
export const PHOTO_MODEL_OPTIONS = [['', 'El recomendado'], ['grok-image-2', 'Grok Imagine 2.0 · muy realista ($0.04)'], ['seedream-5-pro-edit', 'Seedream 5.0 Pro · producto y carteles ($0.11)'], ['qwen-image-3-edit', 'Qwen Image 3 · edición precisa'], ['marketing-studio-image', 'Marketing Studio 2.0 · campañas hasta 4K'], ['marketing-studio-flare', 'Marketing Studio 2.5 Flare · más calidad']];
export const SCENE_MODEL_OPTIONS = [['', 'El recomendado'], ['grok-image-2', 'Grok Imagine 2.0 · el más fotográfico ($0.04)'], ['ideogram-4', 'Ideogram 4.0 · composición muy cuidada ($0.03)'], ['seedream-5-pro', 'Seedream 5.0 Pro · escenas detalladas ($0.11)'], ['soul-standard', 'Soul · moda y estilo de vida ($0.09)'], ['soul-cinema', 'Soul Cinema · look de película'], ['soul-2', 'Soul 2 · el más barato'], ['z-image-turbo', 'Z-Image Turbo · rápido y barato ($0.015)'], ['recraft-4-1', 'Recraft 4.1 · con los colores de tu marca ($0.035)'], ['marketing-studio-image', 'Marketing Studio 2.0 · campañas']];
/**
 * Modelos de video de Higgsfield a elegir en el estudio (claves de settings.yaml → models con `studio_role`; deben ser
 * los de VIDEO_MODELS en src/creative/jobs.ts). El precio es por segundo. Sin voz = el modelo no hace sonido.
 */
export const VIDEO_MODEL_OPTIONS = [['', 'El recomendado (Seedance 2.5, con voz)'], ['kling-o3-ref', 'Kling O3 · alternativa si el producto se deforma (con sonido)'], ['minimax-h3-ref', 'MiniMax H3 · 2K y barato ($0.07/s), solo sin voz, 5 a 15 s']];
/** Estilos de «Cambiar el estilo de un video» (settings.yaml → video_tools.estilo.estilos; una prueba lo revisa). */
export const VIDEO_STYLES = [['anime', 'Anime'], ['caricatura', 'Caricatura 2D'], ['animacion_3d', 'Animación 3D cálida'], ['juguete', 'Juguete 3D'], ['comic', 'Cómic 3D'], ['stop_motion', 'Títeres de fieltro (stop motion)'], ['tejido', 'Mundo tejido'], ['low_poly', 'Low poly'], ['pixel_art', 'Pixel art'], ['neon', 'Neón 3D'], ['videojuego_retro', 'Videojuego retro'], ['gouache', 'Ilustración en gouache']];
/**
 * Estilo visual de la pieza (motor-creativo/config/settings.yaml → looks y VISUAL_STYLES en src/creative/jobs.ts; una
 * prueba lo revisa). Es uno solo para todas las tomas, escenas y fotos del trabajo.
 */
export const LOOKS = [['realista', 'Realista (como filmado o fotografiado)'], ['animacion_3d', 'Animación 3D'], ['caricatura', 'Caricatura 2D'], ['ilustracion', 'Ilustración'], ['plastilina', 'Plastilina (stop motion)'], ['anime', 'Anime']];
/** Calidades del comercial que pegan tu producto real: solo con el estilo realista. */
export const REAL_ONLY_QUALITIES = ['realista', 'realista_hd', 'realista_kling'];
export const CHARACTER_TYPES = [['persona', 'Persona'], ['gato', 'Gato'], ['perro', 'Perro'], ['ave', 'Ave'], ['capibara', 'Capibara']];
export const CHARACTER_VOICES = [['femenina', 'Femenina cálida'], ['masculina', 'Masculina tranquila'], ['juvenil', 'Juvenil y con energía'], ['madura', 'Madura y confiable'], ['caricatura', 'De caricatura']];

const brief = { key: 'brief', type: 'area', max: 1500, label: 'Qué quieres en este trabajo (opcional)', placeholder: 'Vacío = lo que pediste en los datos del producto' };
const look = { key: 'estilo_visual', type: 'select', label: 'Estilo visual', options: [['', 'Según lo que pidas (realista si no dices nada)'], ...LOOKS], default: '', help: 'Todo el trabajo sale en el mismo estilo. Si escribes «animado» o «caricatura» en tu pedido, se toma de ahí.' };
const resolution = { key: 'resolucion', type: 'select', label: 'Nitidez', options: RESOLUTIONS, default: '' };
const useCine = { key: 'usar_cine', type: 'check', label: 'Usar modo cine (Cinema Studio: cámara, lente, luz y colores a elegir; solo 480p o 720p)' };
const cine = { key: 'cine', type: 'cine' };
const videoModel = { key: 'modelo_video', type: 'select', label: 'Modelo de video', options: VIDEO_MODEL_OPTIONS, default: '', help: 'No se usa con el modo cine. Los modelos sin voz piden «Sin voz».' };
const photoModel = { key: 'modelo_foto', type: 'select', label: 'Modelo para las fotos que redibujan el producto', options: PHOTO_MODEL_OPTIONS, default: '' };
const sceneModel = { key: 'modelo_escena', type: 'select', label: 'Modelo para los fondos (tu producto real va encima)', options: SCENE_MODEL_OPTIONS, default: '' };
const msFields = (kind, max = 4) => [
  { key: 'estilo', type: 'select', label: 'Estilo', options: [['', 'El del estudio'], ...MS_STYLES[kind]], default: '' },
  { key: 'cantidad', type: 'number', label: `Cuántas imágenes (1 a ${max})`, min: 1, max, default: 2 },
  { key: 'formato', type: 'select', label: 'Formato', options: MS_FORMATS, default: '1:1' },
  { key: 'resolucion', type: 'select', label: 'Nitidez', options: MS_RESOLUTIONS, default: '' },
];
/** Presentadores del catálogo y los personajes de marca creados para este producto (galería). */
const presenters = (ctx) => [...PRESENTERS, ...(ctx?.characters || [])];
const source = { key: 'fuente', type: 'source' };

/** Las opciones con valor (sin textos vacíos ni campos sin elegir). */
const pick = (v, keys) => Object.fromEntries(keys.map((k) => [k, typeof v[k] === 'string' ? v[k].trim() : v[k]]).filter(([, x]) => x !== undefined && x !== '' && x !== null));
const cleanScript = (g) => ({ ...g, escenas: (g?.escenas || []).filter((s) => s.visual.trim() || s.voz.trim()) });
const withCine = (v, o) => (v.usar_cine ? { ...o, cine: v.cine || {} } : { ...o, ...pick(v, ['modelo_video']) });
const fromSource = (v, extra = []) => pick(v, [v.fuente || 'video', 'resolucion', 'instruccion', ...extra]);
const scriptKind = (extra) => (v) => withCine(v, { ...pick(v, ['formato', 'duracion', 'cantidad', 'resolucion', 'idioma', 'brief', 'estilo_visual', ...extra]), guion: cleanScript(v.guion) });
const scriptFields = [
  { key: 'guion', type: 'script' },
  { key: 'formato', type: 'select', label: 'Formato', options: FORMATS, default: 'vertical' },
  { key: 'duracion', type: 'number', label: 'Duración en segundos (4 a 30)', min: 4, max: 30, default: 15 },
  { key: 'cantidad', type: 'number', label: 'Cuántas versiones (1 a 4)', min: 1, max: 4, default: 1 },
  { key: 'idioma', type: 'select', label: 'Idioma de la voz', options: LANGUAGES, default: 'es' },
  look, resolution, videoModel, useCine, cine, brief,
];
const voices = (withPresenter) => [['narrador', 'Narrador'], ...(withPresenter ? [['presentador', 'Presentador a cámara']] : []), ['sin_voz', 'Sin voz (solo música)']];

export const KINDS = {
  /* ---------------- Contenido: fotos y diseños ---------------- */
  recorte: { section: 'contenido', group: 'Fotos y diseños', label: 'Recortar el producto', help: 'Quita el fondo de tu mejor foto para usar tu producto real en diseños y comerciales. Luego apruébalo arriba.', fields: [], collect: () => ({ forzar: false }) },
  imagenes: { section: 'contenido', group: 'Fotos y diseños', label: 'Fotos de producto', help: 'Fotos de tu producto en escenas realistas, según lo que pidas. Si eliges otro modelo, las fotos hechas con otro se vuelven a hacer.', fields: [look, brief, photoModel, sceneModel], collect: (v) => pick(v, ['estilo_visual', 'brief', 'modelo_foto', 'modelo_escena']) },
  fotos_estudio: { section: 'contenido', group: 'Fotos y diseños', label: 'Fotos de estudio (Product shots)', help: 'Fotos de campaña de tu producto con estilos de luz y composición de Higgsfield. Sin letras ni precios.',
    fields: [...msFields('fotos_estudio'), brief], collect: (v) => pick(v, ['estilo', 'cantidad', 'formato', 'resolucion', 'brief']) },
  marketplace: { section: 'contenido', group: 'Fotos y diseños', label: 'Fichas para tiendas en línea', help: 'Imágenes para Mercado Libre, Amazon o tu tienda en línea. Sin letras ni precios.',
    fields: [...msFields('marketplace'), brief], collect: (v) => pick(v, ['estilo', 'cantidad', 'formato', 'resolucion', 'brief']) },
  personaje: { section: 'contenido', group: 'Fotos y diseños', label: 'Personaje de tu marca', help: 'Un personaje ficticio (persona o mascota) con varias vistas. Luego lo eliges como presentador en «Video con presentador» y sale igual en cada video.',
    fields: [{ key: 'nombre', type: 'text', label: 'Nombre del personaje', max: 40, placeholder: 'Ej.: Luna' }, { key: 'descripcion', type: 'area', label: 'Cómo es', max: 600, placeholder: 'Ej.: mujer de 30 años, cabello rizado, sonrisa amable, ropa casual de colores claros' }, { key: 'tipo', type: 'select', label: 'Tipo', options: CHARACTER_TYPES, default: 'persona' }, { key: 'voz', type: 'select', label: 'Voz en los videos', options: CHARACTER_VOICES, default: 'femenina' }, { key: 'con_producto', type: 'check', label: 'Que lleve o use tu producto' }],
    collect: (v) => pick(v, ['nombre', 'descripcion', 'tipo', 'voz', 'con_producto']) },
  disenos: { section: 'contenido', group: 'Fotos y diseños', label: 'Diseños para redes', help: 'Posts, historias y banners con tu marca. El texto y el precio salen de los datos del producto.',
    fields: [{ key: 'plantillas', type: 'multi', label: 'Qué diseños (vacío = post, historia y banner)', options: DESIGNS, default: [] }, look, brief],
    collect: (v) => ({ ...pick(v, ['brief', 'estilo_visual']), ...(v.plantillas?.length ? { plantillas: v.plantillas } : {}) }) },
  ideas: { section: 'contenido', group: 'Fotos y diseños', label: 'Ideas de fotos', help: 'Propuestas de fotos para tu producto; guarda las que te gusten y créalas después.',
    fields: [{ key: 'cantidad', type: 'number', label: 'Cuántas ideas (1 a 8)', min: 1, max: 8, default: 6 }, { key: 'tema', type: 'text', label: 'Tema (opcional)', max: 300, placeholder: 'Ej.: Día de las madres' }, brief],
    collect: (v) => pick(v, ['cantidad', 'tema', 'brief']) },
  variaciones: { section: 'contenido', group: 'Fotos y diseños', label: 'Variaciones de foto', help: 'Varias versiones de una foto, con fondos y escenas distintas.',
    fields: [{ key: 'cantidad', type: 'number', label: 'Cuántas (1 a 4)', min: 1, max: 4, default: 4 }, { key: 'formato', type: 'select', label: 'Formato', options: IMAGE_FORMATS, default: '4:5' }, { key: 'nuevas', type: 'check', label: 'Escenas totalmente nuevas' }, look, sceneModel, brief],
    collect: (v) => pick(v, ['cantidad', 'formato', 'nuevas', 'estilo_visual', 'modelo_escena', 'brief']) },
  clonar: { section: 'contenido', group: 'Fotos y diseños', label: 'Copiar el estilo de una imagen', help: 'Sube una imagen que te guste y se hacen fotos de tu producto con ese estilo.',
    fields: [{ key: 'referencia', type: 'upload', label: 'Imagen de referencia', accept: 'image/jpeg,image/png,image/webp', endpoint: 'style-references' }, { key: 'cantidad', type: 'number', label: 'Cuántas (1 a 4)', min: 1, max: 4, default: 4 }, { key: 'formato', type: 'select', label: 'Formato', options: IMAGE_FORMATS, default: '4:5' }, look, sceneModel, brief],
    collect: (v) => pick(v, ['referencia', 'cantidad', 'formato', 'estilo_visual', 'modelo_escena', 'brief']) },
  traducir: { section: 'contenido', group: 'Fotos y diseños', label: 'Traducir diseños', help: 'Tus diseños con el texto en otro idioma.', fields: [{ key: 'idioma', type: 'select', label: 'Idioma', options: LANGUAGES.slice(1), default: 'en' }], collect: (v) => pick(v, ['idioma']) },
  editar: { section: 'contenido', group: 'Fotos y diseños', label: 'Editar un diseño con palabras', help: 'Usa «Editar con palabras» en una imagen de la galería, o escribe el nombre del diseño.',
    fields: [{ key: 'pieza', type: 'text', label: 'Diseño', max: 120 }, { key: 'instruccion', type: 'area', label: 'Qué cambiar', max: 300, placeholder: 'Ej.: el fondo más claro y el logo más grande' }],
    collect: (v) => pick(v, ['pieza', 'instruccion']) },

  /* ---------------- Contenido: videos ---------------- */
  comercial: { section: 'contenido', group: 'Videos', label: 'Comercial de tu producto', help: 'Un comercial completo con varias tomas, música y cierre. Las calidades realistas usan tu producto real al inicio y al final de cada toma y revisan que no cambie; con un estilo animado o dibujado usa borrador, económico, final o cine. Los controles de cine se usan solo con la calidad Cine.',
    fields: [look, { key: 'calidad', type: 'select', label: 'Calidad', options: QUALITIES, default: 'final' }, { key: 'vista_previa', type: 'check', label: 'Ver primero los cuadros de inicio y fin de cada toma (solo calidades realistas y económica; cuesta centavos y el video se paga después)' }, cine, brief],
    collect: (v) => ({ ...pick(v, ['estilo_visual', 'calidad', 'brief']), ...(v.calidad === 'cine' ? { cine: v.cine || {} } : {}),
      ...(v.vista_previa ? { vista_previa: true } : {}) }) },   // con otra calidad el servidor lo explica antes de cobrar
  video_ideas: { section: 'contenido', group: 'Videos', label: 'Ideas de video (guiones)', help: 'Propuestas de guion que puedes editar y convertir en video.',
    fields: [{ key: 'cantidad', type: 'number', label: 'Cuántas ideas (1 a 5)', min: 1, max: 5, default: 3 }, { key: 'duracion', type: 'number', label: 'Duración en segundos (4 a 30)', min: 4, max: 30, default: 15 }, { key: 'voz', type: 'select', label: 'Voz', options: voices(true), default: 'narrador' }, { key: 'idioma', type: 'select', label: 'Idioma', options: LANGUAGES, default: 'es' }, brief],
    collect: (v) => pick(v, ['cantidad', 'duracion', 'voz', 'idioma', 'brief']) },
  video_guion: { section: 'contenido', group: 'Videos', label: 'Video desde un guion', help: 'Tú escribes lo que se ve y lo que se dice; se hace el video con tu producto.',
    fields: [{ key: 'voz', type: 'select', label: 'Voz', options: voices(false), default: 'narrador' }, ...scriptFields], collect: scriptKind(['voz']) },
  video_presentador: { section: 'contenido', group: 'Videos', label: 'Video con presentador', help: 'Una persona presenta tu producto a cámara y dice tu guion.',
    fields: [{ key: 'presentador', type: 'select', label: 'Presentador', options: presenters, default: 'sofia', help: 'Los personajes de tu marca aparecen aquí cuando los creas.' }, ...scriptFields], collect: scriptKind(['presentador']) },
  video_clonar: { section: 'contenido', group: 'Videos', label: 'Copiar la estructura de un video', help: 'Sube un video que te guste y se hace uno con la misma estructura, con tu producto y tu guion.',
    fields: [{ key: 'referencia', type: 'upload', label: 'Video de referencia (MP4, MOV o WebM)', accept: 'video/mp4,video/quicktime,video/webm', endpoint: 'reference-videos' }, { key: 'voz', type: 'select', label: 'Voz', options: voices(true), default: 'narrador' }, ...scriptFields],
    collect: scriptKind(['referencia', 'voz']) },
  video_variaciones: { section: 'contenido', group: 'Videos', label: 'Variaciones de un video', help: 'Elige un video de la galería (o usa su botón «Variaciones») y cambia el guion.',
    fields: [{ key: 'video', type: 'gallery' }, { key: 'guion', type: 'script' }, { key: 'cantidad', type: 'number', label: 'Cuántas (1 a 4)', min: 1, max: 4, default: 1 }, look, resolution, videoModel, useCine, cine, brief],
    collect: (v) => withCine(v, { ...pick(v, ['video', 'cantidad', 'resolucion', 'estilo_visual', 'brief']), guion: cleanScript(v.guion) }) },
  video_traducir: { section: 'contenido', group: 'Videos', label: 'Traducir un video', help: 'El mismo video de la galería con la voz en otro idioma.',
    fields: [{ key: 'video', type: 'gallery' }, { key: 'idioma', type: 'select', label: 'Idioma', options: LANGUAGES, default: 'en' }, resolution], collect: (v) => pick(v, ['video', 'idioma', 'resolucion']) },

  /* ---------------- Contenido: arreglar un video ya hecho ---------------- */
  video_corregir: { section: 'contenido', group: 'Arreglar un video', label: 'Corregir un video', help: 'Di qué cambiar y se rehace el mismo video con eso arreglado.',
    fields: [source, { key: 'instruccion', type: 'area', label: 'Qué hay que corregir', max: 500, placeholder: 'Ej.: que el logo del producto se vea derecho y sin deformarse' }, resolution], collect: (v) => fromSource(v) },
  video_alargar: { section: 'contenido', group: 'Arreglar un video', label: 'Alargar un video', help: 'La misma escena continúa los segundos que pidas.',
    fields: [source, { key: 'duracion', type: 'number', label: 'Segundos más (4 a 30)', min: 4, max: 30, default: 5 }, { key: 'instruccion', type: 'area', label: 'Qué pasa después (opcional)', max: 500 }, resolution], collect: (v) => fromSource(v, ['duracion']) },
  video_cambiar_producto: { section: 'contenido', group: 'Arreglar un video', label: 'Poner tu producto en un video', help: 'Tu producto en lugar del que sale en el video; la cámara, la luz y el movimiento se conservan.',
    fields: [source, { key: 'instruccion', type: 'area', label: 'Indicaciones (opcional)', max: 500 }, resolution], collect: (v) => fromSource(v) },
  video_mover: { section: 'contenido', group: 'Arreglar un video', label: 'Copiar el movimiento de un video', help: 'El movimiento y la cámara de un video (por ejemplo, un baile de moda), ahora con tu producto o con un presentador.',
    fields: [source, { key: 'presentador', type: 'select', label: 'Quién hace el movimiento', options: (ctx) => [['', 'Tu producto'], ...presenters(ctx)], default: '' }, { key: 'economico', type: 'check', label: 'Versión económica (la mitad del precio; usa solo los primeros 15 s)' }, { key: 'instruccion', type: 'area', label: 'Indicaciones (opcional)', max: 500 }, resolution],
    collect: (v) => ({ ...fromSource(v, ['presentador']), ...(v.economico ? { economico: true } : {}) }) },
  video_estilo: { section: 'contenido', group: 'Arreglar un video', label: 'Cambiar el estilo de un video', help: 'El mismo video, con el mismo movimiento, en otro estilo: anime, juguete 3D, stop motion… Cuesta más que los demás (desde $0.32 por segundo).',
    fields: [source, { key: 'estilo', type: 'select', label: 'Estilo', options: VIDEO_STYLES, default: 'anime' }, { key: 'instruccion', type: 'area', label: 'Indicaciones (opcional)', max: 500 }, resolution], collect: (v) => fromSource(v, ['estilo']) },

  /* ---------------- Publicidad ---------------- */
  anuncios: { section: 'publicidad', group: 'Anuncios', label: 'Anuncios para redes', help: 'Imágenes en los tamaños de cada red, con el precio del producto y sus textos listos para copiar. Cada versión vende con un enfoque distinto, para que pruebes cuál funciona mejor.',
    fields: [{ key: 'plataformas', type: 'multi', label: 'Dónde', options: [['meta', 'Facebook e Instagram'], ['tiktok', 'TikTok'], ['google', 'Google']], default: ['meta'] }, { key: 'objetivo', type: 'select', label: 'Objetivo', options: OBJECTIVES, default: 'whatsapp' }, { key: 'variantes', type: 'number', label: 'Versiones por tamaño (1 a 5)', min: 1, max: 5, default: 3, help: 'No cuestan más: usan el mismo fondo con otro título y otro texto.' }, { key: 'promocion', type: 'text', label: 'Promoción (opcional)', max: 60, placeholder: 'Ej.: 15% de descuento hasta el 31 de enero', help: 'Sale tal como la escribas en las imágenes de Facebook, Instagram y TikTok, y en los textos. Si la dejas vacía, no se menciona ninguna oferta.' }, { key: 'textos_nuevos', type: 'check', label: 'Escribir textos distintos a los que ya tienes' }, look, brief],
    collect: (v) => ({ ...pick(v, ['plataformas', 'objetivo', 'variantes', 'promocion', 'estilo_visual', 'brief']), ...(v.textos_nuevos ? { textos_nuevos: true } : {}) }) },
  conceptos: { section: 'publicidad', group: 'Anuncios', label: 'Conceptos de anuncio', help: 'Ideas de anuncio ya dibujadas por Ads Studio para elegir la mejor. Sin texto, salvo que lo pidas (nunca precios).',
    fields: [{ key: 'cantidad', type: 'number', label: 'Cuántos (1 a 8)', min: 1, max: 8, default: 4 }, { key: 'formato', type: 'select', label: 'Formato', options: IMAGE_FORMATS, default: '1:1' }, { key: 'con_texto', type: 'check', label: 'Con el título y el botón del producto' }, { key: 'idioma', type: 'select', label: 'Idioma del texto', options: LANGUAGES, default: 'es' }, look, brief],
    collect: (v) => pick(v, ['cantidad', 'formato', 'con_texto', 'idioma', 'estilo_visual', 'brief']) },
  anuncios_graficos: { section: 'publicidad', group: 'Anuncios', label: 'Anuncios gráficos', help: 'Anuncios con diseño, letras y colores hechos por Higgsfield. Solo llevan el título, subtítulo y botón de tu producto, nunca precios: revísalos antes de publicar.',
    fields: [...msFields('anuncios_graficos'), { key: 'con_texto', type: 'check', label: 'Con el título, subtítulo y botón del producto', default: true }, brief],
    collect: (v) => pick(v, ['estilo', 'cantidad', 'formato', 'resolucion', 'con_texto', 'brief']) },
  video_anuncio: { section: 'publicidad', group: 'Anuncios', label: 'Video de anuncio', help: 'Un video vertical y gratis para anuncio pagado, con cierre de precio y botón. Usa las tomas de tu comercial; si aún no tienes, se arma con las fotos del producto y sale sin sonido (agrega la música al publicarlo).',
    fields: [{ key: 'objetivo', type: 'select', label: 'Objetivo', options: OBJECTIVES, default: 'whatsapp' }, { key: 'gancho', type: 'text', label: 'Frase de los primeros segundos (opcional)', max: 60, placeholder: 'Ej.: ¿Tu perfume no llega a la noche?', help: 'Es lo que detiene a quien va pasando. Sale tal como la escribas.' }, { key: 'duracion', type: 'number', label: 'Duración en segundos (6 a 60)', min: 6, max: 60, default: 15 }],
    collect: (v) => pick(v, ['objetivo', 'gancho', 'duracion']) },
};

/** Tipos de trabajo de un apartado, en el orden del formulario. */
export const kindsOf = (section) => Object.keys(KINDS).filter((k) => KINDS[k].section === section);
