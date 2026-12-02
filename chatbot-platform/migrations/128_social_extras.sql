-- Redes extra: un plan puede incluir cierto número de redes de Zernio y cobrar cada red conectada de más cada mes
-- (precio sin IVA, en la moneda del plan). Sin precio por red extra (0), el plan no cobra redes de más.
ALTER TABLE plans
  ADD COLUMN IF NOT EXISTS social_accounts_included   integer NOT NULL DEFAULT 0 CHECK (social_accounts_included >= 0),
  ADD COLUMN IF NOT EXISTS social_account_extra_cents integer NOT NULL DEFAULT 0 CHECK (social_account_extra_cents >= 0);
-- Redes extra que ya se cobran en la suscripción del proveedor (lo último que se le pidió y confirmó).
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS social_extras integer NOT NULL DEFAULT 0 CHECK (social_extras >= 0);
