-- LeadPulse Step 10 of 14: Native Affiliate & Referral Manager
-- Adds 5 tenant-isolated tables with strict FORCE RLS.

CREATE TABLE IF NOT EXISTS lp_v2.affiliate_programs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL DEFAULT 'Partner Program',
  slug text NOT NULL,
  cookie_window_days integer NOT NULL DEFAULT 30 CHECK (cookie_window_days >= 1 AND cookie_window_days <= 365),
  attribution_model text NOT NULL DEFAULT 'last_touch' CHECK (attribution_model IN ('first_touch', 'last_touch')),
  commission_type text NOT NULL DEFAULT 'percent' CHECK (commission_type IN ('percent', 'fixed')),
  commission_value integer NOT NULL DEFAULT 2000 CHECK (commission_value >= 0),
  recurring_enabled boolean NOT NULL DEFAULT true,
  tier_rules_json jsonb NOT NULL DEFAULT '{"tier1Bps":2000,"tier2Bps":500,"minMaturityDays":14}'::jsonb,
  payout_threshold_cents integer NOT NULL DEFAULT 5000 CHECK (payout_threshold_cents >= 0),
  auto_approve boolean NOT NULL DEFAULT false,
  linked_product_ids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  linked_offer_ids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  swipe_assets_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT affiliate_programs_ws_slug_uniq UNIQUE (workspace_id, slug)
);

CREATE TABLE IF NOT EXISTS lp_v2.affiliates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  program_id uuid NOT NULL REFERENCES lp_v2.affiliate_programs(id) ON DELETE CASCADE,
  parent_affiliate_id uuid REFERENCES lp_v2.affiliates(id) ON DELETE SET NULL,
  name text NOT NULL,
  email text NOT NULL,
  password_hash text,
  referral_code text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'suspended')),
  payout_method text NOT NULL DEFAULT 'paypal' CHECK (payout_method IN ('paypal', 'bank', 'wise', 'manual')),
  payout_details_encrypted text,
  tax_note text NOT NULL DEFAULT '',
  signup_ip_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT affiliates_ws_prog_email_uniq UNIQUE (workspace_id, program_id, email)
);

CREATE TABLE IF NOT EXISTS lp_v2.affiliate_clicks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  program_id uuid NOT NULL REFERENCES lp_v2.affiliate_programs(id) ON DELETE CASCADE,
  affiliate_id uuid NOT NULL REFERENCES lp_v2.affiliates(id) ON DELETE CASCADE,
  visitor_id text NOT NULL DEFAULT '',
  ip_hash text NOT NULL DEFAULT '',
  ua_hash text NOT NULL DEFAULT '',
  referrer text NOT NULL DEFAULT '',
  landing_url text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS affiliate_clicks_ws_aff_idx ON lp_v2.affiliate_clicks (workspace_id, affiliate_id, created_at DESC);

CREATE TABLE IF NOT EXISTS lp_v2.affiliate_payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  affiliate_id uuid NOT NULL REFERENCES lp_v2.affiliates(id) ON DELETE CASCADE,
  amount_cents integer NOT NULL CHECK (amount_cents >= 0),
  currency text NOT NULL DEFAULT 'USD',
  method text NOT NULL DEFAULT 'paypal',
  reference text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed')),
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lp_v2.affiliate_commissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  program_id uuid NOT NULL REFERENCES lp_v2.affiliate_programs(id) ON DELETE CASCADE,
  affiliate_id uuid NOT NULL REFERENCES lp_v2.affiliates(id) ON DELETE CASCADE,
  order_id text NOT NULL,
  tier integer NOT NULL DEFAULT 1 CHECK (tier IN (1, 2)),
  sale_amount_cents integer NOT NULL DEFAULT 0,
  amount_cents integer NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'USD',
  is_recurring boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'clawed_back', 'paid')),
  maturity_date timestamptz,
  payout_id uuid REFERENCES lp_v2.affiliate_payouts(id) ON DELETE SET NULL,
  clawback_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT affiliate_commissions_ws_ord_aff_tier_uniq UNIQUE (workspace_id, order_id, affiliate_id, tier)
);
CREATE INDEX IF NOT EXISTS affiliate_commissions_ws_status_idx ON lp_v2.affiliate_commissions (workspace_id, status, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.affiliate_programs,
  lp_v2.affiliates,
  lp_v2.affiliate_clicks,
  lp_v2.affiliate_payouts,
  lp_v2.affiliate_commissions
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.affiliate_programs, lp_v2.affiliates, lp_v2.affiliate_clicks, lp_v2.affiliate_payouts, lp_v2.affiliate_commissions FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.affiliate_programs, lp_v2.affiliates, lp_v2.affiliate_clicks, lp_v2.affiliate_payouts, lp_v2.affiliate_commissions FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  aff_tables text[] := ARRAY[
    'affiliate_programs',
    'affiliates',
    'affiliate_clicks',
    'affiliate_payouts',
    'affiliate_commissions'
  ];
BEGIN
  FOREACH tbl IN ARRAY aff_tables LOOP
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
