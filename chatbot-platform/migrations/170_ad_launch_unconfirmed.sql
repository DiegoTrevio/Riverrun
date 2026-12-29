-- «Sin confirmar»: se pidió publicar el anuncio y no se sabe si Meta lo creó (se cortó la conexión, falló el servidor o el
-- proceso se cayó). No se edita, revisa ni borra: publicar otro a ciegas sería pagar dos.
ALTER TABLE ad_whatsapp_drafts DROP CONSTRAINT IF EXISTS ad_whatsapp_drafts_status_check;
ALTER TABLE ad_whatsapp_drafts ADD CONSTRAINT ad_whatsapp_drafts_status_check
  CHECK (status IN ('draft', 'checked', 'launching', 'unconfirmed', 'launched', 'paused', 'failed'));
-- Hasta cuándo repetir la misma petición es seguro (Zernio reconoce la llave 24 horas); vacío = no se repite.
ALTER TABLE ad_whatsapp_drafts ADD COLUMN IF NOT EXISTS retry_until timestamptz;
-- Los que ya habían quedado en duda y se mostraban como «No se publicó».
UPDATE ad_whatsapp_drafts SET status = 'unconfirmed', checked_version = NULL,
       error = 'No sabemos si el anuncio se publicó: puede estar activo y gastando. Búscalo en el Administrador de anuncios de Meta y dinos aquí si salió.'
 WHERE status = 'failed' AND (error LIKE 'No hubo respuesta de Zernio;%' OR error LIKE 'El lanzamiento se interrumpió;%');
