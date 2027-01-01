# Publicar directo en Facebook e Instagram, sin Zernio

Para las páginas de Facebook y cuentas de Instagram **de tu propia empresa** (quien administra la instalación). Se
conectan con OAuth a una app de Meta tuya y Riverrun publica y programa ahí sin pasar por Zernio. Solo el
superadministrador puede conectarlas.

Las redes de tus clientes siguen por Zernio, igual que LinkedIn, TikTok, YouTube y las demás: ver [zernio.md](zernio.md).

## Qué hace y qué no

| | Directo | Por Zernio |
|---|---|---|
| Publicar ya, programar, cambiar, cancelar, reintentar | Sí | Sí |
| Mensajes, comentarios y estadísticas | No | Sí |
| Cuenta en las redes que incluye el plan | No | Sí |

- **Archivos:** hasta 10 por publicación y un solo video. Facebook no acepta fotos y video juntos. Instagram solo acepta
  JPG: las fotos PNG y WEBP se convierten solas.
- **Una publicación con redes directas y de Zernio** (por ejemplo Facebook directo y LinkedIn) se guarda como dos, y el
  panel lo avisa.
- **Al subir un archivo** también se guarda una copia en Zernio, como siempre: la instalación necesita su llave de Zernio
  aunque la publicación salga directo.
- **Los anuncios** van aparte, con Meta Ads MCP: ver [anuncios.md](anuncios.md).

## Conectar

Necesitas ser administrador de la página. El Instagram debe ser una cuenta profesional vinculada a esa página.

1. En [developers.facebook.com](https://developers.facebook.com/apps) crea una app de tipo negocio y agrégale los casos de
   uso para administrar páginas y para publicar en Instagram. Los permisos que Riverrun pide son `pages_show_list`,
   `pages_read_engagement`, `pages_manage_posts`, `instagram_basic`, `instagram_content_publish`, `business_management`,
   `ads_read` y `ads_management` (Meta pide los dos últimos cuando la página está en un portafolio de negocios; aquí no se
   usan para anuncios).
2. En el inicio de sesión con Facebook de la app, agrega esta dirección de redirección OAuth:
   `https://TU_DOMINIO/meta/publish/callback`
3. Quien va a conectar debe tener un rol en la app (administrador, desarrollador o evaluador). Así basta el acceso
   estándar: la revisión de Meta se pide para conectar cuentas de personas sin un rol.
4. En el `.env` del servidor (nunca en `.env.example`) y reinicia:

   ```
   META_PUBLISH_APP_ID=...
   META_PUBLISH_APP_SECRET=...
   ```

   **No uses `META_APP_ID` para esto:** apaga los mensajes de Facebook e Instagram por Zernio de todos tus clientes.
5. Pon la app en modo **Activo** (Live). En modo de desarrollo, lo que publicas solo lo ven las personas con un rol en la app.
6. En **Ajustes → Redes sociales**, elige tu empresa arriba y pulsa **Conectar directo con Facebook**. Acepta todos los
   permisos y elige las cuentas.
7. Publica algo real y ábrelo **sin haber iniciado sesión**, para confirmar que cualquiera lo ve.

Si la misma página ya estaba conectada por Zernio, aparece dos veces al publicar: la directa dice «directo». Elige solo una.

## Cómo funciona

- **Conexión** (`src/social/meta-publish-connect.ts`): el regreso de Facebook sirve una vez, vence en 30 minutos y solo vale
  en el navegador que lo pidió. El token de cada página se guarda cifrado en `meta_publish_connections` y nunca sale al panel.
- **Publicación** (`src/social/direct-posts.ts`): la hora la lleva Riverrun con el trabajo `social_direct_post`, que guarda
  en qué paso va cada red. Si el servidor se reinicia, se retoma sin repetir lo que ya salió.
- **Si Meta no confirma**, no se vuelve a mandar sola: queda como *No salió* con el aviso de revisar la red. En Instagram
  primero se le pregunta a Meta si salió.
- **No sale, y vuelve a borrador con aviso al equipo,** si el negocio está en pausa, si la plataforma está en modo de prueba
  o si el servidor estuvo apagado más de 24 horas después de su hora.
- **Archivos:** Meta los descarga de `/social-media/:id`, con un enlace firmado que vence a las 6 horas.
- **Si se retira el permiso** en Facebook, la red pide **Reconectar**.
- **Versión de Graph:** `META_PUBLISH_GRAPH_VERSION` (por omisión `v25.0`).
