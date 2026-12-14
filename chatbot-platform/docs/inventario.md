# Inventario de unidades (casas, autos)

Para negocios que venden unidades únicas, como casas, departamentos o autos, cada concepto de **Cotizaciones → Lista de precios** puede ser una unidad con su inventario.

## Qué guarda cada unidad

- **Disponibilidad:** disponible, apartada o vendida. Al cambiarla, Riverrun anota cuándo cambió.
- **Ubicación** (opcional, hasta 200 caracteres): colonia, ciudad o sucursal.
- **Enlace de la ficha o anuncio** (opcional): debe empezar con `https://`.
- **Fotos reales**, hasta 20, en el orden en que se muestran. Se suben desde el formulario del concepto y quedan también en los archivos de la cuenta. Solo se aceptan imágenes JPG, PNG o WEBP de la misma cuenta. Si se borra el archivo, la foto sale de la unidad.

En el formulario, la sección «Inventario» viene plegada para quien solo cotiza servicios. Se abre sola cuando la unidad ya tiene alguno de estos datos. La lista muestra la columna «Disponibilidad» en cuanto alguna unidad la usa.

## Qué cambia en el chat

El asistente solo ofrece y cotiza lo que está **activo y disponible**. Una unidad apartada o vendida deja de ofrecerse sin borrarla, y las cotizaciones ya hechas no cambian.

## CSV

Al subir la lista en CSV se aceptan tres columnas más:

| Columna | Otros nombres aceptados | Valores |
|---|---|---|
| `estado` | `status`, `disponibilidad` | disponible, apartada (o apartado, reservada), vendida (o vendido) |
| `ubicacion` | `location` | texto libre |
| `enlace` | `liga`, `listing_url` | `https://…` con un sitio válido |

Una celda vacía **no cambia** lo que ya tenía la unidad. Así, subir una lista solo de precios no borra estados, ubicaciones ni enlaces. Al bajar el CSV, estas columnas salen solo si la lista ya se usa como inventario. Las fotos no van en el CSV.

## API

- `POST /api/price-items` y `PUT /api/price-items/:id` aceptan `status` (`available`, `reserved`, `sold`), `location` y `listing_url`. Si no se mandan, se conserva lo que había.
- `PUT /api/price-items/:id/photos` con `{ "photos": ["<id de archivo>", …] }` reemplaza las fotos en ese orden (solo administradores).
- `GET /api/price-items` devuelve `status`, `location`, `listing_url`, `status_changed_at` y `photos`. Con `?active=1` solo devuelve lo activo y disponible.

Si todas las unidades están apartadas o vendidas, el asistente no cotiza hasta que vuelva a haber alguna disponible; sigue contestando con la información del negocio. Por ahora el chat solo usa la disponibilidad: mostrar fotos, ubicación y enlace a los clientes llega en los siguientes pasos, y el enlace pasará por el validador como cualquier otro dato del negocio.

## Importar desde EasyBroker

Una inmobiliaria que ya publica en EasyBroker no tiene que capturar sus casas otra vez. En **Cotizaciones → Lista de precios → Importar de EasyBroker** pega la llave de API de su cuenta de EasyBroker y presiona **Conectar e importar**.

- **La llave** se prueba antes de guardarse y se guarda cifrada. El panel solo muestra sus últimos 4 caracteres. Hay un tope de 10 pruebas de llave por hora y por negocio.
- **Qué llega de cada propiedad publicada:**
  - La clave es el id de EasyBroker (p. ej. `EB-B0579`). También llegan el título, la descripción, la ubicación y el enlace público, este solo si es `https://`.
  - Tipo, recámaras, baños, estacionamientos y metros llegan como atributos.
  - Hasta 10 fotos reales, que quedan en los archivos de la cuenta y cuentan para su almacenamiento.
- **El precio:**
  - Se toma el de venta; si solo se renta, el de renta por mes.
  - Si viene en otra moneda que la de las cotizaciones del negocio, o no se publica, queda **por confirmar**: el asistente no convierte monedas.
  - Al precio publicado no se le suma IVA.
- **Lo que no se toca:**
  - Un concepto capturado a mano con la misma clave no se sobrescribe; aparece como «no importado».
  - La disponibilidad que el negocio cambie en Riverrun (apartada, vendida) se respeta, y una unidad que el negocio apague a mano se queda apagada aunque cambie en EasyBroker.
  - Si alguien captura a mano un concepto con la misma clave mientras se importa, tampoco se toca.
- **Actualización:**
  - Con «Actualizar solo cada 6 horas» encendido, se vuelve a importar sola. «Importar ahora» lo hace al momento, con una pausa de 2 minutos entre una y otra.
  - Solo se vuelve a pedir el detalle y las fotos de lo que cambió en EasyBroker.
- **Lo que se deja de publicar** en EasyBroker se **apaga** (no se borra), y vuelve a ofrecerse si se publica otra vez. Si EasyBroker de pronto no devuelve ninguna propiedad, no se apaga nada a la primera: hace falta que se repita en la siguiente importación.
- **Si algo falla** (llave revocada, EasyBroker caído), el error se ve en la tarjeta y en el registro de la cuenta, y se reintenta en la siguiente vuelta.
  - Una foto que falla por algo pasajero se reintenta en la siguiente vuelta. Una que no existe o no es imagen se cuenta como no bajada y no se reintenta hasta que la propiedad cambie.
  - Lo que no alcanza en una vuelta (300 detalles, 150 fotos o 20 minutos) se completa en la siguiente, empezando por lo nuevo y lo que hace más tiempo no se revisa.
- **Una importación a la vez:** varias instancias no se pisan. Si se cambia la llave o se desconecta a media importación, la importación vieja se detiene sin escribir nada más.
- **Desconectar** borra la llave. Las unidades importadas se quedan, pero ya no se actualizan solas.

`EASYBROKER_API_URL` (opcional) cambia la dirección de la API, por ejemplo al sandbox de EasyBroker (`https://api.stagingeb.com/v1`).

API (solo administradores): `GET /api/provider-connections`, `PUT /api/provider-connections/easybroker` con `{ "secret": "…", "auto_sync": true }` (sin `secret` solo cambia `auto_sync`), `POST /api/provider-connections/easybroker/sync` y `DELETE /api/provider-connections/easybroker`. Cada concepto trae `source` (`easybroker` si se importó).

Por ahora solo EasyBroker. Mercado Libre (autos) llega en el siguiente paso: se conecta con la autorización de Mercado Libre, no con una llave, y usa la misma capa de proveedores (`src/providers/`).
