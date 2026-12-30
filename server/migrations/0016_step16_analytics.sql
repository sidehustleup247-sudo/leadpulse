-- LeadPulse Step 16 of 18 (Phase 8A): First-Party Tracking (Month-Partitioned),
-- Multi-Touch Attribution, ETL Ad Connectors, Drag-and-Drop Dashboards & White-Label PDF Reports
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

-- 1. tracking_events (PARTITIONED BY RANGE on occurred_at!)
CREATE TABLE IF NOT EXISTS lp_v2.tracking_events (
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  visitor_id text NOT NULL,
  session_id text NOT NULL DEFAULT '',
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  event_type text NOT NULL DEFAULT 'pageview',
  page_url text NOT NULL DEFAULT '',
  referrer text NOT NULL DEFAULT '',
  cta_label text NOT NULL DEFAULT '',
  utm_source text NOT NULL DEFAULT '',
  utm_medium text NOT NULL DEFAULT '',
  utm_campaign text NOT NULL DEFAULT '',
  utm_term text NOT NULL DEFAULT '',
  utm_content text NOT NULL DEFAULT '',
  gclid text NOT NULL DEFAULT '',
  fbclid text NOT NULL DEFAULT '',
  msclkid text NOT NULL DEFAULT '',
  ttclid text NOT NULL DEFAULT '',
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  consent_granted boolean NOT NULL DEFAULT true,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, occurred_at)
) PARTITION BY RANGE (occurred_at);

CREATE TABLE IF NOT EXISTS lp_v2.tracking_events_2026_12 PARTITION OF lp_v2.tracking_events
  FOR VALUES FROM ('2026-12-01 00:00:00+00') TO ('2027-01-01 00:00:00+00');
CREATE TABLE IF NOT EXISTS lp_v2.tracking_events_2027_01 PARTITION OF lp_v2.tracking_events
  FOR VALUES FROM ('2027-01-01 00:00:00+00') TO ('2027-02-01 00:00:00+00');
CREATE TABLE IF NOT EXISTS lp_v2.tracking_events_2027_02 PARTITION OF lp_v2.tracking_events
  FOR VALUES FROM ('2027-02-01 00:00:00+00') TO ('2027-03-01 00:00:00+00');
CREATE TABLE IF NOT EXISTS lp_v2.tracking_events_default PARTITION OF lp_v2.tracking_events DEFAULT;

CREATE INDEX IF NOT EXISTS tracking_events_ws_vis_idx ON lp_v2.tracking_events (workspace_id, visitor_id, occurred_at ASC);
CREATE INDEX IF NOT EXISTS tracking_events_ws_contact_idx ON lp_v2.tracking_events (workspace_id, contact_id, occurred_at ASC) WHERE contact_id IS NOT NULL;

-- 2. ad_connections
CREATE TABLE IF NOT EXISTS lp_v2.ad_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('google_ads', 'meta_ads', 'ga4', 'gsc', 'gbp', 'stripe')),
  account_name text NOT NULL DEFAULT '',
  external_account_id text NOT NULL,
  access_token_encrypted text,
  refresh_token_encrypted text,
  status text NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'disconnected', 'error')),
  last_synced_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ad_connections_ws_prov_ext_uniq UNIQUE (workspace_id, provider, external_account_id)
);

-- 3. daily_metrics (normalized ETL warehouse table)
CREATE TABLE IF NOT EXISTS lp_v2.daily_metrics (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  metric_date date NOT NULL,
  source text NOT NULL,
  campaign text NOT NULL DEFAULT 'all',
  impressions integer NOT NULL DEFAULT 0,
  clicks integer NOT NULL DEFAULT 0,
  spend_cents integer NOT NULL DEFAULT 0,
  leads_count integer NOT NULL DEFAULT 0,
  conversions_count integer NOT NULL DEFAULT 0,
  revenue_cents integer NOT NULL DEFAULT 0,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT daily_metrics_ws_date_src_camp_uniq UNIQUE (workspace_id, metric_date, source, campaign)
);
CREATE INDEX IF NOT EXISTS daily_metrics_ws_date_idx ON lp_v2.daily_metrics (workspace_id, metric_date DESC);

-- 4. dashboards
CREATE TABLE IF NOT EXISTS lp_v2.dashboards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  is_default boolean NOT NULL DEFAULT false,
  share_token_hash text UNIQUE,
  share_password_hash text,
  share_enabled boolean NOT NULL DEFAULT false,
  share_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 5. dashboard_widgets
CREATE TABLE IF NOT EXISTS lp_v2.dashboard_widgets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  dashboard_id uuid NOT NULL REFERENCES lp_v2.dashboards(id) ON DELETE CASCADE,
  widget_type text NOT NULL CHECK (widget_type IN ('kpi', 'timeseries', 'attribution', 'table', 'funnel')),
  title text NOT NULL,
  metric_key text NOT NULL,
  grid_x integer NOT NULL DEFAULT 0,
  grid_y integer NOT NULL DEFAULT 0,
  grid_w integer NOT NULL DEFAULT 3,
  grid_h integer NOT NULL DEFAULT 2,
  position integer NOT NULL DEFAULT 0,
  config_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dashboard_widgets_dash_idx ON lp_v2.dashboard_widgets (workspace_id, dashboard_id, position);

-- 6. report_schedules
CREATE TABLE IF NOT EXISTS lp_v2.report_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  dashboard_id uuid REFERENCES lp_v2.dashboards(id) ON DELETE SET NULL,
  name text NOT NULL,
  cadence text NOT NULL DEFAULT 'weekly' CHECK (cadence IN ('weekly', 'monthly')),
  recipients_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  branding_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  date_range_days integer NOT NULL DEFAULT 30 CHECK (date_range_days >= 1 AND date_range_days <= 365),
  is_active boolean NOT NULL DEFAULT true,
  last_run_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 7. report_runs
CREATE TABLE IF NOT EXISTS lp_v2.report_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  schedule_id uuid REFERENCES lp_v2.report_schedules(id) ON DELETE SET NULL,
  dashboard_id uuid REFERENCES lp_v2.dashboards(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'failed')),
  pdf_object_key text,
  pdf_sha256 text,
  emailed_to_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  error_text text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS report_runs_ws_idx ON lp_v2.report_runs (workspace_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.tracking_events,
  lp_v2.tracking_events_2026_12,
  lp_v2.tracking_events_2027_01,
  lp_v2.tracking_events_2027_02,
  lp_v2.tracking_events_default,
  lp_v2.ad_connections,
  lp_v2.daily_metrics,
  lp_v2.dashboards,
  lp_v2.dashboard_widgets,
  lp_v2.report_schedules,
  lp_v2.report_runs
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.tracking_events, lp_v2.ad_connections, lp_v2.daily_metrics, lp_v2.dashboards, lp_v2.dashboard_widgets, lp_v2.report_schedules, lp_v2.report_runs FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.tracking_events, lp_v2.ad_connections, lp_v2.daily_metrics, lp_v2.dashboards, lp_v2.dashboard_widgets, lp_v2.report_schedules, lp_v2.report_runs FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  step16_tables text[] := ARRAY[
    'tracking_events',
    'ad_connections',
    'daily_metrics',
    'dashboards',
    'dashboard_widgets',
    'report_schedules',
    'report_runs'
  ];
BEGIN
  FOREACH tbl IN ARRAY step16_tables LOOP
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
