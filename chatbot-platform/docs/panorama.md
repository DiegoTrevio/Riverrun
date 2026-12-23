# Panorama: el negocio completo en una vista

La pantalla **Panorama** (`#/panorama`, solo administradores) junta inventario, contenido, anuncios, publicaciones, chats, cotizaciones y ventas. Solo lee: lo único que cambia algo es el botón «Pausar anuncio».

## Lo que no cuadra

| Aviso | Cuándo sale |
|---|---|
| Anuncios sin agente que conteste | Hay anuncios a WhatsApp publicados y ningún agente encendido con un WhatsApp conectado |
| Anuncio de algo que ya no se ofrece | La unidad del anuncio está apartada, vendida, desactivada o borrada y el anuncio sigue gastando |
| Precio distinto | El precio del inventario cambió después de publicar el anuncio |
| Publicación de algo que ya no se ofrece | Está programada y muestra una pieza de esa unidad |
| Venta sin marcar | Se ganó una oportunidad en los últimos 30 días y la única unidad de su cotización sigue «disponible». Solo unidades con ubicación o enlace de su ficha; con dos o más unidades en la cotización no se adivina |

## Espera por ti

En un solo lugar: chats que esperan a una persona, propuestas del equipo de agentes, tus propias propuestas del Copiloto (nadie ve las de otra persona), aprendizajes y avisos por revisar, anuncios revisados y listos, cotizaciones y cobros por aprobar, y borradores de publicación.

## Del inventario a la venta y recorrido de cada producto

Las cifras de cada etapa en los últimos 30 días y, por producto de Contenido (hasta 20, los de más movimiento), sus piezas, anuncios activos, publicaciones, chats que trajeron sus anuncios, cotizaciones y ventas. Los montos van por moneda, sin convertir.

## Lo que pasa solo al cambiar el inventario

Al editar, borrar o importar conceptos, o al aplicar el cotizador escrito:

- El producto de Contenido que salió de esa unidad toma el nombre y el precio nuevos. Las piezas ya hechas no cambian.
- Si una unidad deja de ofrecerse y sigue en anuncios publicados o publicaciones programadas, se avisa a los administradores. Nada se pausa ni se cancela solo.
- No se puede lanzar ni reanudar un anuncio de una unidad apartada, vendida o desactivada. Pausar siempre se puede.

Si algo de esto falla, el cambio del inventario queda guardado y la falla se anota en Registros.

Para saber qué muestra una publicación, la pieza debe venir de la galería («Publicar en redes» en Contenido o Publicidad) o del Copiloto. Un archivo subido a mano, o una publicación hecha antes de este cambio, no se puede relacionar con una unidad.

## Copiloto, Equipo e IA conectada

La herramienta de consulta `ver_panorama` (área `datos`) devuelve lo mismo. El Jefe del Equipo la revisa cada día y le pasa al dueño lo que no cuadra. No incluye los títulos de tus conversaciones con el Copiloto, solo cuántas propuestas hay. Ojo al crear una llave de IA: el área `datos` deja ver este resumen de todo el negocio (nombres y precios de productos, anuncios, ventas y pendientes), aunque la llave no incluya las demás áreas. No trae datos de clientes.

API: `GET /api/panorama`. Código: `src/panorama/`, `src/routes/panorama.ts`, `public/js/panorama.js`. Pruebas: `test/panorama.test.ts` y `npm run test:ads:ux`. Sin migraciones.
