# Enseñarle al agente con archivos

El negocio le da a su agente lo que ya tiene (menú, lista de precios, políticas, página web) y el agente aprende de ahí. Está en **Agentes → tu agente → Información** y en la primera pantalla de **Crea tu agente**.

## Cómo se usa

1. **Enséñale a tu agente**: elige o arrastra hasta 10 archivos, pega enlaces (uno por renglón) o escribe una nota. Todo cabe en la misma tarjeta. Lo escrito y los archivos elegidos siguen ahí si usas otro botón o cambias de sección; se pierden al recargar la página o cerrar sesión.
2. **Leer mi información** los lee de dos en dos. Si uno falla, se queda en la lista con su motivo y los demás siguen.
3. **Revisa lo que aprendió**: cada fuente con sus secciones, para corregir. Nada se guarda hasta pulsar **Guardar y enseñar**; leer otro archivo se suma a la revisión. Dos fotos llamadas igual (`image.jpg`) se conservan las dos.
4. **De dónde aprendió**: la lista de fuentes. Volver a subir un archivo con el mismo nombre reemplaza solo lo suyo; **Volver a leer** actualiza una página (no aparece si su dirección dependía de parámetros, como `menu.php?id=2`, porque no se guardan); **Quitar** borra todo lo que aprendió de ahí. Lo escrito a mano se conserva.
5. **Le falta saber**: precios, horario, ubicación y formas de pago, si todavía no están. Se contestan en una línea.

## Qué se puede subir

| Formato | Cómo se lee |
|---|---|
| Excel (.xlsx) y CSV | Como tabla, sin IA, hasta 50,000 caracteres: cada renglón conserva el nombre de su columna. Las hojas, columnas y renglones ocultos **no** se leen |
| Word (.docx) y PowerPoint (.pptx) | Su texto y tablas; el texto y las diapositivas ocultas no se leen |
| PDF y fotos | Los lee la IA |
| Texto (.txt, .md) | Tal cual |

Hasta 8 MB por archivo. De Word, Excel y PowerPoint se leen hasta 500,000 caracteres, 10,000 renglones, 60 columnas y 50 hojas, y la lectura se corta a los 3 segundos: así un archivo hecho para agotar el servidor no lo detiene (`src/office-text.ts`). Los formatos viejos (.xls, .doc) y los de Excel con macros se rechazan con la indicación de cómo guardarlos. Un documento largo se lee por partes, hasta 120,000 caracteres; si era más largo, la revisión lo dice.

## Avisos antes de guardar

- **Precios que no coinciden**: la misma cosa con dos precios en fuentes distintas (o contra lo que el agente ya sabía). Compara nombres sin fijarse en mayúsculas, acentos ni signos. No detecta nombres escritos de otra forma («Café» y «Café de olla»).
- **¿Tus clientes pueden saber esto?**: columnas llamadas costo, margen, utilidad, ganancia o proveedor, y también comisión, honorarios, candidato, CURP, NSS, RFC, reclutador o notas internas. Se quitan con un clic.

## Listas de vacantes (contratación de personal)

- Un Excel o CSV con una columna **Puesto** o **Vacante** (y al menos tres columnas) se copia renglón por renglón, sin IA, aunque el sueldo diga «$2,400 semanales» o «A tratar».
- Columnas que conviene llevar: Puesto, Zona, Sueldo, Turno, Requisitos, Prestaciones, Plazas y **Estatus**.
- El agente solo dice que una vacante sigue disponible si su estatus es Abierta, Activa, Vigente o Disponible, si dice cuántas plazas hay, o si está bajo el título «Vacantes disponibles». Cubierta, Pausada o Cerrada: dice que ya no lo está. Sin estatus: avisa que lo confirma con el equipo.
- Antes de enviar se revisa que el sueldo, las prestaciones y los requisitos sean de la vacante de la que se habla, y que no se le diga a nadie que quedó contratado o rechazado si una persona del equipo no lo dijo (`src/engine/list-rows.ts`, `src/engine/hiring.ts`).

## Cómo escribir lo que no se permite

«Prohibido», «sin», «libre de» y «no se permite:» con una lista debajo se entienden como un no. «Solo efectivo» basta para que el agente conteste que no se acepta tarjeta; si es la regla de una sola cosa («propinas solo en efectivo»), no se aplica a lo demás.

## Cómo se guarda

- Cada tema (`knowledge_items`) lleva `source_name` (migración 169) y, si es una página, `source_url`. Lo que ya existía queda sin fuente y no se toca.
- Un tema de más de 4,000 caracteres se guarda en partes, por renglones completos, para que el agente use la que corresponde a la pregunta.
- Horario y ubicación van siempre presentes; lo demás, mientras quepa en 12,000 caracteres entre todas las fuentes.
- La dirección se guarda sin parámetros (pueden traer claves). De Google Sheets se conserva la pestaña.
- El nombre del archivo no se le manda a la IA ni entra en los temas: una cifra que solo esté en el nombre no respalda una respuesta.

## API

- `POST /api/chatbots/:id/knowledge/import` y `POST /api/onboarding/import`: leen **una** fuente (`url`, `text` o `file`) y devuelven `sections`, `source_name` y `truncated`, sin guardar. Hasta 40 lecturas por hora por cuenta.
- `POST /api/chatbots/:id/knowledge/import-reviewed`: guarda lo revisado (`sections`, `source_name`, `source_url`). Con `replace_same: true` también reemplaza los temas del mismo título que no son de ninguna fuente.
- `DELETE /api/chatbots/:id/knowledge/sources?name=…` (o `?url=…`): quita todo lo aprendido de una fuente.
- `POST /api/chatbots/wizard`: `knowledge.documents[]` (`name`, `url`, `sections`), hasta 20.
