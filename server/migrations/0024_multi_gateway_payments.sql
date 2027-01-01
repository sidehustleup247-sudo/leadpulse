-- LeadPulse Step 8 of 14: Multi-Gateway Payment Layer (Stripe, Razorpay, PayPal)
-- Adds payment_gateways & payment_webhook_events with strict FORCE RLS.

CREATE TABLE IF NOT EXISTS lp_v2.payment_gateways (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('stripe', 'razorpay', 'paypal')),
  display_name text NOT NULL DEFAULT '',
  mode text NOT NULL DEFAULT 'test' CHECK (mode IN ('test', 'live')),
  currency text NOT NULL DEFAULT 'USD',
  credentials_encrypted text,
  apple_pay_domains_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_default boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_gateways_ws_prov_mode_uniq UNIQUE (workspace_id, provider, mode)
);
CREATE INDEX IF NOT EXISTS payment_gateways_ws_default_idx ON lp_v2.payment_gateways (workspace_id, is_default, enabled);

CREATE TABLE IF NOT EXISTS lp_v2.payment_webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('stripe', 'razorpay', 'paypal')),
  event_id text NOT NULL,
  event_type text NOT NULL,
  normalized_event text,
  order_id uuid REFERENCES lp_v2.orders(id) ON DELETE SET NULL,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_webhook_events_ws_prov_eid_uniq UNIQUE (workspace_id, provider, event_id)
);
CREATE INDEX IF NOT EXISTS payment_webhook_events_ws_created_idx ON lp_v2.payment_webhook_events (workspace_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.payment_gateways,
  lp_v2.payment_webhook_events
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.payment_gateways, lp_v2.payment_webhook_events FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.payment_gateways, lp_v2.payment_webhook_events FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  pay_tables text[] := ARRAY[
    'payment_gateways',
    'payment_webhook_events'
  ];
BEGIN
  FOREACH tbl IN ARRAY pay_tables LOOP
    EXECUTE format('ALTER TABLE lp_v2.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE lp_v2.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_select ON lp_v2.%I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_insert ON lp_v2.%I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_update ON lp_v2.%I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_delete ON lp_v2.%I', tbl, tbl);
    EXECUTE format('CREATE POLICY %I_tenant_select ON lp_v2.%I FOR SELECT TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))', tbl, tbl);
    EXECUTE format('CREATE POLICY %I_tenant_insert ON lp_v2.%I FOR INSERT TO leadpulse_app WITH CHECK (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))', tbl, tbl);
    EXECUTE format('CREATE POLICY %I_tenant_update ON lp_v2.%I FOR UPDATE TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id)) WITH CHECK (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))', tbl, tbl);
    EXECUTE format('CREATE POLICY %I_tenant_delete ON lp_v2.%I FOR DELETE TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))', tbl, tbl);
  END LOOP;
END
$$;
