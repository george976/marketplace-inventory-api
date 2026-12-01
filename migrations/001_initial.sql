CREATE SCHEMA marketplace;
CREATE TABLE marketplace.tenants (
  id uuid PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE marketplace.items (
  tenant_id uuid NOT NULL REFERENCES marketplace.tenants(id),
  id uuid NOT NULL,
  name text NOT NULL,
  available integer NOT NULL CHECK (available >= 0),
  unit_price integer NOT NULL CHECK (unit_price > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  PRIMARY KEY (tenant_id, id)
);
CREATE TABLE marketplace.reservations (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  item_id uuid NOT NULL,
  user_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 10000),
  amount bigint NOT NULL CHECK (amount > 0 AND amount <= 21474836470000),
  currency char(3) NOT NULL,
  status text NOT NULL CHECK (status IN ('HELD', 'CHECKED_OUT', 'EXPIRED')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  CHECK (expires_at = created_at + interval '3 minutes'),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, id, user_id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES marketplace.items(tenant_id, id)
);
CREATE INDEX reservations_expiry_idx ON marketplace.reservations(tenant_id, expires_at, id)
  WHERE status = 'HELD';
CREATE TABLE marketplace.orders (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  reservation_id uuid NOT NULL,
  user_id uuid NOT NULL,
  amount bigint NOT NULL CHECK (amount > 0),
  currency char(3) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, reservation_id),
  FOREIGN KEY (tenant_id, reservation_id, user_id)
    REFERENCES marketplace.reservations(tenant_id, id, user_id)
);
-- Durable payment command/ledger. No actual card data or external charges.
CREATE TABLE marketplace.payment_intents (
  tenant_id uuid NOT NULL,
  order_id uuid NOT NULL,
  provider_key uuid NOT NULL UNIQUE,
  amount bigint NOT NULL CHECK (amount > 0),
  currency char(3) NOT NULL,
  status text NOT NULL CHECK (status IN ('PENDING', 'SIMULATED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  processed_at timestamptz,
  PRIMARY KEY (tenant_id, order_id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES marketplace.orders(tenant_id, id)
);
CREATE TABLE marketplace.idempotency (
  tenant_id uuid NOT NULL REFERENCES marketplace.tenants(id),
  user_id uuid NOT NULL,
  key uuid NOT NULL,
  request_hash text NOT NULL,
  status_code integer CHECK (status_code IN (201, 404, 409, 422)),
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((status_code IS NULL) = (response IS NULL)),
  PRIMARY KEY (tenant_id, user_id, key)
);

-- Every business table is tenant-scoped at the database layer.
-- Missing/empty transaction context fails closed. Runtime role is neither owner nor BYPASSRLS.
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['items','reservations','orders','payment_intents','idempotency']
  LOOP
    EXECUTE format('ALTER TABLE marketplace.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE marketplace.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('CREATE POLICY tenant_isolation ON marketplace.%I
      USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)', table_name);
  END LOOP;
END $$;

REVOKE ALL ON SCHEMA marketplace FROM PUBLIC;
GRANT USAGE ON SCHEMA marketplace TO marketplace_app;
-- Tenant registry is read only and not exposed through HTTP. Workers enumerate IDs.
GRANT SELECT (id) ON marketplace.tenants TO marketplace_app;
GRANT SELECT ON marketplace.items TO marketplace_app;
GRANT UPDATE (available) ON marketplace.items TO marketplace_app;
GRANT SELECT, INSERT ON marketplace.reservations TO marketplace_app;
GRANT UPDATE (status) ON marketplace.reservations TO marketplace_app;
GRANT SELECT, INSERT ON marketplace.orders TO marketplace_app;
GRANT SELECT, INSERT ON marketplace.payment_intents TO marketplace_app;
GRANT UPDATE (status, processed_at) ON marketplace.payment_intents TO marketplace_app;
GRANT SELECT, INSERT ON marketplace.idempotency TO marketplace_app;
GRANT UPDATE (status_code, response) ON marketplace.idempotency TO marketplace_app;
