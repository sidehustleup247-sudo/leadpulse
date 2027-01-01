-- LeadPulse Step 4 of 14: Social DM Channels (Instagram DM, Facebook Messenger, TikTok & LinkedIn)
-- Extends msg_channel enum and adds 3 tenant-isolated tables with strict FORCE RLS.

ALTER TYPE lp_v2.msg_channel ADD VALUE IF NOT EXISTS 'instagram_dm';
ALTER TYPE lp_v2.msg_channel ADD VALUE IF NOT EXISTS 'facebook_messenger';
ALTER TYPE lp_v2.msg_channel ADD VALUE IF NOT EXISTS 'tiktok_dm';
ALTER TYPE lp_v2.msg_channel ADD VALUE IF NOT EXISTS 'linkedin_dm';

-- 1. social_dm_connections (encrypted page/IG tokens, OAuth state, honest status)
CREATE TABLE IF NOT EXISTS lp_v2.social_dm_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('instagram', 'facebook', 'tiktok', 'linkedin')),
  account_name text NOT NULL DEFAULT '',
  external_page_id text NOT NULL,
  ig_business_id text NOT NULL DEFAULT '',
  access_token_encrypted text,
  refresh_token_encrypted text,
  app_secret_encrypted text,
  verify_token text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'unconfigured' CHECK (status IN ('connected', 'pending_approval', 'unconfigured', 'error')),
  last_synced_at timestamptz,
  last_error text,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT social_dm_conn_ws_prov_page_uniq UNIQUE (workspace_id, provider, external_page_id)
);
CREATE INDEX IF NOT EXISTS social_dm_conn_ext_idx ON lp_v2.social_dm_connections (provider, external_page_id);

-- 2. social_comment_rules (keyword -> DM automation rules)
CREATE TABLE IF NOT EXISTS lp_v2.social_comment_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL REFERENCES lp_v2.social_dm_connections(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('instagram', 'facebook')),
  name text NOT NULL DEFAULT 'Comment Keyword Rule',
  post_id text NOT NULL DEFAULT '',
  keyword text NOT NULL,
  match_mode text NOT NULL DEFAULT 'contains' CHECK (match_mode IN ('contains', 'exact', 'starts_with')),
  dm_reply_text text NOT NULL DEFAULT '',
  public_reply_text text NOT NULL DEFAULT '',
  rate_limit_per_hour integer NOT NULL DEFAULT 30 CHECK (rate_limit_per_hour >= 1 AND rate_limit_per_hour <= 500),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS social_comment_rules_ws_idx ON lp_v2.social_comment_rules (workspace_id, is_active);

-- 3. social_comment_events (idempotent deduplication by external_comment_id!)
CREATE TABLE IF NOT EXISTS lp_v2.social_comment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  connection_id uuid NOT NULL REFERENCES lp_v2.social_dm_connections(id) ON DELETE CASCADE,
  rule_id uuid REFERENCES lp_v2.social_comment_rules(id) ON DELETE SET NULL,
  provider text NOT NULL CHECK (provider IN ('instagram', 'facebook')),
  external_comment_id text NOT NULL,
  post_id text NOT NULL DEFAULT '',
  author_id text NOT NULL DEFAULT '',
  author_name text NOT NULL DEFAULT '',
  comment_text text NOT NULL DEFAULT '',
  matched_keyword text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'matched' CHECK (status IN ('matched', 'dm_sent', 'rate_limited', 'ignored', 'error')),
  error_text text,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT social_comment_events_ws_prov_cid_uniq UNIQUE (workspace_id, provider, external_comment_id)
);
CREATE INDEX IF NOT EXISTS social_comment_events_ws_rate_idx ON lp_v2.social_comment_events (workspace_id, rule_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.social_dm_connections,
  lp_v2.social_comment_rules,
  lp_v2.social_comment_events
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.social_dm_connections, lp_v2.social_comment_rules, lp_v2.social_comment_events FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.social_dm_connections, lp_v2.social_comment_rules, lp_v2.social_comment_events FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  social_tables text[] := ARRAY[
    'social_dm_connections',
    'social_comment_rules',
    'social_comment_events'
  ];
BEGIN
  FOREACH tbl IN ARRAY social_tables LOOP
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
