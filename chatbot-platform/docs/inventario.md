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

Si esa unidad sigue en anuncios o publicaciones programadas, se avisa a los administradores y sale en [Panorama](panorama.md). Los cambios de nombre y precio pasan solos a su producto en Contenido.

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
