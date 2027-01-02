# Vidios 🎬

Convierte **1 o varias fotos de cualquier producto** (tenis, reloj, perfume, botella, celular, termo… o una moto,
carro o auto de carreras) en **comerciales cinematográficos ultra realistas** con la **API de Higgsfield**.
No sale un solo video: sale una **campaña completa del mismo estilo** (oscuro, dramático, premium): varios
comerciales, **6 fotos de producto con IA** (héroe, detalle, lifestyle, interacción, cenital y catálogo) y
**diseños listos para publicar** (post 4:5, historia 9:16 y banner) con el texto **escrito correctamente**.

```bash
python -m vidios crear ~/Desktop/fotos-termo/ --generar
```

Con eso, Claude identifica qué es el producto y lo describe. Luego se arman 3 comerciales (estudio negro, volcán
hora azul, ciudad con lluvia…), se generan todas las tomas en paralelo, Claude revisa cada una contra tus fotos,
se repite solo lo que salió mal y se montan los videos finales. Además salen las fotos de producto y los diseños.
Si solo quieres una parte, usa `--que imagenes,disenos` o `--que videos`.

- **Para cualquier producto**: hay perfiles de producto genérico, calzado, reloj/joyería, bebida, perfume/cosmético y tecnología,
  además de moto, carro y racer. Cada perfil sabe cómo se comporta su material con la luz y qué "interacción" luce más
  (salpicadura de agua helada, bruma de perfume, polvo al aterrizar un tenis, luces que recorren un gadget).
- **Barato y confiable**: tres calidades (borrador 480p ≈ 1/5 del costo de 1080p, final 720p, hd 1080p), tope de
  presupuesto y control de calidad con reintentos guiados. Si algo se corta, retoma sin volver a cobrar.
- **100 % personalizable** con YAML, sin tocar código.

## 1. Instalación (una vez)

```bash
git clone https://github.com/DiegoTrevio/Riverrun.git && cd Riverrun/motor-creativo
python -m venv .venv && source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -e ".[director,fiel,app]"
cp .env.example .env                                    # y pega tus llaves
```

Necesitas **ffmpeg** (`brew install ffmpeg` · `winget install ffmpeg`) y dos llaves:
- **Higgsfield API** (<https://console.higgsfield.ai>): saldo en dólares, **separado** de tu plan (mínimo $5).
- **Anthropic** (<https://console.anthropic.com>): detecta el tipo de producto, lo describe y hace el control de
  calidad. Sin esta llave funciona igual, pero sin detección automática ni revisión.

## 2. Uso

### Primera prueba (5 minutos, ~$0.003)

> **¿Vas a probar con la API real por primera vez?** Sigue [PRUEBAS.md](PRUEBAS.md): una escalera de 7 pasos
> (~$4.50 en total) donde cada paso confirma algo nuevo antes de gastar más.

```bash
python -m vidios revisar                 # gratis: llaves, herramientas, modelos y cada pedido
python -m vidios revisar --probar        # genera 1 imagen real con el modelo más barato
```

En la app es el botón **Revisar**. Si todo sale ✓, ya puedes generar. Para confirmar también el video:
`python -m vidios revisar <proyecto> --probar --video` (1 toma de 4 s en 480p, ~$0.30). Revisa que el producto
salga igual a tu foto.

Los errores de Higgsfield llegan explicados ("saldo insuficiente", "llaves no válidas", "ese campo no lo acepta el
modelo"), y si falta saldo o las llaves están mal, la corrida se detiene sin intentar cada imagen. Antes de enviar,
cada pedido se revisa contra los campos que documenta Higgsfield; si algo no pasaría, no se envía ni se cobra.

### La app (imágenes promocionales con botones)

```bash
python -m vidios app        # abre http://127.0.0.1:8765 en tu navegador
```

1. **+ Nuevo producto**: subes 1 a 6 fotos y Claude detecta qué es.
2. Pones tu marca (nombre, logo, colores) y los textos: título, precio, precio antes, vigencia… Si dejas título,
   subtítulo o botón vacíos, Claude los escribe sin inventar precios.
3. Eliges los formatos:
   - **Redes**: post 4:5, historia 9:16, carrusel de 4 láminas;
   - **Promoción**: oferta con sello de % (se calcula solo), precio anterior tachado y vigencia;
   - **Anuncios**: cuadrado 1:1 para Meta y Google, banner 1.91:1, Google Display 300×250.
4. Eliges los modelos de Higgsfield. La app muestra cuánto costará y pide confirmación antes de gastar.
5. **Generar con Higgsfield**. En la galería descargas PNG, JPG, PSD o SVG, abres el editor, o tocas
   **Editar con palabras** ("fondo de mármol blanco"), que conserva la versión anterior.
6. ¿Cambiaste textos, colores o logo? **Actualizar textos (gratis)** vuelve a componer sin llamar a Higgsfield. Lo
   que ya está generado nunca se cobra dos veces.

Higgsfield genera todos los fondos, escenas y fotos. Tu producto real se pega encima pixel por pixel y el texto se
escribe con tipografía real, para que nada salga deformado ni mal escrito. La app corre solo en tu computadora: tus
llaves se quedan en `.env` y la página nunca las ve.

### Lo más fácil: de fotos a campaña

```bash
python -m vidios crear fotos/                         # crea el proyecto (Claude detecta tipo y descripción)
python -m vidios plan <proyecto>                      # prompts y costo, SIN gastar
python -m vidios campana <proyecto>                   # genera y monta los 3 comerciales
# o todo de una vez:
python -m vidios crear fotos/ --generar
```

Opciones de `crear`: `--variantes 5` (cuántos comerciales), `--tipo reloj` (forzar perfil), `--descripcion "…"`,
`--estilo`, `--calidad borrador|final|hd`, `--nombre`.

**Fotos**: 1–6, del mismo producto, desde varios ángulos, nítidas y con luz pareja. Sirven JPG, PNG, WebP y HEIC del iPhone.
Mientras más ángulos le des, más fiel sale.

### Producir barato: el nivel `economico`

```bash
python -m vidios generar <proyecto> --calidad economico     # ≈ $1.60 por comercial de 5 tomas
```

Cada toma arranca de un **primer cuadro fiel**: Higgsfield genera una escena vacía barata (Soul Cinema) y Vidios
pega encima tu producto real, pixel por pixel, con sus sombras. Después un modelo barato de **imagen a video** solo le
pone movimiento:
- **Hailuo 2.3**, el más barato (768p, tomas de 6 o 10 s). Es el que trae `economico` por defecto.
- **Wan 3.0** (480p–1080p, 2–30 s).
- **Kling 2.5 Turbo** (5 o 10 s).

Para cambiar de modelo, edita `tiers.economico.model` en `config/settings.yaml`. Como el producto ya viene exacto en el
primer cuadro, no hace falta Seedance para que salga fiel. Si el control de calidad repite una toma, reutiliza ese
mismo cuadro, así que solo vuelves a pagar el video.

Más formas de ahorrar:
- Prueba un estilo nuevo en `borrador` o `economico` antes de pagar `final`.
- Deja `takes: 1` y `qc.max_retries: 1`. Cada reintento cuesta una toma completa.
- Usa tomas de 4–6 s: el precio es por segundo.
- Higgsfield tiene descuentos por tiempo limitado en la API: revisa https://higgsfield.ai/higgsfield-api.

### Costos aproximados (5 tomas × 5 s por comercial)

Precios de la API de Higgsfield a diciembre de 2026 (Seedance 2.5: desde $0.118/s en 480p y ≈ $0.26/s en 720p):

| Calidad | Modelo | Por comercial | Campaña de 3 |
|---|---|---|---|
| **economico** | Hailuo 2.3 + primer cuadro fiel | **~$1.60** | **~$4.80** |
| borrador (480p, sin audio) | Seedance 2.5 | ~$3.05 | ~$9.20 |
| final (720p), el default | Seedance 2.5 | ~$7.15 | ~$21.45 |
| hd (1080p) | Seedance 2.5 | ~$16.40 | ~$49.20 |

Los reintentos del control de calidad se suman solo si una toma falla. `plan` te dice el costo exacto antes de gastar.
Una receta barata es explorar en `--calidad borrador`, quedarte con lo que te guste y luego generar en final: la versión
final usa el borrador aprobado como referencia de movimiento.

### Todos los comandos

| Comando | Qué hace |
|---|---|
| `crear <fotos…>` | fotos → proyecto listo (+ `--generar`) |
| `nuevo <nombre> --tipo calzado --variantes 3` | proyecto vacío eligiendo tú el tipo |
| `opciones` | tipos de producto/vehículo, estilos, tomas, modelos, calidades |
| `plan <p> [--variante X]` | prompts y costo sin gastar |
| `campana <p> [--que videos,imagenes,disenos]` | todas las variantes: videos + fotos + diseños |
| `imagenes <p> [--solo 01,03]` | las 6 fotos de producto con IA |
| `disenos <p> [--plantillas post-feed,banner]` | post / historia / banner con tu texto exacto |
| `disenos <p> --sin-generar` | recompone el texto sobre los fondos ya hechos (gratis: cambia copy, colores, logo) |
| `todo <p> [--variante X]` | genera y monta un comercial |
| `generar <p> --tomas 01,03 [--rehacer]` | solo esas tomas |
| `estado <p> [--imagenes]` | cada toma/imagen con su calificación de QC y el gasto (★ = el que se usa) |
| `elegir <p> 02 3 [--imagenes]` | usar a mano el take 3 de la toma (o imagen) 02 |
| `montar <p> [--variante X]` | rearma un video (gratis) |
| `lote --todos` | campaña de todos los proyectos con fotos |
| flags | `--calidad`, `--presupuesto 5`, `--sin-qc`, `-s` (sin confirmar) |

## 3. Personalizar (todo es YAML)

| Quiero… | Edita |
|---|---|
| Un tipo de producto nuevo (lentes, termo, bolsa…) | copia `config/subjects/producto.yaml` → `lentes.yaml` y ajusta `noun`, `physics`, `interaction` |
| Cambiar la "interacción" de un producto solo en un proyecto | `subject.interaction:` en el proyecto |
| Más o distintos comerciales | `variants:` en el proyecto (cada uno con `style`, `shotlist`, `extra_prompt`, `format`, `shots`) |
| Un look nuevo (lugar, luz, cámara, color) | copia un archivo de `config/styles/`; `environment_overrides` / `light_overrides` por tipo o categoría |
| Otra estructura de comercial | `config/shotlists/` (usa `{noun}` e `{interaction}` en los textos) |
| Cambiar/quitar/agregar tomas | `shots:` en el proyecto |
| Copiar el movimiento de cámara de un clip | `shots.<id>.video_refs: ["clips/ref.mp4"]` |
| Formato 16:9 / 1:1 | `format.aspect_ratio` (también por variante) |
| Rigor del QC, reintentos, presupuesto, calidades | `config/settings.yaml` (`qc`, `budget`, `tiers`) |
| Otro modelo de Higgsfield | `models:` en settings (copia el path desde la consola) |
| Música, título, texto final | `edit:` en el proyecto |
| Texto de los diseños (título, subtítulo, botón, precio) | `copy:` en el proyecto (vacío = lo escribe Claude) |
| Marca: nombre, logo, colores, tipografía | `brand:` en el proyecto |
| Otras fotos de producto | `config/imagesets/` o `images_shots.<id>` en el proyecto (`extra`, `skip`, `aspect_ratio`) |
| Nuevos formatos de diseño (flyer, portada, anuncio cuadrado…) | copia un archivo de `config/designs/` (tamaño, fondo con espacio libre, cajas de texto) |
| Modelo de imagen | `image_models` / `default_image_model` en settings, o `image_model:` en el proyecto |

Ejemplos completos: `projects/ejemplo-perfume/` (producto con 3 variantes) y `projects/ejemplo-moto/` (vehículo).

## 3b. Que cada pieza sea lo que pidió el cliente

Escribe en `project.yaml` lo que quieres ver, en tus palabras:

```yaml
brief: "En una terraza al atardecer, para Día de las Madres, ambiente cálido con flores"
```

Claude lo vuelve dirección de arte (lugar, luz, ambiente, utilería, colores y qué evitar) y la usan todas las fotos,
escenas y tomas de video, para que la campaña se vea como una sola sesión. El control de calidad revisa que se cumpla.
Si cambias el pedido, lo que se hizo con el anterior se vuelve a generar (el estimado lo incluye); la foto de catálogo
con fondo limpio no cambia. Sin llave de Anthropic el pedido llega a los modelos tal cual.

Para el video más real y fiel usa `--calidad realista`: cada toma arranca de tu producto real pegado en la escena que
pediste y Seedance 2.5 solo le da movimiento (mismo precio por segundo que `final` más ~$0.04 por toma). Además:

- **Ancla doble**: el último cuadro de la toma también es tu producto real (el primero con la cámara un poco más cerca),
  así el modelo no puede deformarlo a medio camino. No cuesta extra. Se ajusta en `end_frame` (por toma: `end_frame:
  none` o `{zoom: 1.2, shift: [0.05, 0]}`).
- **Movimiento seguro**: tomas de máximo 6 s y sin giros alrededor del producto (la IA inventaría los lados que no
  están en tus fotos); esas tomas cambian a un acercamiento lento (`safe_motion`).
- **Revisión gratis de fidelidad**: compara el producto al inicio, a la mitad y al final del video con tu producto real
  y repite la toma si cambió, aun sin llave de Anthropic (`fidelity_check`; con la llave, Claude revisa lo demás).
- `--calidad realista_hd` hace lo mismo en 1080p (≈2.3× el precio por segundo) y `--calidad realista_kling` usa Kling
  O3 con primer cuadro, último cuadro y tus fotos a la vez: el respaldo para tomas con manos o personas.
- **Que no parezca IA**: si la toma, el guion o el pedido muestran personas, se pide piel, manos y mirada reales
  (`realism_people`); el presentador se graba como con celular (`realism_phone`); el color dramático del estilo cede ante
  la luz que pediste, y la revisión reprueba lo que se ve artificial aunque el producto esté bien (menos de 6 de 10 en
  realismo; el borrador no). Eso puede repetir más tomas, siempre dentro de `qc.max_retries` y tu presupuesto.
- El montaje conserva los cuadros por segundo de las tomas (`fps: auto`); pide un número en `edit.fps` para cambiarlo.
- En el servicio, `comercial` con `"vista_previa": true` hace solo los cuadros de inicio y fin de cada toma (centavos)
  para aprobarlos; el comercial después los reutiliza sin cobrarlos otra vez.

## 4. Imágenes y diseños

**Fotos de producto** (`imagenes`): se usan las mismas fotos de referencia, el mismo perfil y el mismo estilo que en los videos.
Cada foto se adapta al tipo de producto: el tenis "en el pie, a media zancada en pavimento mojado", el reloj "en la
muñeca sobre un escritorio de piel", la bebida "en la barra con hielo y condensación". La foto de catálogo usa fondo
neutro listo para Shopify o Amazon. Claude revisa cada foto contra tus originales y, si algo cambió (la etiqueta,
la forma o el color), la repite con la corrección.

**Diseños** (`disenos`, o la app): plantillas en `config/designs/`: `post-feed`, `historia`, `banner`, `oferta`,
`oferta-historia`, `novedad` y `novedad-historia`, `financiamiento`, `ficha-tecnica`, `carrusel`, `ad-cuadrado` y
`google-rectangulo`. `aviso` y `vacante` (y sus `-historia`) no llevan producto: son una escena vacía con tus textos. Cada una es un YAML que puedes copiar y ajustar (cajas de texto,
colores, `slides:` del carrusel). Textos extra en `copy:`: `price_before`, `discount` ("30%", "2x1" o vacío para
calcularlo), `deadline`, `tag` y `slides: [{title, subtitle}]`.

Las muestras que enseña el panel de Riverrun («Pedir un diseño») salen de `scripts/muestras_disenos.py`; córrelo cuando
cambies una de esas plantillas. `needs:` en el YAML dice qué no puede faltar: se revisa antes de gastar
(`vidios/design_texts.py`).

 los modelos de IA todavía escriben mal las letras, así que aquí **la IA solo hace la foto**
y deja vacío el espacio donde va el texto. El texto lo compone Vidios con tipografía real:
- sale tal cual lo escribiste (acentos, ñ, precios), y si es largo se ajusta solo a su caja;
- se garantiza que se lea (contraste mínimo WCAG 4.5:1, con un velo suave si el fondo es claro);
- lleva tu logo, tus colores y tu tipografía (`brand:`);
- si no escribes el texto, Claude lo redacta en español sin inventar precios ni promesas.

Cambiar el texto, los colores o el logo cuesta **$0**: `disenos <p> --sin-generar` recompone sobre los fondos ya generados.

### Pósters de motos (y autos)

Cuatro plantillas al estilo de las campañas de agencias de motos:

| Plantilla | Cómo se ve | Textos que usa |
|---|---|---|
| `poster-pista` (9:16) | pista mojada con tormenta y reflejo; el modelo enorme con letra gastada e inclinada; frase con `///` | `model`, `tagline` |
| `ficha-tecnica` (4:5) | fondo claro; especificaciones con flechas; modelo con subrayado y marca de agua; tus dos logos y sucursales | `specs`, `model`, `footer` |
| `agencia` (4:5) | la moto frente a la agencia; precio con su etiqueta y una línea indicadora; modelo en letra de contorno | `price_label`, `price`, `model` |
| `financiamiento` (4:5) | túnel con neón rojo; frase grande; sello "ENGANCHE desde 10% hasta 60 MESES"; logos de financieras; letra legal | `title`, `model`, `finance_*`, `legal` |

Cómo se evita cualquier error:
- **Texto:** todo lo escribe Vidios con tipografía real, incluidas Anton, Archivo Black y Barlow (con licencia OFL, dentro del proyecto). La IA nunca dibuja letras.
- **Tu moto:** se pega pixel por pixel.
- **Datos:** las especificaciones, los precios y las condiciones de crédito solo aparecen si tú los escribes. Si falta un dato, ese elemento simplemente no se dibuja; nunca se inventa.
- **Fachada:** pon una foto real de tu agencia en `brand/fachada.jpg` (en la app: "Foto real de tu agencia") y la plantilla `agencia` la usa como fondo. Sin costo y sin letreros con letras raras.

Marca: `brand.logo` (tu logo), `brand.logo2` (la marca de la moto o el distribuidor) y `brand.partner_logos` (financieras). Todo se configura en la app o en `project.yaml`.

### Personalizar cada formato sin tocar código

En la app, cada formato tiene un botón **Ajustar**. En `project.yaml` es `design_overrides`:

```yaml
design_overrides:
  poster-pista:
    style: neon-rojo          # otra escena: genera un fondo nuevo y guarda el anterior
    product_scale: 1.15       # producto más grande o más chico (gratis)
    product_shift: [0, -0.04] # súbelo o bájalo (gratis)
    title_font: wide          # display · wide · italic · bold · o la ruta de tu .ttf
    title_color: accent       # cualquier color de tu marca o #RRGGBB
    hide: [tagline]           # quita elementos
    elements: {price: {color: accent}}   # cualquier ajuste de un elemento
```

Para cambios grandes, copia la plantilla a `projects/<p>/designs/<nombre>.yaml` y edítala; esa copia gana.

Las plantillas se adaptan solas:
- **Textos largos:** se ajustan al espacio, y el nombre largo del modelo pasa a dos líneas.
- **Logos poco visibles:** si un logo no contrasta con el fondo, se le pone una placa detrás.
- **Línea indicadora:** sale del precio y llega al producto, sea cual sea su tamaño.
- **Datos faltantes:** si falta un dato, ese elemento no aparece.

### Producto 100 % fiel (modo fiel, activado por defecto)

La IA puede cambiar sin querer una etiqueta, un logo o una proporción. Para evitarlo, en las fotos héroe, de catálogo
y de ambiente, y en los fondos de los diseños, **la IA nunca dibuja tu producto**:
1. Vidios recorta tu foto real (quita el fondo con `rembg`, o por color si el fondo es liso).
2. La IA genera solo la **escena vacía**, dejando libre el lugar del producto (`product_box`).
3. Vidios pega tu producto **pixel por pixel** y lo integra para que se vea fotografiado ahí, no pegado:
   - encuentra sus puntos reales de contacto con el piso (las dos llantas y la pata de una moto en 3/4, la base de
     un frasco) y sombrea cada uno, más una sombra larga hacia el lado contrario de la luz;
   - ajusta solo la exposición y el balance de blancos globales hacia la luz de la escena, como lo haría la cámara
     (`composite.harmonize`; con `0` quedan los pixeles exactos). La forma, la etiqueta y los logos nunca se tocan;
   - quita restos y halos del fondo original, envuelve un poco los bordes con la luz de la escena e iguala el grano;
   - la escena se genera con la misma altura y ángulo de cámara y la misma dirección de luz que tu foto (Claude lo
     lee de la foto; también puedes fijarlo con `hero_view: {camera: ..., light: ...}` en el perfil).

Las tomas donde el producto tiene que estar en una pose que tu foto no muestra (en el pie, en la mano, cenital) siguen
generándose con IA, pero con un QC más estricto (`images.qc_floors`). Para pasar una toma a modo fiel, agrégale
`mode: composite` y su `product_box` en `config/imagesets/`; para desactivarlo, usa `fidelity.default_mode: generate`.
Para el mejor resultado, sube una foto **grande** (si se amplía más de 1.5× Vidios te avisa) con **fondo liso** o un PNG
transparente, y marca cuál usar con `hero_ref:`. Con fondos llenos de cosas (un garaje, por ejemplo), el recorte puede
arrastrar objetos pegados al producto.

### Editar fácil

Cada foto fiel y cada diseño trae una carpeta `editable/` con:
- **`editor.html`**: ábrelo en el navegador, arrastra o escala el producto, cambia textos, tamaños y colores, apaga
  capas y descarga PNG o JPG. Funciona sin internet.
- **`.psd`** con capas (fondo, sombras, producto, textos), para Photoshop o Photopea.
- **`.svg`** con el texto real y editable, para Figma, Illustrator o Canva.
- `capas/` en PNG y `doc.json` con las posiciones.

Editar con palabras: `python -m vidios editar <p> 01 "fondo de mármol blanco con luz de mañana"`. En las fotos fieles
solo se vuelve a hacer la escena, así que el producto no puede cambiar. Las ediciones se acumulan, y el take anterior
sigue disponible con `elegir --imagenes`. Si editas un `fondo-<plantilla>`, el diseño se rehace solo.

Si cambias la foto del producto, su `product_box` o las sombras, puedes recomponer todo gratis, sin llamar a la API:
`python -m vidios imagenes <p> --recomponer`.

Instalación del modo fiel: `pip install -e ".[fiel]"`. Sin `rembg`, Vidios recorta por color, lo que funciona con
fondos lisos.

⚠ **Antes de la primera corrida**: los paths de los modelos de imagen no están en la documentación pública de
Higgsfield. Abre <https://console.higgsfield.ai>, entra al API Playground del modelo (Nano Banana Pro, Seedream 4.5 o
Marketing Studio Image, y los de escena Seedream 4.5 text-to-image y Soul 2), copia su path en
`config/settings.yaml → image_models` y pon `verified: true`. Si el path
está mal, Vidios te avisa exactamente qué corregir y no cobra nada.

Costo aproximado por variante: 7 fotos + 3 fondos ≈ $0.64 (las 6 escenas fieles ≈ $0.04 cada una y 4 fotos generadas con Nano Banana Pro ≈ $0.10).

### Estudio de imagen (desde Riverrun)

Cinco herramientas para el negocio, como trabajos del servicio (`vidios/studio.py`, contrato en
`chatbot-platform/docs/motor-creativo.md`):

| Herramienta | Qué hace | Costo |
|---|---|---|
| **Ideas** | Claude propone conceptos (ángulo, escena, título y botón) y el negocio guarda o descarta cada uno | gratis |
| **Variaciones** | 1 a 4 imágenes de un pedido en 1:1, 4:5, 9:16 o 16:9, con tu producto real y una composición distinta cada una | una escena por imagen (~$0.04) |
| **Clonar estilo** | Subes una imagen que te gusta; se copia su lugar, luz y composición (nunca sus textos ni logos) con tu producto | igual que variaciones |
| **Traducir** | Tus diseños en inglés, portugués o francés; precios y cifras quedan idénticos | gratis |
| **Editar con palabras** | "Cambia el título a…" es gratis; "fondo de mármol" rehace solo la escena | 0 o una escena |

Formatos, composiciones e idiomas se ajustan en `config/settings.yaml → studio`. Lo ya hecho con el mismo pedido no
se vuelve a cobrar.

## 5. Reglas para que se vea 100 % real

En los videos, la física de movimiento del perfil (`physics_motion`: derrape, inclinación, salpicadura, spray) solo
entra en las tomas con `motion: true`. Las tomas quietas (macro, detalle, heroica final) usan solo la física de
materiales (`physics`), para que el modelo no invente un piloto o una salpicadura que contradiga la acción.


1. **Fotos buenas = producto fiel.** Varios ángulos, fondo limpio, sin dedos ni reflejos raros.
2. **Una acción + un movimiento de cámara por toma**, de 4–6 s.
3. **Física, no adjetivos**: "gotas de condensación que escurren" funciona; "increíble" no hace nada.
4. Los logos y el texto se agregan en el montaje (`edit.title`), no se le piden al modelo.
5. Si una toma falla el QC varias veces: revisa `estado`, escribe un `extra:` en esa toma, simplifica la acción o
   prueba esa toma con `model: kling-o3-ref`.

## Desarrollo

```bash
pip install -e ".[dev,director]" && pytest      # 39 pruebas (API y Claude simulados, ffmpeg real, fotos → campaña completa)
```

`vidios/higgsfield.py` cliente API · `prompts.py` prompts/payloads · `pipeline.py` orquestación, QC, reintentos,
presupuesto, estado · `qc.py` revisión · `director.py` detección y descripción · `media.py` fotos/cuadros ·
`assemble.py` ffmpeg · `cli.py`.
