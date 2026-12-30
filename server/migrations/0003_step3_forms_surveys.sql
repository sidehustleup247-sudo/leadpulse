-- LeadPulse Step 3 of 18 (Phase 2A): Dynamic Forms & Surveys Engine
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'form_mode' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.form_mode AS ENUM ('classic', 'quiz', 'survey');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'form_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.form_status AS ENUM ('draft', 'published');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'webhook_delivery_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.webhook_delivery_status AS ENUM ('none', 'delivered', 'failed');
  END IF;
END
$$;

-- 1. forms
CREATE TABLE IF NOT EXISTS lp_v2.forms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  slug text NOT NULL,
  name text NOT NULL,
  category text NOT NULL DEFAULT 'General',
  brand_name text NOT NULL DEFAULT 'LeadPulse',
  accent_color text NOT NULL DEFAULT '#2563eb',
  headline text NOT NULL,
  subheadline text NOT NULL DEFAULT '',
  offer_badge text NOT NULL DEFAULT '',
  cta_text text NOT NULL DEFAULT 'Submit Request',
  mode lp_v2.form_mode NOT NULL DEFAULT 'quiz',
  status lp_v2.form_status NOT NULL DEFAULT 'draft',
  active_version_id uuid,
  webhook_url text NOT NULL DEFAULT '',
  webhook_secret_encrypted text,
  turnstile_enabled boolean NOT NULL DEFAULT false,
  auto_create_deal boolean NOT NULL DEFAULT false,
  deal_value_cents integer NOT NULL DEFAULT 150000 CHECK (deal_value_cents >= 0),
  pipeline_id uuid REFERENCES lp_v2.pipelines(id) ON DELETE SET NULL,
  stage_id uuid REFERENCES lp_v2.pipeline_stages(id) ON DELETE SET NULL,
  submit_tags_json jsonb NOT NULL DEFAULT '["Inbound"]'::jsonb,
  draft_schema_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  legacy_funnel_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS forms_active_slug_uniq ON lp_v2.forms (lower(slug)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS forms_ws_idx ON lp_v2.forms (workspace_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS forms_ws_legacy_idx ON lp_v2.forms (workspace_id, legacy_funnel_id) WHERE legacy_funnel_id IS NOT NULL;

-- 2. form_versions (immutable snapshots on publish)
CREATE TABLE IF NOT EXISTS lp_v2.form_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  form_id uuid NOT NULL REFERENCES lp_v2.forms(id) ON DELETE CASCADE,
  version_number integer NOT NULL CHECK (version_number >= 1),
  mode lp_v2.form_mode NOT NULL DEFAULT 'quiz',
  schema_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  branding_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  published_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT form_versions_form_num_uniq UNIQUE (form_id, version_number)
);
CREATE INDEX IF NOT EXISTS form_versions_ws_form_idx ON lp_v2.form_versions (workspace_id, form_id, version_number DESC);

-- 3. form_partial_sessions (autosave + drop-off analytics)
CREATE TABLE IF NOT EXISTS lp_v2.form_partial_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  form_id uuid NOT NULL REFERENCES lp_v2.forms(id) ON DELETE CASCADE,
  version_id uuid REFERENCES lp_v2.form_versions(id) ON DELETE SET NULL,
  session_token text NOT NULL,
  current_step_key text NOT NULL DEFAULT '',
  current_step_index integer NOT NULL DEFAULT 0,
  answers_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  hidden_fields_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_completed boolean NOT NULL DEFAULT false,
  started_at timestamptz NOT NULL DEFAULT now(),
  last_saved_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT form_partial_sessions_form_tok_uniq UNIQUE (form_id, session_token)
);
CREATE INDEX IF NOT EXISTS form_partial_ws_form_idx ON lp_v2.form_partial_sessions (workspace_id, form_id, is_completed, current_step_key);

-- 4. form_submissions
CREATE TABLE IF NOT EXISTS lp_v2.form_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  form_id uuid NOT NULL REFERENCES lp_v2.forms(id) ON DELETE CASCADE,
  version_id uuid REFERENCES lp_v2.form_versions(id) ON DELETE SET NULL,
  session_token text,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  opportunity_id uuid REFERENCES lp_v2.opportunities(id) ON DELETE SET NULL,
  answers_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  hidden_fields_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  computed_score integer NOT NULL DEFAULT 50 CHECK (computed_score >= 0 AND computed_score <= 100),
  outcome_key text NOT NULL DEFAULT 'default',
  turnstile_status text NOT NULL DEFAULT 'skipped',
  ip_address text,
  user_agent text,
  webhook_status lp_v2.webhook_delivery_status NOT NULL DEFAULT 'none',
  webhook_attempts integer NOT NULL DEFAULT 0,
  webhook_last_error text,
  webhook_delivery_log_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS form_submissions_ws_form_created_idx ON lp_v2.form_submissions (workspace_id, form_id, created_at DESC);
CREATE INDEX IF NOT EXISTS form_submissions_contact_idx ON lp_v2.form_submissions (contact_id) WHERE contact_id IS NOT NULL;

-- Grants strictly for leadpulse_app in lp_v2 ONLY
GRANT SELECT, INSERT, UPDATE, DELETE ON lp_v2.forms, lp_v2.form_versions, lp_v2.form_partial_sessions, lp_v2.form_submissions TO leadpulse_app;

-- Keep Supabase API roles locked out of lp_v2
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.forms, lp_v2.form_versions, lp_v2.form_partial_sessions, lp_v2.form_submissions FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.forms, lp_v2.form_versions, lp_v2.form_partial_sessions, lp_v2.form_submissions FROM authenticated;
  END IF;
END
$$;

-- Enable & FORCE RLS + strict tenant isolation policies on all 4 Step 3 tables
DO $$
DECLARE
  tbl text;
  step3_tables text[] := ARRAY[
    'forms',
    'form_versions',
    'form_partial_sessions',
    'form_submissions'
  ];
BEGIN
  FOREACH tbl IN ARRAY step3_tables LOOP
    EXECUTE format('ALTER TABLE lp_v2.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE lp_v2.%I FORCE ROW LEVEL SECURITY', tbl);

    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_select ON lp_v2.%I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_insert ON lp_v2.%I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_update ON lp_v2.%I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_delete ON lp_v2.%I', tbl, tbl);

    EXECUTE format(
      'CREATE POLICY %I_tenant_select ON lp_v2.%I FOR SELECT TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))',
      tbl, tbl
    );
    EXECUTE format(
      'CREATE POLICY %I_tenant_insert ON lp_v2.%I FOR INSERT TO leadpulse_app WITH CHECK (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))',
      tbl, tbl
    );
    EXECUTE format(
      'CREATE POLICY %I_tenant_update ON lp_v2.%I FOR UPDATE TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id)) WITH CHECK (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))',
      tbl, tbl
    );
    EXECUTE format(
      'CREATE POLICY %I_tenant_delete ON lp_v2.%I FOR DELETE TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))',
      tbl, tbl
    );
  END LOOP;
END
$$;
