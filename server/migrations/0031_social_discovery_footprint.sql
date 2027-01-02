-- LeadPulse: Legal Social Lead Discovery & Public Business Footprint
-- Adds 5 tenant-isolated tables in lp_v2 with strict FORCE RLS:
-- signal_monitors, intent_signals, social_hashtag_quota, business_footprints, footprint_sources_log.

CREATE TABLE IF NOT EXISTS lp_v2.signal_monitors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  keywords_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  hashtags_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  excluded_terms_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  locations_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  enabled_sources_json jsonb NOT NULL DEFAULT '["hackernews"]'::jsonb,
  schedule text NOT NULL DEFAULT 'manual' CHECK (schedule IN ('manual', 'hourly', 'daily')),
  active boolean NOT NULL DEFAULT true,
  last_run_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS signal_monitors_ws_idx ON lp_v2.signal_monitors (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS lp_v2.intent_signals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  monitor_id uuid REFERENCES lp_v2.signal_monitors(id) ON DELETE SET NULL,
  source_platform text NOT NULL,
  source_method text NOT NULL CHECK (source_method IN ('official_api', 'ad_library', 'hashtag_api', 'connected_page', 'licensed_search')),
  external_id text NOT NULL,
  author_handle text NOT NULL DEFAULT '',
  source_url text NOT NULL DEFAULT '',
  snippet text NOT NULL DEFAULT '',
  published_at timestamptz,
  matched_keywords_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ai_intent_score integer CHECK (ai_intent_score IS NULL OR (ai_intent_score >= 0 AND ai_intent_score <= 100)),
  ai_intent_label text CHECK (ai_intent_label IS NULL OR ai_intent_label IN ('high_intent', 'medium', 'noise', 'competitor')),
  ai_reason text NOT NULL DEFAULT '',
  ai_draft_outreach text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'saved', 'dismissed', 'promoted')),
  linked_prospect_id uuid REFERENCES lp_v2.prospects(id) ON DELETE SET NULL,
  linked_contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT intent_signals_ws_platform_ext_uniq UNIQUE (workspace_id, source_platform, external_id)
);
CREATE INDEX IF NOT EXISTS intent_signals_ws_status_idx ON lp_v2.intent_signals (workspace_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS intent_signals_ws_score_idx ON lp_v2.intent_signals (workspace_id, ai_intent_score DESC NULLS LAST);

CREATE TABLE IF NOT EXISTS lp_v2.social_hashtag_quota (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  ig_user_id text NOT NULL,
  hashtag text NOT NULL,
  first_used_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT social_hashtag_quota_ws_ig_tag_uniq UNIQUE (workspace_id, ig_user_id, hashtag)
);
CREATE INDEX IF NOT EXISTS social_hashtag_quota_window_idx ON lp_v2.social_hashtag_quota (workspace_id, ig_user_id, first_used_at DESC);

CREATE TABLE IF NOT EXISTS lp_v2.business_footprints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  entity_type text NOT NULL CHECK (entity_type IN ('prospect', 'contact', 'company')),
  entity_id uuid NOT NULL,
  canonical_domain text NOT NULL DEFAULT '',
  public_profiles_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  active_ads_count integer NOT NULL DEFAULT 0,
  tech_stack_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  public_contacts_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  company_signals_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ai_summary text NOT NULL DEFAULT '',
  ai_icebreaker text NOT NULL DEFAULT '',
  last_enriched_at timestamptz,
  opt_out_flag boolean NOT NULL DEFAULT false,
  opted_out_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT business_footprints_ws_entity_uniq UNIQUE (workspace_id, entity_type, entity_id)
);
CREATE INDEX IF NOT EXISTS business_footprints_ws_domain_idx ON lp_v2.business_footprints (workspace_id, canonical_domain);

-- Append-only provenance ledger (no UPDATE grant/policy; DELETE allowed strictly for GDPR/DPDP erasure)
CREATE TABLE IF NOT EXISTS lp_v2.footprint_sources_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  entity_type text NOT NULL CHECK (entity_type IN ('prospect', 'contact', 'company')),
  entity_id uuid NOT NULL,
  field text NOT NULL,
  value_preview text NOT NULL DEFAULT '',
  source_provider text NOT NULL,
  source_url text NOT NULL DEFAULT '',
  confidence numeric(4, 2) NOT NULL DEFAULT 0,
  legal_basis text NOT NULL CHECK (legal_basis IN ('official_api', 'ad_library', 'public_business_info', 'licensed_provider')),
  fetched_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS footprint_sources_log_ws_entity_idx ON lp_v2.footprint_sources_log (workspace_id, entity_type, entity_id, fetched_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.signal_monitors,
  lp_v2.intent_signals,
  lp_v2.social_hashtag_quota,
  lp_v2.business_footprints
TO leadpulse_app;

-- Provenance ledger is append-only (no UPDATE) with DELETE solely for opt-out / erasure cascades
GRANT SELECT, INSERT, DELETE ON lp_v2.footprint_sources_log TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.signal_monitors, lp_v2.intent_signals, lp_v2.social_hashtag_quota, lp_v2.business_footprints, lp_v2.footprint_sources_log FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.signal_monitors, lp_v2.intent_signals, lp_v2.social_hashtag_quota, lp_v2.business_footprints, lp_v2.footprint_sources_log FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  rw_tables text[] := ARRAY[
    'signal_monitors',
    'intent_signals',
    'social_hashtag_quota',
    'business_footprints'
  ];
BEGIN
  FOREACH tbl IN ARRAY rw_tables LOOP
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

-- Append-only RLS on footprint_sources_log (SELECT, INSERT, DELETE for erasure; NO UPDATE policy)
ALTER TABLE lp_v2.footprint_sources_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE lp_v2.footprint_sources_log FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS footprint_sources_log_tenant_select ON lp_v2.footprint_sources_log;
DROP POLICY IF EXISTS footprint_sources_log_tenant_insert ON lp_v2.footprint_sources_log;
DROP POLICY IF EXISTS footprint_sources_log_tenant_delete ON lp_v2.footprint_sources_log;
CREATE POLICY footprint_sources_log_tenant_select ON lp_v2.footprint_sources_log FOR SELECT TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id));
CREATE POLICY footprint_sources_log_tenant_insert ON lp_v2.footprint_sources_log FOR INSERT TO leadpulse_app WITH CHECK (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id));
CREATE POLICY footprint_sources_log_tenant_delete ON lp_v2.footprint_sources_log FOR DELETE TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id));
