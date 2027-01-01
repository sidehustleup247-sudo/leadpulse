-- LeadPulse Step 9 of 14: Social Media Planner & Scheduler
-- Adds social_accounts, social_queues, and social_posts with strict FORCE RLS.

CREATE TABLE IF NOT EXISTS lp_v2.social_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('facebook', 'instagram', 'linkedin', 'x', 'youtube', 'tiktok')),
  account_name text NOT NULL,
  external_account_id text NOT NULL,
  access_token_encrypted text,
  refresh_token_encrypted text,
  status text NOT NULL DEFAULT 'unconfigured' CHECK (status IN ('connected', 'pending_approval', 'unconfigured', 'error')),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT social_accounts_ws_plat_ext_uniq UNIQUE (workspace_id, platform, external_account_id)
);

CREATE TABLE IF NOT EXISTS lp_v2.social_queues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  category text NOT NULL DEFAULT 'General',
  days_of_week_json jsonb NOT NULL DEFAULT '[1,3,5]'::jsonb,
  times_of_day_json jsonb NOT NULL DEFAULT '["09:00"]'::jsonb,
  timezone text NOT NULL DEFAULT 'UTC',
  target_platforms_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lp_v2.social_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  queue_id uuid REFERENCES lp_v2.social_queues(id) ON DELETE SET NULL,
  caption text NOT NULL DEFAULT '',
  network_overrides_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  target_platforms_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  target_account_ids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  media_asset_ids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'needs_approval', 'scheduled', 'publishing', 'published', 'failed')),
  scheduled_at timestamptz,
  timezone text NOT NULL DEFAULT 'UTC',
  approval_token_hash text,
  approval_by text,
  approved_at timestamptz,
  approval_notes text NOT NULL DEFAULT '',
  external_post_ids_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_log text NOT NULL DEFAULT '',
  publish_idempotency_key text NOT NULL UNIQUE,
  retry_count integer NOT NULL DEFAULT 0,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS social_posts_ws_sched_idx ON lp_v2.social_posts (workspace_id, status, scheduled_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.social_accounts,
  lp_v2.social_queues,
  lp_v2.social_posts
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.social_accounts, lp_v2.social_queues, lp_v2.social_posts FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.social_accounts, lp_v2.social_queues, lp_v2.social_posts FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  sp_tables text[] := ARRAY[
    'social_accounts',
    'social_queues',
    'social_posts'
  ];
BEGIN
  FOREACH tbl IN ARRAY sp_tables LOOP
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
