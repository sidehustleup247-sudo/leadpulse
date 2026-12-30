-- LeadPulse Step 2 of 18: Full CRM, Multi-Pipeline Kanban, Lead Scoring & Server-Side Lead Finder
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'custom_field_entity' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.custom_field_entity AS ENUM ('contact', 'company', 'opportunity');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'custom_field_type' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.custom_field_type AS ENUM ('text', 'number', 'date', 'select', 'multiselect', 'bool', 'file');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'opportunity_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.opportunity_status AS ENUM ('open', 'won', 'lost', 'abandoned');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'task_priority' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.task_priority AS ENUM ('low', 'medium', 'high');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'scoring_rule_kind' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.scoring_rule_kind AS ENUM ('attribute', 'event', 'decay');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'prospecting_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.prospecting_status AS ENUM ('queued', 'running', 'completed', 'failed');
  END IF;
END
$$;

-- 1. companies
CREATE TABLE IF NOT EXISTS lp_v2.companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  domain text NOT NULL DEFAULT '',
  website text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  industry text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  size text NOT NULL DEFAULT '',
  enrichment_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS companies_ws_idx ON lp_v2.companies (workspace_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS companies_ws_domain_idx ON lp_v2.companies (workspace_id, lower(domain)) WHERE domain <> '' AND deleted_at IS NULL;

-- 2. contacts
CREATE TABLE IF NOT EXISTS lp_v2.contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  company_id uuid REFERENCES lp_v2.companies(id) ON DELETE SET NULL,
  first_name text NOT NULL DEFAULT '',
  last_name text NOT NULL DEFAULT '',
  full_name text NOT NULL DEFAULT 'Unknown',
  email text NOT NULL DEFAULT '',
  phone_raw text NOT NULL DEFAULT '',
  phone_e164 text,
  timezone text NOT NULL DEFAULT 'UTC',
  source text NOT NULL DEFAULT 'Inbound Funnel',
  category text NOT NULL DEFAULT 'General',
  status text NOT NULL DEFAULT 'New',
  owner_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  lead_score integer NOT NULL DEFAULT 50 CHECK (lead_score >= 0 AND lead_score <= 100),
  dnd_email boolean NOT NULL DEFAULT false,
  dnd_sms boolean NOT NULL DEFAULT false,
  notes text NOT NULL DEFAULT '',
  custom_fields_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  merged_into_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS contacts_ws_created_idx ON lp_v2.contacts (workspace_id, created_at DESC) WHERE deleted_at IS NULL AND merged_into_id IS NULL;
CREATE INDEX IF NOT EXISTS contacts_ws_email_idx ON lp_v2.contacts (workspace_id, email) WHERE email <> '' AND deleted_at IS NULL AND merged_into_id IS NULL;
CREATE INDEX IF NOT EXISTS contacts_ws_phone_idx ON lp_v2.contacts (workspace_id, phone_e164) WHERE phone_e164 IS NOT NULL AND deleted_at IS NULL AND merged_into_id IS NULL;
CREATE INDEX IF NOT EXISTS contacts_ws_score_idx ON lp_v2.contacts (workspace_id, lead_score DESC) WHERE deleted_at IS NULL AND merged_into_id IS NULL;
CREATE INDEX IF NOT EXISTS contacts_company_idx ON lp_v2.contacts (company_id) WHERE company_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS contacts_owner_idx ON lp_v2.contacts (owner_id) WHERE owner_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS contacts_merged_into_idx ON lp_v2.contacts (merged_into_id) WHERE merged_into_id IS NOT NULL;

-- 3. tags
CREATE TABLE IF NOT EXISTS lp_v2.tags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  color text NOT NULL DEFAULT '#2563eb',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS tags_ws_lower_name_uniq ON lp_v2.tags (workspace_id, lower(name));

-- 4. contact_tags
CREATE TABLE IF NOT EXISTS lp_v2.contact_tags (
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES lp_v2.contacts(id) ON DELETE CASCADE,
  tag_id uuid NOT NULL REFERENCES lp_v2.tags(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (contact_id, tag_id)
);
CREATE INDEX IF NOT EXISTS contact_tags_ws_tag_idx ON lp_v2.contact_tags (workspace_id, tag_id);

-- 5. custom_field_defs
CREATE TABLE IF NOT EXISTS lp_v2.custom_field_defs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  entity_type lp_v2.custom_field_entity NOT NULL DEFAULT 'contact',
  field_key text NOT NULL,
  label text NOT NULL,
  field_type lp_v2.custom_field_type NOT NULL DEFAULT 'text',
  options_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT custom_field_defs_ws_entity_key_uniq UNIQUE (workspace_id, entity_type, field_key)
);
CREATE INDEX IF NOT EXISTS custom_field_defs_ws_idx ON lp_v2.custom_field_defs (workspace_id);

-- 6. pipelines
CREATE TABLE IF NOT EXISTS lp_v2.pipelines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS pipelines_ws_idx ON lp_v2.pipelines (workspace_id) WHERE deleted_at IS NULL;

-- 7. pipeline_stages
CREATE TABLE IF NOT EXISTS lp_v2.pipeline_stages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  pipeline_id uuid NOT NULL REFERENCES lp_v2.pipelines(id) ON DELETE CASCADE,
  name text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  win_probability integer NOT NULL DEFAULT 10 CHECK (win_probability >= 0 AND win_probability <= 100),
  rotten_after_days integer NOT NULL DEFAULT 14 CHECK (rotten_after_days >= 1),
  color text NOT NULL DEFAULT '#2563eb',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pipeline_stages_pipeline_pos_idx ON lp_v2.pipeline_stages (pipeline_id, position);
CREATE INDEX IF NOT EXISTS pipeline_stages_ws_idx ON lp_v2.pipeline_stages (workspace_id);

-- 8. opportunities
CREATE TABLE IF NOT EXISTS lp_v2.opportunities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  company_id uuid REFERENCES lp_v2.companies(id) ON DELETE SET NULL,
  pipeline_id uuid NOT NULL REFERENCES lp_v2.pipelines(id) ON DELETE CASCADE,
  stage_id uuid NOT NULL REFERENCES lp_v2.pipeline_stages(id) ON DELETE RESTRICT,
  title text NOT NULL,
  value_cents integer NOT NULL DEFAULT 0 CHECK (value_cents >= 0),
  currency text NOT NULL DEFAULT 'USD',
  status lp_v2.opportunity_status NOT NULL DEFAULT 'open',
  loss_reason text NOT NULL DEFAULT '',
  expected_close_date date,
  owner_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  stage_entered_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS opportunities_ws_pipeline_stage_idx ON lp_v2.opportunities (workspace_id, pipeline_id, stage_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS opportunities_contact_idx ON lp_v2.opportunities (contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS opportunities_company_idx ON lp_v2.opportunities (company_id) WHERE company_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS opportunities_owner_idx ON lp_v2.opportunities (owner_id) WHERE owner_id IS NOT NULL;

-- 9. activities (immutable timeline — content cannot be edited or deleted)
CREATE TABLE IF NOT EXISTS lp_v2.activities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  company_id uuid REFERENCES lp_v2.companies(id) ON DELETE SET NULL,
  opportunity_id uuid REFERENCES lp_v2.opportunities(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  activity_type text NOT NULL,
  summary text NOT NULL,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS activities_ws_contact_created_idx ON lp_v2.activities (workspace_id, contact_id, created_at DESC);
CREATE INDEX IF NOT EXISTS activities_ws_opp_created_idx ON lp_v2.activities (workspace_id, opportunity_id, created_at DESC) WHERE opportunity_id IS NOT NULL;

CREATE OR REPLACE FUNCTION lp_v2.enforce_activity_immutability()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = lp_v2, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'lp_v2.activities rows are immutable and cannot be deleted';
  END IF;
  -- Allow ONLY reparenting FK links during contact/company merge while locking all historical content
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.actor_user_id IS DISTINCT FROM OLD.actor_user_id
     OR NEW.activity_type IS DISTINCT FROM OLD.activity_type
     OR NEW.summary IS DISTINCT FROM OLD.summary
     OR NEW.payload_json IS DISTINCT FROM OLD.payload_json
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'lp_v2.activities content fields are immutable and cannot be modified';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION lp_v2.enforce_activity_immutability() FROM PUBLIC;

DROP TRIGGER IF EXISTS activities_immutable_trg ON lp_v2.activities;
CREATE TRIGGER activities_immutable_trg
  BEFORE UPDATE OR DELETE ON lp_v2.activities
  FOR EACH ROW EXECUTE FUNCTION lp_v2.enforce_activity_immutability();

-- 10. tasks
CREATE TABLE IF NOT EXISTS lp_v2.tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE CASCADE,
  opportunity_id uuid REFERENCES lp_v2.opportunities(id) ON DELETE SET NULL,
  assignee_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  title text NOT NULL,
  due_at timestamptz,
  priority lp_v2.task_priority NOT NULL DEFAULT 'medium',
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS tasks_ws_contact_idx ON lp_v2.tasks (workspace_id, contact_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS tasks_ws_due_open_idx ON lp_v2.tasks (workspace_id, due_at) WHERE completed_at IS NULL AND deleted_at IS NULL;

-- 11. saved_segments (Smart Lists with Filter AST JSON)
CREATE TABLE IF NOT EXISTS lp_v2.saved_segments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  created_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  name text NOT NULL,
  filter_ast_json jsonb NOT NULL DEFAULT '{"logic":"AND","rules":[]}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS saved_segments_ws_idx ON lp_v2.saved_segments (workspace_id) WHERE deleted_at IS NULL;

-- 12. scoring_rules
CREATE TABLE IF NOT EXISTS lp_v2.scoring_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  rule_kind lp_v2.scoring_rule_kind NOT NULL DEFAULT 'attribute',
  condition_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  points integer NOT NULL DEFAULT 10,
  is_active boolean NOT NULL DEFAULT true,
  priority integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS scoring_rules_ws_active_idx ON lp_v2.scoring_rules (workspace_id, priority) WHERE is_active = true;

-- 13. prospecting_jobs (server-side cached OSM Lead Finder runs)
CREATE TABLE IF NOT EXISTS lp_v2.prospecting_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  created_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  category text NOT NULL,
  location text NOT NULL,
  resolved_location text NOT NULL DEFAULT '',
  mode text NOT NULL DEFAULT 'pending',
  cache_key text NOT NULL,
  from_cache boolean NOT NULL DEFAULT false,
  status lp_v2.prospecting_status NOT NULL DEFAULT 'queued',
  result_count integer NOT NULL DEFAULT 0,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS prospecting_jobs_ws_created_idx ON lp_v2.prospecting_jobs (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS prospecting_jobs_ws_cache_idx ON lp_v2.prospecting_jobs (workspace_id, cache_key);

-- 14. prospects (deduplicated Lead Finder records linked to prospecting_jobs)
CREATE TABLE IF NOT EXISTS lp_v2.prospects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES lp_v2.prospecting_jobs(id) ON DELETE CASCADE,
  source_key text NOT NULL,
  name text NOT NULL,
  category text NOT NULL DEFAULT '',
  tag text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  phone_e164 text,
  website text NOT NULL DEFAULT '',
  domain text NOT NULL DEFAULT '',
  email text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  score integer NOT NULL DEFAULT 55 CHECK (score >= 0 AND score <= 100),
  is_live boolean NOT NULL DEFAULT false,
  promoted_contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  promoted_opportunity_id uuid REFERENCES lp_v2.opportunities(id) ON DELETE SET NULL,
  raw_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT prospects_ws_source_key_uniq UNIQUE (workspace_id, source_key)
);
CREATE INDEX IF NOT EXISTS prospects_ws_job_score_idx ON lp_v2.prospects (workspace_id, job_id, score DESC);
CREATE INDEX IF NOT EXISTS prospects_promoted_contact_idx ON lp_v2.prospects (promoted_contact_id) WHERE promoted_contact_id IS NOT NULL;

-- Grants strictly for leadpulse_app in lp_v2 ONLY
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA lp_v2 TO leadpulse_app;
GRANT SELECT, INSERT, UPDATE ON lp_v2.activities TO leadpulse_app;
REVOKE DELETE ON lp_v2.activities FROM leadpulse_app;
REVOKE ALL ON TABLE lp_v2.users, lp_v2.sessions FROM leadpulse_app;

-- Ensure Supabase API roles remain locked out of lp_v2
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA lp_v2 FROM anon;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA lp_v2 FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA lp_v2 FROM authenticated;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA lp_v2 FROM authenticated;
  END IF;
END
$$;

-- Enable & FORCE RLS + tenant isolation policies on ALL 14 Step 2 tables
DO $$
DECLARE
  tbl text;
  step2_tables text[] := ARRAY[
    'companies',
    'contacts',
    'tags',
    'contact_tags',
    'custom_field_defs',
    'pipelines',
    'pipeline_stages',
    'opportunities',
    'activities',
    'tasks',
    'saved_segments',
    'scoring_rules',
    'prospecting_jobs',
    'prospects'
  ];
BEGIN
  FOREACH tbl IN ARRAY step2_tables LOOP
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
    IF tbl <> 'activities' THEN
      EXECUTE format(
        'CREATE POLICY %I_tenant_delete ON lp_v2.%I FOR DELETE TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))',
        tbl, tbl
      );
    END IF;
  END LOOP;
END
$$;
