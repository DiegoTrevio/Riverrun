-- Equipo de agentes como complemento de pago por negocio (docs/equipo-de-agentes.md, «Venderlo a clientes»).
-- Un plan con `team_addon_cents` (sin IVA, en la moneda del plan, por periodo) ofrece el Equipo; mientras la suscripción
-- lo tiene encendido, el tope de IA de la cuenta suma `team_ai_usd_per_month`. Sin precio (0), el plan no lo ofrece.
ALTER TABLE plans
  ADD COLUMN IF NOT EXISTS team_addon_cents      integer NOT NULL DEFAULT 0 CHECK (team_addon_cents >= 0),
  ADD COLUMN IF NOT EXISTS team_ai_usd_per_month numeric NOT NULL DEFAULT 0 CHECK (team_ai_usd_per_month >= 0 AND team_ai_usd_per_month <= 100000);

-- `team_addon`: lo que eligió el dueño desde el panel del Equipo. `team_addon_billed`: lo que ya se cobra en el proveedor
-- (lo último que se le pidió y confirmó, como `social_extras`); la revisión periódica empareja los dos.
ALTER TABLE subscriptions
  ADD COLUMN IF NOT EXISTS team_addon            boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS team_addon_billed     boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS team_addon_changed_at timestamptz;

-- Excepción del superadmin: el negocio usa el Equipo sin el complemento (demostraciones, planes anteriores).
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS team_override boolean NOT NULL DEFAULT false;
