-- Aviso de pago o precio y medir a todos. Ver src/team/price-alerts.ts, src/team/measure.ts y docs/equipo-de-agentes.md.
--  - `ad_whatsapp_drafts.launch_price`: el precio del producto de Contenido cuando se publicó el anuncio (el que pudo
--    salir en su texto o su imagen). El Auditor lo compara cada hora con el precio de hoy en el inventario y, si cambió,
--    avisa al dueño en el momento (urgencia `pago_o_precio`). Vacío en los anuncios publicados antes de esta migración:
--    para esos se usa el precio que tiene hoy el producto de Contenido.
--  - `team_decisions`: los avisos al Vendedor que proponen Calidad de chats e Inventario y precios se anotan y los mide
--    el dueño (aprobado = acierto, rechazado = error).
-- Para deshacerla: ALTER TABLE ad_whatsapp_drafts DROP COLUMN launch_price; y volver los dos CHECK de team_decisions a
-- sus listas de 150_team_scores.sql (antes, borrar las filas con source = 'aviso_vendedor').

ALTER TABLE ad_whatsapp_drafts ADD COLUMN IF NOT EXISTS launch_price text CHECK (launch_price IS NULL OR length(launch_price) <= 60);

ALTER TABLE team_decisions DROP CONSTRAINT IF EXISTS team_decisions_source_check;
ALTER TABLE team_decisions ADD CONSTRAINT team_decisions_source_check
  CHECK (source IN ('juicio_anuncio', 'tarea', 'propuesta', 'chat_calificado', 'aviso_vendedor'));

ALTER TABLE team_decisions DROP CONSTRAINT IF EXISTS team_decisions_target_kind_check;
ALTER TABLE team_decisions ADD CONSTRAINT team_decisions_target_kind_check
  CHECK (target_kind IS NULL OR target_kind IN ('anuncio', 'tarjeta', 'conversacion', 'tarea', 'accion', 'prueba', 'aviso', 'producto'));
