-- LeadPulse Step 10 of 18 (Phase 4B): Visual Workflow Automation Engine
-- Immutable workflow_versions, idempotent workflow_step_logs, durable wait/goal enrollments & workspace kill switch
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

ALTER TABLE lp_v2.workspaces
  ADD COLUMN IF NOT EXISTS workflows_paused boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'workflow_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.workflow_status AS ENUM ('draft', 'published', 'paused');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'enrollment_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.enrollment_status AS ENUM ('active', 'waiting', 'completed', 'goal_exited', 'paused', 'failed', 'cancelled');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'step_log_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.step_log_status AS ENUM ('succeeded', 'waiting', 'skipped', 'failed', 'dead_letter');
  END IF;
END
$$;

-- 1. workflows
CREATE TABLE IF NOT EXISTS lp_v2.workflows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  status lp_v2.workflow_status NOT NULL DEFAULT 'draft',
  active_version_id uuid,
  draft_graph_json jsonb NOT NULL DEFAULT '{"nodes":[],"edges":[]}'::jsonb,
  trigger_types_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  webhook_secret_hash text,
  allow_re_enrollment boolean NOT NULL DEFAULT true,
  re_enroll_cooldown_seconds integer NOT NULL DEFAULT 0 CHECK (re_enroll_cooldown_seconds >= 0),
  max_steps_per_run integer NOT NULL DEFAULT 50 CHECK (max_steps_per_run >= 1 AND max_steps_per_run <= 200),
  created_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS workflows_ws_status_idx ON lp_v2.workflows (workspace_id, status) WHERE deleted_at IS NULL;

-- 2. workflow_versions (IMMUTABLE published snapshots — mid-flight contacts stay pinned!)
CREATE TABLE IF NOT EXISTS lp_v2.workflow_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  workflow_id uuid NOT NULL REFERENCES lp_v2.workflows(id) ON DELETE CASCADE,
  version_number integer NOT NULL CHECK (version_number >= 1),
  graph_json jsonb NOT NULL DEFAULT '{"nodes":[],"edges":[]}'::jsonb,
  trigger_types_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  change_note text NOT NULL DEFAULT '',
  published_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workflow_versions_wf_num_uniq UNIQUE (workflow_id, version_number)
);
CREATE INDEX IF NOT EXISTS workflow_versions_ws_wf_idx ON lp_v2.workflow_versions (workspace_id, workflow_id);

CREATE OR REPLACE FUNCTION lp_v2.prevent_workflow_version_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'lp_v2.workflow_versions rows are immutable snapshots';
END;
$$;

DROP TRIGGER IF EXISTS workflow_versions_immutable_trg ON lp_v2.workflow_versions;
CREATE TRIGGER workflow_versions_immutable_trg
  BEFORE UPDATE OR DELETE ON lp_v2.workflow_versions
  FOR EACH ROW
  EXECUTE FUNCTION lp_v2.prevent_workflow_version_mutation();

-- 3. workflow_enrollments (pinned to version_id for safe live editing!)
CREATE TABLE IF NOT EXISTS lp_v2.workflow_enrollments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  workflow_id uuid NOT NULL REFERENCES lp_v2.workflows(id) ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES lp_v2.workflow_versions(id) ON DELETE RESTRICT,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  trigger_event_type text NOT NULL DEFAULT 'manual',
  status lp_v2.enrollment_status NOT NULL DEFAULT 'active',
  current_node_id text,
  steps_executed integer NOT NULL DEFAULT 0,
  context_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  wait_until timestamptz,
  wait_event_type text,
  last_error text,
  idempotency_key text,
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workflow_enrollments_ws_wf_idx ON lp_v2.workflow_enrollments (workspace_id, workflow_id, started_at DESC);
CREATE INDEX IF NOT EXISTS workflow_enrollments_contact_status_idx ON lp_v2.workflow_enrollments (workspace_id, contact_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS workflow_enrollments_ws_idem_uniq ON lp_v2.workflow_enrollments (workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- 4. workflow_step_logs (per-node observability, idempotency ledger & DLQ)
CREATE TABLE IF NOT EXISTS lp_v2.workflow_step_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  enrollment_id uuid NOT NULL REFERENCES lp_v2.workflow_enrollments(id) ON DELETE CASCADE,
  node_id text NOT NULL,
  node_type text NOT NULL,
  node_label text NOT NULL DEFAULT '',
  idempotency_key text NOT NULL,
  status lp_v2.step_log_status NOT NULL,
  input_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message text,
  attempt integer NOT NULL DEFAULT 1,
  duration_ms integer NOT NULL DEFAULT 0,
  executed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workflow_step_logs_idem_uniq UNIQUE (enrollment_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS workflow_step_logs_ws_enroll_idx ON lp_v2.workflow_step_logs (workspace_id, enrollment_id, executed_at ASC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.workflows,
  lp_v2.workflow_versions,
  lp_v2.workflow_enrollments,
  lp_v2.workflow_step_logs
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.workflows, lp_v2.workflow_versions, lp_v2.workflow_enrollments, lp_v2.workflow_step_logs FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.workflows, lp_v2.workflow_versions, lp_v2.workflow_enrollments, lp_v2.workflow_step_logs FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  step10_tables text[] := ARRAY['workflows', 'workflow_versions', 'workflow_enrollments', 'workflow_step_logs'];
BEGIN
  FOREACH tbl IN ARRAY step10_tables LOOP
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
