/**
 * Qué se puede pedir en Contenido y Publicidad y con qué opciones. Cada tipo dice sus campos (el formulario los dibuja)
 * y `collect` arma las opciones tal como las valida el servidor (`JobInput` en src/creative/jobs.ts). Los valores de
 * cine son una selección de `models.cinema-studio-4.controls` en motor-creativo/config/settings.yaml (una prueba
 * revisa que todos existan allí).
 */

/** Calidades del comercial (las mismas que la herramienta de video usa para elegir «el comercial»). */
export const QUALITIES = [
  ['borrador', 'Borrador (barato, para probar)'], ['economico', 'Económico'], ['final', 'Final'],
  ['realista', 'Realista (tu producto real en cada toma)'], ['cine', 'Cine (cámara, lente, luz y colores a elegir)'],
];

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

const brief = { key: 'brief', type: 'area', max: 1500, label: 'Qué quieres en este trabajo (opcional)', placeholder: 'Vacío = lo que pediste en los datos del producto' };
const resolution = { key: 'resolucion', type: 'select', label: 'Nitidez', options: RESOLUTIONS, default: '' };
const useCine = { key: 'usar_cine', type: 'check', label: 'Usar modo cine (Cinema Studio: cámara, lente, luz y colores a elegir; solo 480p o 720p)' };
const cine = { key: 'cine', type: 'cine' };
const source = { key: 'fuente', type: 'source' };

/** Las opciones con valor (sin textos vacíos ni campos sin elegir). */
const pick = (v, keys) => Object.fromEntries(keys.map((k) => [k, typeof v[k] === 'string' ? v[k].trim() : v[k]]).filter(([, x]) => x !== undefined && x !== '' && x !== null));
const cleanScript = (g) => ({ ...g, escenas: (g?.escenas || []).filter((s) => s.visual.trim() || s.voz.trim()) });
const withCine = (v, o) => (v.usar_cine ? { ...o, cine: v.cine || {} } : o);
const fromSource = (v, extra = []) => pick(v, [v.fuente || 'video', 'resolucion', 'instruccion', ...extra]);
const scriptKind = (extra) => (v) => withCine(v, { ...pick(v, ['formato', 'duracion', 'cantidad', 'resolucion', 'idioma', 'brief', ...extra]), guion: cleanScript(v.guion) });
const scriptFields = [
  { key: 'guion', type: 'script' },
  { key: 'formato', type: 'select', label: 'Formato', options: FORMATS, default: 'vertical' },
  { key: 'duracion', type: 'number', label: 'Duración en segundos (4 a 30)', min: 4, max: 30, default: 15 },
  { key: 'cantidad', type: 'number', label: 'Cuántas versiones (1 a 4)', min: 1, max: 4, default: 1 },
  { key: 'idioma', type: 'select', label: 'Idioma de la voz', options: LANGUAGES, default: 'es' },
  resolution, useCine, cine, brief,
];
const voices = (withPresenter) => [['narrador', 'Narrador'], ...(withPresenter ? [['presentador', 'Presentador a cámara']] : []), ['sin_voz', 'Sin voz (solo música)']];

export const KINDS = {
  /* ---------------- Contenido: fotos y diseños ---------------- */
  recorte: { section: 'contenido', group: 'Fotos y diseños', label: 'Recortar el producto', help: 'Quita el fondo de tu mejor foto para usar tu producto real en diseños y comerciales. Luego apruébalo arriba.', fields: [], collect: () => ({ forzar: false }) },
  imagenes: { section: 'contenido', group: 'Fotos y diseños', label: 'Fotos de producto', help: 'Fotos de tu producto en escenas realistas, según lo que pidas.', fields: [brief], collect: (v) => pick(v, ['brief']) },
  disenos: { section: 'contenido', group: 'Fotos y diseños', label: 'Diseños para redes', help: 'Posts, historias y banners con tu marca. El texto y el precio salen de los datos del producto.',
    fields: [{ key: 'plantillas', type: 'multi', label: 'Qué diseños (vacío = post, historia y banner)', options: DESIGNS, default: [] }, brief],
    collect: (v) => ({ ...pick(v, ['brief']), ...(v.plantillas?.length ? { plantillas: v.plantillas } : {}) }) },
  ideas: { section: 'contenido', group: 'Fotos y diseños', label: 'Ideas de fotos', help: 'Propuestas de fotos para tu producto; guarda las que te gusten y créalas después.',
    fields: [{ key: 'cantidad', type: 'number', label: 'Cuántas ideas (1 a 8)', min: 1, max: 8, default: 6 }, { key: 'tema', type: 'text', label: 'Tema (opcional)', max: 300, placeholder: 'Ej.: Día de las madres' }, brief],
    collect: (v) => pick(v, ['cantidad', 'tema', 'brief']) },
  variaciones: { section: 'contenido', group: 'Fotos y diseños', label: 'Variaciones de foto', help: 'Varias versiones de una foto, con fondos y escenas distintas.',
    fields: [{ key: 'cantidad', type: 'number', label: 'Cuántas (1 a 4)', min: 1, max: 4, default: 4 }, { key: 'formato', type: 'select', label: 'Formato', options: IMAGE_FORMATS, default: '4:5' }, { key: 'nuevas', type: 'check', label: 'Escenas totalmente nuevas' }, brief],
    collect: (v) => pick(v, ['cantidad', 'formato', 'nuevas', 'brief']) },
  clonar: { section: 'contenido', group: 'Fotos y diseños', label: 'Copiar el estilo de una imagen', help: 'Sube una imagen que te guste y se hacen fotos de tu producto con ese estilo.',
    fields: [{ key: 'referencia', type: 'upload', label: 'Imagen de referencia', accept: 'image/jpeg,image/png,image/webp', endpoint: 'style-references' }, { key: 'cantidad', type: 'number', label: 'Cuántas (1 a 4)', min: 1, max: 4, default: 4 }, { key: 'formato', type: 'select', label: 'Formato', options: IMAGE_FORMATS, default: '4:5' }, brief],
    collect: (v) => pick(v, ['referencia', 'cantidad', 'formato', 'brief']) },
  traducir: { section: 'contenido', group: 'Fotos y diseños', label: 'Traducir diseños', help: 'Tus diseños con el texto en otro idioma.', fields: [{ key: 'idioma', type: 'select', label: 'Idioma', options: LANGUAGES.slice(1), default: 'en' }], collect: (v) => pick(v, ['idioma']) },
  editar: { section: 'contenido', group: 'Fotos y diseños', label: 'Editar un diseño con palabras', help: 'Usa «Editar con palabras» en una imagen de la galería, o escribe el nombre del diseño.',
    fields: [{ key: 'pieza', type: 'text', label: 'Diseño', max: 120 }, { key: 'instruccion', type: 'area', label: 'Qué cambiar', max: 300, placeholder: 'Ej.: el fondo más claro y el logo más grande' }],
    collect: (v) => pick(v, ['pieza', 'instruccion']) },

  /* ---------------- Contenido: videos ---------------- */
  comercial: { section: 'contenido', group: 'Videos', label: 'Comercial de tu producto', help: 'Un comercial completo con varias tomas, música y cierre. Los controles de cine se usan solo con la calidad Cine.',
    fields: [{ key: 'calidad', type: 'select', label: 'Calidad', options: QUALITIES, default: 'final' }, cine, brief],
    collect: (v) => ({ ...pick(v, ['calidad', 'brief']), ...(v.calidad === 'cine' ? { cine: v.cine || {} } : {}) }) },
  video_ideas: { section: 'contenido', group: 'Videos', label: 'Ideas de video (guiones)', help: 'Propuestas de guion que puedes editar y convertir en video.',
    fields: [{ key: 'cantidad', type: 'number', label: 'Cuántas ideas (1 a 5)', min: 1, max: 5, default: 3 }, { key: 'duracion', type: 'number', label: 'Duración en segundos (4 a 30)', min: 4, max: 30, default: 15 }, { key: 'voz', type: 'select', label: 'Voz', options: voices(true), default: 'narrador' }, { key: 'idioma', type: 'select', label: 'Idioma', options: LANGUAGES, default: 'es' }, brief],
    collect: (v) => pick(v, ['cantidad', 'duracion', 'voz', 'idioma', 'brief']) },
  video_guion: { section: 'contenido', group: 'Videos', label: 'Video desde un guion', help: 'Tú escribes lo que se ve y lo que se dice; se hace el video con tu producto.',
    fields: [{ key: 'voz', type: 'select', label: 'Voz', options: voices(false), default: 'narrador' }, ...scriptFields], collect: scriptKind(['voz']) },
  video_presentador: { section: 'contenido', group: 'Videos', label: 'Video con presentador', help: 'Una persona presenta tu producto a cámara y dice tu guion.',
    fields: [{ key: 'presentador', type: 'select', label: 'Presentador', options: PRESENTERS, default: 'sofia' }, ...scriptFields], collect: scriptKind(['presentador']) },
  video_clonar: { section: 'contenido', group: 'Videos', label: 'Copiar la estructura de un video', help: 'Sube un video que te guste y se hace uno con la misma estructura, con tu producto y tu guion.',
    fields: [{ key: 'referencia', type: 'upload', label: 'Video de referencia (MP4, MOV o WebM)', accept: 'video/mp4,video/quicktime,video/webm', endpoint: 'reference-videos' }, { key: 'voz', type: 'select', label: 'Voz', options: voices(true), default: 'narrador' }, ...scriptFields],
    collect: scriptKind(['referencia', 'voz']) },
  video_variaciones: { section: 'contenido', group: 'Videos', label: 'Variaciones de un video', help: 'Elige un video de la galería (o usa su botón «Variaciones») y cambia el guion.',
    fields: [{ key: 'video', type: 'gallery' }, { key: 'guion', type: 'script' }, { key: 'cantidad', type: 'number', label: 'Cuántas (1 a 4)', min: 1, max: 4, default: 1 }, resolution, useCine, cine, brief],
    collect: (v) => withCine(v, { ...pick(v, ['video', 'cantidad', 'resolucion', 'brief']), guion: cleanScript(v.guion) }) },
  video_traducir: { section: 'contenido', group: 'Videos', label: 'Traducir un video', help: 'El mismo video de la galería con la voz en otro idioma.',
    fields: [{ key: 'video', type: 'gallery' }, { key: 'idioma', type: 'select', label: 'Idioma', options: LANGUAGES, default: 'en' }, resolution], collect: (v) => pick(v, ['video', 'idioma', 'resolucion']) },

  /* ---------------- Contenido: arreglar un video ya hecho ---------------- */
  video_corregir: { section: 'contenido', group: 'Arreglar un video', label: 'Corregir un video', help: 'Di qué cambiar y se rehace el mismo video con eso arreglado.',
    fields: [source, { key: 'instruccion', type: 'area', label: 'Qué hay que corregir', max: 500, placeholder: 'Ej.: que el logo del producto se vea derecho y sin deformarse' }, resolution], collect: (v) => fromSource(v) },
  video_alargar: { section: 'contenido', group: 'Arreglar un video', label: 'Alargar un video', help: 'La misma escena continúa los segundos que pidas.',
    fields: [source, { key: 'duracion', type: 'number', label: 'Segundos más (4 a 30)', min: 4, max: 30, default: 5 }, { key: 'instruccion', type: 'area', label: 'Qué pasa después (opcional)', max: 500 }, resolution], collect: (v) => fromSource(v, ['duracion']) },
  video_cambiar_producto: { section: 'contenido', group: 'Arreglar un video', label: 'Poner tu producto en un video', help: 'Tu producto en lugar del que sale en el video; la cámara, la luz y el movimiento se conservan.',
    fields: [source, { key: 'instruccion', type: 'area', label: 'Indicaciones (opcional)', max: 500 }, resolution], collect: (v) => fromSource(v) },
  video_mover: { section: 'contenido', group: 'Arreglar un video', label: 'Copiar el movimiento de un video', help: 'El movimiento y la cámara de un video, ahora con tu producto.',
    fields: [source, { key: 'instruccion', type: 'area', label: 'Indicaciones (opcional)', max: 500 }, resolution], collect: (v) => fromSource(v) },

  /* ---------------- Publicidad ---------------- */
  anuncios: { section: 'publicidad', group: 'Anuncios', label: 'Anuncios para redes', help: 'Imágenes en los tamaños de cada red, con el texto y el precio del producto.',
    fields: [{ key: 'plataformas', type: 'multi', label: 'Dónde', options: [['meta', 'Facebook e Instagram'], ['tiktok', 'TikTok'], ['google', 'Google']], default: ['meta'] }, { key: 'objetivo', type: 'select', label: 'Objetivo', options: OBJECTIVES, default: 'whatsapp' }, { key: 'variantes', type: 'number', label: 'Versiones por tamaño (1 a 5)', min: 1, max: 5, default: 1 }, brief],
    collect: (v) => pick(v, ['plataformas', 'objetivo', 'variantes', 'brief']) },
  conceptos: { section: 'publicidad', group: 'Anuncios', label: 'Conceptos de anuncio', help: 'Ideas de anuncio ya dibujadas por Ads Studio para elegir la mejor. Sin texto, salvo que lo pidas (nunca precios).',
    fields: [{ key: 'cantidad', type: 'number', label: 'Cuántos (1 a 8)', min: 1, max: 8, default: 4 }, { key: 'formato', type: 'select', label: 'Formato', options: IMAGE_FORMATS, default: '1:1' }, { key: 'con_texto', type: 'check', label: 'Con el título y el botón del producto' }, { key: 'idioma', type: 'select', label: 'Idioma del texto', options: LANGUAGES, default: 'es' }, brief],
    collect: (v) => pick(v, ['cantidad', 'formato', 'con_texto', 'idioma', 'brief']) },
  video_anuncio: { section: 'publicidad', group: 'Anuncios', label: 'Video de anuncio', help: 'Un video corto pensado para anuncio pagado.',
    fields: [{ key: 'objetivo', type: 'select', label: 'Objetivo', options: OBJECTIVES, default: 'whatsapp' }, { key: 'duracion', type: 'number', label: 'Duración en segundos (6 a 60)', min: 6, max: 60, default: 15 }],
    collect: (v) => pick(v, ['objetivo', 'duracion']) },
};

/** Tipos de trabajo de un apartado, en el orden del formulario. */
export const kindsOf = (section) => Object.keys(KINDS).filter((k) => KINDS[k].section === section);
