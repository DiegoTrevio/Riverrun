-- El plan que el dueño eligió (contratar o cambiar de plan) y que todavía no se confirma. Un plan asignado a mano
-- (accounts.plan_source = 'manual') se conserva hasta que esa elección se cobra o se autoriza: abrir un pago que falla o
-- que se abandona ya no lo quita. Si el superadministrador asigna otro plan mientras tanto, esta elección se borra.
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS owner_plan_key text NOT NULL DEFAULT '';
