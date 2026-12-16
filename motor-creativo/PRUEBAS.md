# Primeras pruebas con la API real de Higgsfield

Escalera de pruebas: cada paso cuesta poco y confirma algo nuevo. Si un paso falla, **detente** y manda lo que
salió en pantalla (ver "Qué mandar si algo falla"). Nada se cobra dos veces: si repites un comando, retoma donde se
quedó. Toda la escalera cuesta **unos $4.50 USD** de saldo de Higgsfield.

## 0. Preparar (una vez)

> En el servidor de Riverrun (Droplet) no hace falta este paso: el motor ya corre en Docker. Cambia
> `python -m vidios` por `docker compose exec motor python -m vidios` (desde `chatbot-platform/`) en cada comando de abajo.

```bash
git clone https://github.com/DiegoTrevio/Riverrun.git && cd Riverrun/motor-creativo
python -m venv .venv && source .venv/bin/activate      # Windows: .venv\Scripts\activate
pip install -e ".[director,fiel,app]"
cp .env.example .env
```

1. Instala **ffmpeg** (`brew install ffmpeg` · `winget install ffmpeg`).
2. En <https://console.higgsfield.ai> crea una API key y **carga saldo** (es aparte de tu plan; con $10 sobra).
   Pega `HF_API_KEY_ID` y `HF_API_KEY_SECRET` en `.env`.
3. En <https://console.anthropic.com> crea una llave y pégala en `ANTHROPIC_API_KEY` (detecta el producto, escribe
   textos y revisa la calidad; cada proyecto gasta centavos).
4. Anota tu **saldo de Higgsfield** antes de empezar: al final lo comparamos con lo que calcula Vidios.
5. Pon 1 a 3 fotos de **un solo producto** en una carpeta, por ejemplo `fotos-prueba/`. Mejor si el producto se ve
   completo y bien iluminado.

## 1. Revisión gratis · $0

```bash
python -m vidios revisar
```

Esperado: "✓ Higgsfield acepta tus llaves" y "✓ ffmpeg instalado". Si dice que rechazó tus llaves, revisa que
copiaste ID y SECRET completos, sin espacios ni comillas.

## 2. Crear el proyecto de prueba · $0 en Higgsfield

```bash
python -m vidios crear fotos-prueba/ --nombre prueba --variantes 1
python -m vidios revisar prueba
python -m vidios plan prueba --calidad borrador
```

- `crear` sin `--generar` solo arma el proyecto (Claude detecta qué es tu producto).
- Abre `projects/prueba/output/cutouts/`: ahí está **tu producto recortado**. Debe verse limpio, sin pedazos del
  fondo. Si no, usa una foto con el producto más separado del fondo.
- `plan` muestra cada toma con su costo. No gasta.

## 3. Prueba real mínima · ~$0.50

```bash
python -m vidios revisar prueba --probar --video
```

Genera 1 imagen (~$0.003) y 1 toma de 4 s en 480p (~$0.47). Confirma uploads, referencias, descarga del video y
la sintaxis `@Image1` de Seedance. Abre el video que indica: **el producto debe verse igual a tu foto**.

## 4. Un diseño y una foto · ~$0.10

```bash
python -m vidios disenos prueba --plantillas post-feed --presupuesto-imagenes 0.5
python -m vidios imagenes prueba --solo 01-hero --presupuesto-imagenes 0.5
```

Revisa `projects/prueba/output/designs/post-feed.png` y `output/images/`: que la escena se vea real, que el
producto no tape el texto y que la sombra caiga del lado correcto.

## 5. Una toma de cada calidad barata · ~$0.95

```bash
python -m vidios generar prueba --calidad borrador  --tomas 01 --takes 1 --presupuesto 1
python -m vidios generar prueba --calidad economico --tomas 01 --takes 1 --presupuesto 1
```

Compara `output/borrador/shots/` contra `output/economico/shots/`: ¿cuál conserva mejor el producto? Eso decide
qué calidad usar para producir barato.

## 5b. Una toma realista con tu producto real · ~$1.50

```bash
python -m vidios generar prueba --calidad realista --tomas 01 --takes 1 --vista-previa --presupuesto 1
python -m vidios generar prueba --calidad realista --tomas 01 --takes 1 --presupuesto 3
```

La primera línea solo hace los cuadros de inicio y fin (`output/realista/keyframes/01-…_t1.png` y `…_t1_fin.png`):
revisa que el producto se vea bien puesto en la escena. La segunda hace el video y lo reutiliza. Revisa en
`output/realista/shots/` que el producto no cambie y que el video termine en el cuadro de fin, y en `estado` qué dijo la
revisión de fidelidad (`fidelidad`, parecido 0-1 al inicio, a la mitad y al final).

## 6. Un comercial completo en borrador · ~$2.95

```bash
python -m vidios todo prueba --calidad borrador --presupuesto 4
python -m vidios estado prueba
```

Sale `projects/prueba/output/final_borrador.mp4`. `estado` muestra cada toma, su revisión de calidad y el **total
estimado gastado**: compáralo con lo que bajó tu saldo en la consola (la prueba del paso 3 no entra en ese total).

## 7. La app · $0 para entrar

```bash
python -m vidios app        # http://127.0.0.1:8765
```

Abre el proyecto `prueba`, cambia textos y toca **Actualizar textos (gratis)**. Genera solo si quieres probar
otro formato; la app siempre muestra el costo y pide confirmación.

## Topes de seguridad

- Cada comando tiene tope: `--presupuesto` (video) y `--presupuesto-imagenes`. Por defecto son $15 y $5 **por
  variante** (en `config/settings.yaml` → `budget.max_usd` e `images.max_usd`).
- Todo comando que gasta muestra el costo y pide confirmación. No uses `--si` en las pruebas.
- Si falta saldo o las llaves están mal, la corrida se detiene de inmediato sin intentar lo demás.

## Qué mandar si algo falla

1. El comando que corriste y **todo** lo que salió en pantalla (incluye el `X-Correlation-ID` si aparece).
2. `projects/prueba/output/state.json` (no tiene llaves ni fotos).
3. Cuánto bajó tu saldo en la consola de Higgsfield.

No mandes el archivo `.env`.

## Qué ajustamos después de las pruebas

| Si pasa esto | Se corrige en |
|---|---|
| Un campo no lo acepta el modelo (error 422) | `config/settings.yaml` → `models` / `image_models` |
| El producto no sale fiel en el video del paso 3 | `reference_syntax` del modelo de video |
| El saldo bajó distinto a lo que dice `estado` | `price_per_second_usd` / `price_per_image_usd` |
| La revisión de calidad rechaza tomas buenas o aprueba malas | `qc.min_score` |
| La revisión de fidelidad repite tomas buenas o deja pasar un producto cambiado | `fidelity_check.min_*` / `slack` |
| El video realista no termina en el cuadro de fin o se ve un salto | `end_frame.zoom` (más chico) o `end_frame: none` en esa toma |
| La escena no deja espacio al producto o al texto | `product_box` / `layout` de la plantilla |
| Fotos de estudio, fichas o anuncios gráficos salen sin el estilo pedido | `marketing_studio.estudios.*.estilos.*.buscar` (nombre del preset en la lista de Higgsfield) o `preset_id` |
| Fotos de estudio o modelos Marketing Studio cobran distinto | `marketing_studio.price_per_image_usd` / `image_models.marketing-studio-*.price_per_image_usd` |
| Seedream 5.0 Pro rechaza un campo o una resolución | `image_models.seedream-5-pro*` (su esquema completo no está publicado) |
| El personaje de marca no se ve igual en el video | usar la hoja como referencia está sin probar: revisar `@Image1` en `video_presentador` |
