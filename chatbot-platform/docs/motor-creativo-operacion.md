# Motor creativo: operación

Guía para quien administra el servidor. El motor creativo (carpeta `motor-creativo/`, antes Vidios) genera fotos de
producto, diseños, anuncios por plataforma y videos con la API de Higgsfield. Es **opcional**: si no lo activas, el resto
de Riverrun funciona igual que siempre. Cómo hablan el backend y el motor está en el [contrato](motor-creativo.md).

## Qué es, en el servidor

- Un contenedor más, `motor`, dentro del mismo `docker compose`, con el perfil `motor` (como `https` para Caddy).
- **No publica puertos.** Solo lo alcanza el backend, por una red interna (`http://motor:8790`), y cada petición lleva
  `MOTOR_TOKEN`. El motor sale a internet por una red solo suya (`motor_salida`) para hablar con Higgsfield y Anthropic;
  desde ahí no alcanza la base de datos, Redis, Evolution ni el convertidor de PDF.
- Endurecido como los demás servicios: sin root (usuario `motor`), sin privilegios (`cap_drop: ALL`,
  `no-new-privileges`), raíz de solo lectura, tope de memoria y de procesos, registros que rotan.
- Sus datos viven en el volumen `motordata` (`/data` dentro del contenedor): fotos de producto, marcas, recortes, piezas
  generadas y la cola de trabajos.
- El modelo de recorte (rembg, ~170 MB) ya viene dentro de la imagen: el motor no descarga nada al arrancar.

## Activar y desactivar

| Qué | Cómo |
|---|---|
| Al instalar | `./riverrun install` pregunta (opcional) las llaves de Higgsfield y la de Anthropic. Si das las de Higgsfield, lo activa. Sin preguntas: `HF_API_KEY_ID=… HF_API_KEY_SECRET=… ANTHROPIC_API_KEY=… ./riverrun install --non-interactive` |
| Después | `./riverrun motor activar`: pide las llaves que falten (sin mostrarlas en pantalla), construye la imagen **antes** de cambiar nada, agrega `motor` a `COMPOSE_PROFILES`, genera `MOTOR_TOKEN` y reinicia el backend |
| Apagarlo | `./riverrun motor desactivar`: quita el perfil, vacía `MOTOR_TOKEN` (el panel deja de ofrecer el módulo de contenido) y detiene el contenedor. Los datos de `motordata` se conservan y se siguen respaldando; las llaves quedan en `.env` |
| Ver cómo está | `./riverrun motor estado` (o `./riverrun status`, que lo incluye) |

Reinstalar con `./riverrun install` respeta un motor apagado a propósito (llaves en `.env` pero sin activar): para
encenderlo usa `./riverrun motor activar`.

Activo quiere decir dos cosas a la vez: `motor` en `COMPOSE_PROFILES` (Compose arranca el servicio) y `MOTOR_TOKEN`
definido (el backend ofrece el módulo; el motor no arranca sin token). `./riverrun preflight` avisa si no coinciden.

## Llaves

| Variable | Para qué | Dónde vive |
|---|---|---|
| `HF_API_KEY_ID`, `HF_API_KEY_SECRET` | API de Higgsfield (todas las piezas con costo). Se sacan de tu cuenta de Higgsfield, sección API | `.env` → solo el contenedor `motor` |
| `ANTHROPIC_API_KEY` | Recomendada: el motor revisa la calidad de cada pieza y escribe los textos de los anuncios. Sin ella esas dos cosas no se hacen, y cada imagen o video donde la IA redibuja tu producto espera a que la compares con tu foto antes de publicarla | `.env` → solo el contenedor `motor` |
| `MOTOR_TOKEN` | Contraseña entre el backend y el motor. La genera el instalador; nunca se muestra | `.env` → `motor` y `backend` |

El backend, el panel y los negocios **nunca** ven las llaves de Higgsfield ni de Anthropic; `./riverrun status` solo dice
si existen (sí/no). Para cambiar una llave: edítala en `.env` y corre `./riverrun restart`. Para cambiar `MOTOR_TOKEN`:
`./riverrun motor desactivar` y `./riverrun motor activar` (genera uno nuevo y reinicia los dos lados).

Higgsfield no tiene llaves de prueba: en staging, cada trabajo que se genere también se cobra.

## Costos y saldo

- Cada trabajo con costo gasta **saldo de tu cuenta de Higgsfield** (y un poco de Anthropic). Riverrun aparta el costo
  estimado del presupuesto de IA de la cuenta del negocio antes de empezar y liquida con lo que el motor registró al
  terminar (ver el contrato). Recortes, recomponer diseños y el video de anuncio con tomas existentes son gratis.
- Referencia aproximada (precios de Higgsfield de diciembre de 2026, sin verificar contra una corrida real): un
  comercial de 5 tomas de 5 s ronda 3 USD en borrador, 1.60 USD en el nivel económico y 7 USD en final; un juego de
  fotos y anuncios, centavos por imagen. Los precios que usa el motor están en `motor-creativo/config/settings.yaml`
  (`price_per_second_usd` y los modelos de imagen); después de las primeras corridas reales compáralos con lo que
  descontó Higgsfield y ajústalos.
- **El saldo de Higgsfield se ve en tu cuenta de Higgsfield**; Riverrun no lo consulta. Si se acaba, los trabajos
  terminan con el error `higgsfield_balance` y el negocio ve un mensaje claro. Pon una alerta de saldo bajo en
  Higgsfield si la ofrece.

## Estado y registros

- `./riverrun status` → sección **Motor creativo**: sano / arrancando / no sano / desactivado, trabajos corriendo y en
  cola, si están las llaves (sí/no), ffmpeg y el recorte.
- `./riverrun logs motor` → registros en vivo (el detalle de un `motor_error` está aquí, no en el panel).
- Ajustes en `.env` (todos con valor por omisión): `MOTOR_WORKERS` (trabajos a la vez, 1), `MOTOR_JOB_RETENTION_DAYS`
  (30), `MOTOR_MEM_LIMIT` (1536m), `MOTOR_TMP_SIZE` (512m, cuenta dentro de la memoria), `VIDIOS_CUTOUT_METHOD`
  (vacío = automático; `colorkey` usa menos memoria pero solo sirve con fondos lisos). Aplica con `./riverrun restart`.
- Memoria: el motor suma hasta 1.5 GB al servidor mientras recorta o monta videos. En un VPS de 4 GB deja
  `MOTOR_WORKERS=1`; `./riverrun preflight` suma su tope con los demás cuando está activo.

## Respaldos y restauración

- El respaldo diario (y `./riverrun backup`) incluye el volumen `motordata` como una parte más, cifrada igual que las
  otras (`motordata.tar.gz.gpg`): fotos de producto de los clientes, marcas, recortes aprobados, piezas generadas y la
  cola. Queda fuera solo `cache/` y `tmp/`, que el motor vuelve a crear.
- Con el motor apagado la parte va vacía (o con lo que quedó de cuando estaba activo).
- `./riverrun restore` detiene el motor, restaura su volumen junto con lo demás y lo vuelve a levantar. Un respaldo de
  antes de que existiera el motor no trae esa parte: el volumen del motor se queda como está.
- Las piezas generadas pueden pesar (videos): revisa el espacio con `./riverrun status` y la retención
  (`BACKUP_KEEP_*`).

## Actualizar

`./riverrun update` trata al motor como al backend: si está activo, construye su imagen nueva con lo demás **sin
arrancarla**, respalda primero, levanta, y exige que el backend **y** el motor queden sanos. Si el motor no queda sano,
vuelve atrás todo junto (código, imagen del backend e imagen anterior del motor, guardada como `riverrun-motor:previous`).
Los cambios en `motor-creativo/` también pasan por el CI antes de que `update` los acepte.

## Problemas comunes

| Síntoma | Qué revisar |
|---|---|
| `status`: «No sano» o el contenedor se reinicia | `./riverrun logs motor`. «Falta MOTOR_TOKEN»: `./riverrun motor activar` |
| `status`: «Llaves: Higgsfield no» | Faltan `HF_API_KEY_ID`/`HF_API_KEY_SECRET` en `.env` → `./riverrun motor activar` |
| Trabajos con `higgsfield_auth` | Higgsfield rechazó la llave: revisa o vuelve a crear la llave en tu cuenta de Higgsfield, cámbiala en `.env` y `./riverrun restart` |
| Trabajos con `higgsfield_balance` | Sin saldo en Higgsfield: recarga en tu cuenta |
| Trabajos con `budget_exceeded` | El trabajo costaría más que lo apartado del presupuesto del negocio; es del lado del negocio, no del servidor |
| `blocked_cutout` | El negocio debe aprobar el recorte de su producto antes del modo fiel |
| El panel dice que crear fotos y videos con IA todavía no está activo | `MOTOR_TOKEN` vacío o el motor desactivado: `./riverrun motor estado`. La cuenta maestra ve siempre Contenido y Publicidad en el menú, con este paso; los demás administradores los ven solo con el motor activo |
| «Este perfil todavía no tiene Contenido y Publicidad» | Con la cuenta maestra, dentro del perfil, abre Contenido y pulsa *Activar Contenido y Publicidad* con su tope de gasto al mes |
| `./riverrun motor activar` falla al construir | Error de red al bajar dependencias o el modelo de recorte; no se cambió nada: reintenta |
| Se queda sin memoria (`OOMKilled`) | Baja `MOTOR_WORKERS` a 1, sube `MOTOR_MEM_LIMIT` si el servidor lo permite, o usa `VIDIOS_CUTOUT_METHOD=colorkey` con fotos de fondo liso |
