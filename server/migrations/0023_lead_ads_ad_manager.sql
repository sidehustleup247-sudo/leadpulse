-- LeadPulse Step 7 of 14: Instant Lead Ads Sync & Basic Ad Manager Controls
-- Adds 4 tenant-isolated tables with strict FORCE RLS and idempotent leadgen dedupe.

CREATE TABLE IF NOT EXISTS lp_v2.ad_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('meta_ads', 'google_ads')),
  account_name text NOT NULL DEFAULT 'Ad Account',
  external_account_id text NOT NULL,
  access_token_encrypted text,
  refresh_token_encrypted text,
  app_secret_encrypted text,
  verify_token text NOT NULL DEFAULT '',
  google_webhook_key_hash text,
  status text NOT NULL DEFAULT 'unconfigured' CHECK (status IN ('connected', 'unconfigured', 'error')),
  last_synced_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ad_accounts_ws_prov_ext_uniq UNIQUE (workspace_id, provider, external_account_id)
);

CREATE TABLE IF NOT EXISTS lp_v2.lead_ad_mappings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  ad_account_id uuid REFERENCES lp_v2.ad_accounts(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('meta_ads', 'google_ads')),
  external_form_id text NOT NULL,
  name text NOT NULL DEFAULT 'Lead Ad Form Mapping',
  pipeline_id uuid REFERENCES lp_v2.pipelines(id) ON DELETE SET NULL,
  stage_id uuid REFERENCES lp_v2.pipeline_stages(id) ON DELETE SET NULL,
  tags_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  field_map_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  workflow_trigger_event text NOT NULL DEFAULT 'ad_lead.received',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lead_ad_mappings_ws_prov_form_uniq UNIQUE (workspace_id, provider, external_form_id)
);

CREATE TABLE IF NOT EXISTS lp_v2.ad_campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  ad_account_id uuid REFERENCES lp_v2.ad_accounts(id) ON DELETE SET NULL,
  provider text NOT NULL CHECK (provider IN ('meta_ads', 'google_ads')),
  external_campaign_id text,
  name text NOT NULL,
  objective text NOT NULL DEFAULT 'leads' CHECK (objective IN ('leads', 'conversions', 'traffic', 'awareness')),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  daily_budget_cents integer NOT NULL DEFAULT 2000 CHECK (daily_budget_cents >= 100),
  lifetime_budget_cents integer,
  currency text NOT NULL DEFAULT 'USD',
  targeting_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  metrics_snapshot_json jsonb NOT NULL DEFAULT '{"spendCents":0,"impressions":0,"clicks":0,"leadsCount":0,"conversionsCount":0,"revenueCents":0,"cplCents":null,"roas":null}'::jsonb,
  budget_confirmed_at timestamptz,
  published_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ad_campaigns_ws_status_idx ON lp_v2.ad_campaigns (workspace_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS lp_v2.ad_lead_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('meta_ads', 'google_ads')),
  external_lead_id text NOT NULL,
  external_form_id text NOT NULL DEFAULT '',
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  opportunity_id uuid REFERENCES lp_v2.opportunities(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'processed' CHECK (status IN ('processed', 'ignored', 'error')),
  error_text text,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ad_lead_events_ws_prov_lead_uniq UNIQUE (workspace_id, provider, external_lead_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.ad_accounts,
  lp_v2.lead_ad_mappings,
  lp_v2.ad_campaigns,
  lp_v2.ad_lead_events
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.ad_accounts, lp_v2.lead_ad_mappings, lp_v2.ad_campaigns, lp_v2.ad_lead_events FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.ad_accounts, lp_v2.lead_ad_mappings, lp_v2.ad_campaigns, lp_v2.ad_lead_events FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  ad_tables text[] := ARRAY[
    'ad_accounts',
    'lead_ad_mappings',
    'ad_campaigns',
    'ad_lead_events'
  ];
BEGIN
  FOREACH tbl IN ARRAY ad_tables LOOP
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
