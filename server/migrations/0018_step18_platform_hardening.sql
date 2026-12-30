-- LeadPulse Step 18 of 18 (Phase 8C): Sub-Account Snapshots, SaaS Rebilling,
-- GDPR / CCPA / India DPDP Data Export & Right-to-Erasure, Production Hardening
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

-- 1. snapshots (versioned niche blueprints)
CREATE TABLE IF NOT EXISTS lp_v2.snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  agency_id uuid NOT NULL REFERENCES lp_v2.agencies(id) ON DELETE CASCADE,
  name text NOT NULL,
  niche text NOT NULL DEFAULT 'General',
  version_number integer NOT NULL DEFAULT 1,
  description text NOT NULL DEFAULT '',
  bundle_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  sha256_hash text NOT NULL,
  created_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS snapshots_ws_idx ON lp_v2.snapshots (workspace_id, created_at DESC);

-- 2. snapshot_imports
CREATE TABLE IF NOT EXISTS lp_v2.snapshot_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  snapshot_id uuid REFERENCES lp_v2.snapshots(id) ON DELETE SET NULL,
  conflict_strategy text NOT NULL DEFAULT 'duplicate' CHECK (conflict_strategy IN ('skip', 'overwrite', 'duplicate')),
  id_map_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  summary_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'failed')),
  imported_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 3. saas_plans (Stripe Connect reselling tiers e.g. $97 / $297 / $497 + usage markup rules)
CREATE TABLE IF NOT EXISTS lp_v2.saas_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  agency_id uuid NOT NULL REFERENCES lp_v2.agencies(id) ON DELETE CASCADE,
  name text NOT NULL,
  slug text NOT NULL,
  monthly_price_cents integer NOT NULL CHECK (monthly_price_cents >= 0),
  currency text NOT NULL DEFAULT 'USD',
  included_credits_micros integer NOT NULL DEFAULT 0,
  markup_rules_json jsonb NOT NULL DEFAULT '{"sms_segment":25,"voice_minute":30,"email_send":20,"ai_token":40,"domain_purchase":15}'::jsonb,
  auto_topup_threshold_micros integer NOT NULL DEFAULT 5000000,
  auto_topup_amount_micros integer NOT NULL DEFAULT 20000000,
  overage_alert_micros integer NOT NULL DEFAULT 2000000,
  stripe_product_id text,
  stripe_price_id text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT saas_plans_agency_slug_uniq UNIQUE (agency_id, slug)
);

-- 4. tenant_subscriptions
CREATE TABLE IF NOT EXISTS lp_v2.tenant_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL UNIQUE REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  plan_id uuid REFERENCES lp_v2.saas_plans(id) ON DELETE SET NULL,
  stripe_subscription_id text,
  stripe_customer_id text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('trialing', 'active', 'past_due', 'cancelled')),
  custom_markup_overrides_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  auto_topup_enabled boolean NOT NULL DEFAULT false,
  overage_alert_sent_at timestamptz,
  current_period_end timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 5. data_export_jobs (GDPR / CCPA / India DPDP ZIP exports)
CREATE TABLE IF NOT EXISTS lp_v2.data_export_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  requested_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  scope text NOT NULL DEFAULT 'workspace' CHECK (scope IN ('workspace', 'contact')),
  subject_contact_id uuid,
  regulation text NOT NULL DEFAULT 'GDPR' CHECK (regulation IN ('GDPR', 'CCPA', 'DPDP')),
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'failed')),
  zip_object_key text,
  zip_sha256 text,
  byte_size integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 6. deletion_requests (Right-to-Erasure cascading scrub jobs)
CREATE TABLE IF NOT EXISTS lp_v2.deletion_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  requested_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  subject_email text NOT NULL DEFAULT '',
  subject_contact_id uuid,
  regulation text NOT NULL DEFAULT 'GDPR' CHECK (regulation IN ('GDPR', 'CCPA', 'DPDP')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed')),
  cascade_summary_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.snapshots,
  lp_v2.snapshot_imports,
  lp_v2.saas_plans,
  lp_v2.tenant_subscriptions,
  lp_v2.data_export_jobs,
  lp_v2.deletion_requests
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.snapshots, lp_v2.snapshot_imports, lp_v2.saas_plans, lp_v2.tenant_subscriptions, lp_v2.data_export_jobs, lp_v2.deletion_requests FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.snapshots, lp_v2.snapshot_imports, lp_v2.saas_plans, lp_v2.tenant_subscriptions, lp_v2.data_export_jobs, lp_v2.deletion_requests FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  step18_tables text[] := ARRAY[
    'snapshots',
    'snapshot_imports',
    'saas_plans',
    'tenant_subscriptions',
    'data_export_jobs',
    'deletion_requests'
  ];
BEGIN
  FOREACH tbl IN ARRAY step18_tables LOOP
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

-- Hardening: enforce RLS + FORCE + tenant policies directly on tracking_events child partitions too
DO $$
DECLARE
  tbl text;
  parts text[] := ARRAY[
    'tracking_events_2026_12',
    'tracking_events_2027_01',
    'tracking_events_2027_02',
    'tracking_events_default'
  ];
BEGIN
  FOREACH tbl IN ARRAY parts LOOP
    IF to_regclass('lp_v2.' || tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE lp_v2.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('ALTER TABLE lp_v2.%I FORCE ROW LEVEL SECURITY', tbl);
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE format('REVOKE ALL ON lp_v2.%I FROM anon', tbl);
      END IF;
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE format('REVOKE ALL ON lp_v2.%I FROM authenticated', tbl);
      END IF;
      EXECUTE format('DROP POLICY IF EXISTS %I_tenant_select ON lp_v2.%I', tbl, tbl);
      EXECUTE format('DROP POLICY IF EXISTS %I_tenant_insert ON lp_v2.%I', tbl, tbl);
      EXECUTE format('DROP POLICY IF EXISTS %I_tenant_update ON lp_v2.%I', tbl, tbl);
      EXECUTE format('DROP POLICY IF EXISTS %I_tenant_delete ON lp_v2.%I', tbl, tbl);
      EXECUTE format('CREATE POLICY %I_tenant_select ON lp_v2.%I FOR SELECT TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))', tbl, tbl);
      EXECUTE format('CREATE POLICY %I_tenant_insert ON lp_v2.%I FOR INSERT TO leadpulse_app WITH CHECK (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))', tbl, tbl);
      EXECUTE format('CREATE POLICY %I_tenant_update ON lp_v2.%I FOR UPDATE TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id)) WITH CHECK (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))', tbl, tbl);
      EXECUTE format('CREATE POLICY %I_tenant_delete ON lp_v2.%I FOR DELETE TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))', tbl, tbl);
    END IF;
  END LOOP;
END
$$;
