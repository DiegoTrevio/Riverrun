-- Stripe: al pasar de anual a mensual, el cambio queda programado para el fin del año pagado. Aquí se anota lo que ese
-- cambio ya lleva aparte del plan (redes extra y Equipo de agentes), distinto de lo que se cobra en el periodo en curso
-- (`social_extras`, `team_addon_billed`).
ALTER TABLE subscriptions
  ADD COLUMN IF NOT EXISTS pending_social_extras integer NOT NULL DEFAULT 0 CHECK (pending_social_extras >= 0),
  ADD COLUMN IF NOT EXISTS pending_team_addon    boolean NOT NULL DEFAULT false;

-- Los cambios programados antes de esto quitaron esos conceptos de la suscripción: ya no se cobran en ninguna de sus fases.
-- Se anota así para que la revisión periódica los vuelva a sumar (al cambio programado o, si se deshace, al plan actual).
UPDATE subscriptions SET social_extras = 0, team_addon_billed = false WHERE provider = 'stripe' AND pending_plan_key <> '';
