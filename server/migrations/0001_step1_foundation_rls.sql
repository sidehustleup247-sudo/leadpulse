-- LeadPulse Step 1 of 18: Multi-Tenant Core Schema + Strict Row-Level Security (RLS)
-- Isolated inside dedicated schema `lp_v2` so existing Supabase `public` tables (leadpulse-app) are NEVER modified.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA IF NOT EXISTS lp_v2;

-- Non-superuser runtime role used inside withTenantDb() so RLS is ALWAYS enforced
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'leadpulse_app') THEN
    CREATE ROLE leadpulse_app NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

-- Allow the connected owner role (e.g. Supabase `postgres`) to SET LOCAL ROLE leadpulse_app
DO $$
BEGIN
  EXECUTE format('GRANT leadpulse_app TO %I', current_user);
EXCEPTION WHEN OTHERS THEN
  NULL;
END
$$;

-- Ensure private Supabase Storage bucket exists for Step 1 uploads (never public)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'storage' AND table_name = 'buckets'
  ) THEN
    INSERT INTO storage.buckets (id, name, public)
    VALUES ('leadpulse-v2-private', 'leadpulse-v2-private', false)
    ON CONFLICT (id) DO NOTHING;
  END IF;
END
$$;

-- Helper functions reading per-transaction session settings set by withTenantDb()
CREATE OR REPLACE FUNCTION lp_v2.lp_current_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = lp_v2, pg_temp
AS $$
  SELECT NULLIF(current_setting('app.current_user_id', true), '')::uuid;
$$;

CREATE OR REPLACE FUNCTION lp_v2.lp_current_workspace_id()
RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = lp_v2, pg_temp
AS $$
  SELECT NULLIF(current_setting('app.current_workspace_id', true), '')::uuid;
$$;

-- Enum types scoped to lp_v2
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'workspace_role' AND n.nspname = 'lp_v2'
  ) THEN
    CREATE TYPE lp_v2.workspace_role AS ENUM (
      'owner',
      'admin',
      'manager',
      'agent',
      'read_only',
      'portal_member'
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'job_status' AND n.nspname = 'lp_v2'
  ) THEN
    CREATE TYPE lp_v2.job_status AS ENUM (
      'queued',
      'running',
      'completed',
      'failed',
      'dead_letter'
    );
  END IF;
END
$$;

-- 1. agencies
CREATE TABLE IF NOT EXISTS lp_v2.agencies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  brand_name text,
  brand_logo_url text,
  brand_accent_color text DEFAULT '#2563eb',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

-- 2. workspaces (sub-accounts)
CREATE TABLE IF NOT EXISTS lp_v2.workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agency_id uuid NOT NULL REFERENCES lp_v2.agencies(id) ON DELETE CASCADE,
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  timezone text NOT NULL DEFAULT 'UTC',
  active_legacy_funnel_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS workspaces_agency_id_idx ON lp_v2.workspaces (agency_id);

-- 3. users
CREATE TABLE IF NOT EXISTS lp_v2.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  full_name text NOT NULL DEFAULT '',
  is_active boolean NOT NULL DEFAULT true,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

-- 4. workspace_memberships
CREATE TABLE IF NOT EXISTS lp_v2.workspace_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  role lp_v2.workspace_role NOT NULL DEFAULT 'agent',
  invited_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workspace_memberships_ws_user_uniq UNIQUE (workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS wm_user_id_idx ON lp_v2.workspace_memberships (user_id);
CREATE INDEX IF NOT EXISTS wm_workspace_id_idx ON lp_v2.workspace_memberships (workspace_id);

-- Server-side revocable sessions (token stored as SHA-256 hex digest only)
CREATE TABLE IF NOT EXISTS lp_v2.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  active_workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  ip_address text,
  user_agent text,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON lp_v2.sessions (user_id);
CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON lp_v2.sessions (expires_at);

-- 5. custom_domains
CREATE TABLE IF NOT EXISTS lp_v2.custom_domains (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  hostname text NOT NULL UNIQUE,
  verification_token text NOT NULL,
  verified_at timestamptz,
  ssl_status text NOT NULL DEFAULT 'pending',
  is_primary boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS custom_domains_ws_idx ON lp_v2.custom_domains (workspace_id);

-- 6. api_keys (hashed only — raw key never stored)
CREATE TABLE IF NOT EXISTS lp_v2.api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  created_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  name text NOT NULL,
  key_prefix text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  scopes jsonb NOT NULL DEFAULT '["read","write"]'::jsonb,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS api_keys_ws_idx ON lp_v2.api_keys (workspace_id);

-- 7. media_assets (private object storage metadata)
CREATE TABLE IF NOT EXISTS lp_v2.media_assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  uploaded_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  storage_provider text NOT NULL,
  bucket text NOT NULL,
  object_key text NOT NULL UNIQUE,
  original_filename text NOT NULL,
  mime_type text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  sha256 text,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS media_assets_ws_idx ON lp_v2.media_assets (workspace_id);

-- 8. webhook_endpoints (signing secret encrypted via AES-256-GCM)
CREATE TABLE IF NOT EXISTS lp_v2.webhook_endpoints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  url text NOT NULL,
  signing_secret_encrypted text NOT NULL,
  events jsonb NOT NULL DEFAULT '["lead.created"]'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS webhook_endpoints_ws_idx ON lp_v2.webhook_endpoints (workspace_id);

-- 9. audit_logs
CREATE TABLE IF NOT EXISTS lp_v2.audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  actor_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip_address text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_logs_ws_created_idx ON lp_v2.audit_logs (workspace_id, created_at DESC);

-- 10. jobs (BullMQ / durable job ledger)
CREATE TABLE IF NOT EXISTS lp_v2.jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  queue_name text NOT NULL DEFAULT 'leadpulse-jobs',
  job_type text NOT NULL,
  idempotency_key text,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status lp_v2.job_status NOT NULL DEFAULT 'queued',
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  last_error text,
  scheduled_for timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT jobs_ws_idempotency_uniq UNIQUE (workspace_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS jobs_ws_status_idx ON lp_v2.jobs (workspace_id, status);

-- Legacy compatibility tables backing /api/state for the existing 4 LeadPulse tabs (Step 1)
CREATE TABLE IF NOT EXISTS lp_v2.legacy_funnels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  legacy_id text NOT NULL,
  slug text NOT NULL,
  category text NOT NULL,
  brand_name text NOT NULL,
  accent_color text NOT NULL DEFAULT '#2563eb',
  headline text NOT NULL,
  subheadline text NOT NULL DEFAULT '',
  offer_badge text NOT NULL DEFAULT '',
  cta_text text NOT NULL DEFAULT 'Submit Request',
  webhook_url text NOT NULL DEFAULT '',
  questions_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT legacy_funnels_ws_legacy_uniq UNIQUE (workspace_id, legacy_id)
);
CREATE INDEX IF NOT EXISTS legacy_funnels_ws_idx ON lp_v2.legacy_funnels (workspace_id);

CREATE TABLE IF NOT EXISTS lp_v2.legacy_leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  legacy_id text NOT NULL,
  source text NOT NULL DEFAULT 'Inbound Funnel',
  category text NOT NULL DEFAULT 'General',
  name text NOT NULL DEFAULT 'Unknown',
  email text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  company text NOT NULL DEFAULT '',
  website text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'New',
  score integer NOT NULL DEFAULT 75,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT legacy_leads_ws_legacy_uniq UNIQUE (workspace_id, legacy_id)
);
CREATE INDEX IF NOT EXISTS legacy_leads_ws_created_idx ON lp_v2.legacy_leads (workspace_id, created_at DESC);

-- Helper: checks whether the current session user is an active member of the target workspace
CREATE OR REPLACE FUNCTION lp_v2.lp_is_workspace_member(target_ws uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = lp_v2, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM lp_v2.workspace_memberships wm
    WHERE wm.workspace_id = target_ws
      AND wm.user_id = lp_v2.lp_current_user_id()
  );
$$;

REVOKE ALL ON SCHEMA lp_v2 FROM PUBLIC;
REVOKE ALL ON FUNCTION lp_v2.lp_is_workspace_member(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION lp_v2.lp_current_user_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION lp_v2.lp_current_workspace_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lp_v2.lp_is_workspace_member(uuid) TO leadpulse_app;
GRANT EXECUTE ON FUNCTION lp_v2.lp_current_user_id() TO leadpulse_app;
GRANT EXECUTE ON FUNCTION lp_v2.lp_current_workspace_id() TO leadpulse_app;

-- Strictly scope privileges to schema lp_v2 ONLY (never grants access to public!)
GRANT USAGE ON SCHEMA lp_v2 TO leadpulse_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA lp_v2 TO leadpulse_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA lp_v2 TO leadpulse_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA lp_v2 GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO leadpulse_app;

-- Keep credential/session tables strictly inaccessible to tenant-scoped role `leadpulse_app`
REVOKE ALL ON TABLE lp_v2.users, lp_v2.sessions FROM leadpulse_app;

-- Extra defense-in-depth: ensure Supabase API roles cannot access lp_v2
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON SCHEMA lp_v2 FROM anon;
    REVOKE ALL ON ALL TABLES IN SCHEMA lp_v2 FROM anon;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA lp_v2 FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON SCHEMA lp_v2 FROM authenticated;
    REVOKE ALL ON ALL TABLES IN SCHEMA lp_v2 FROM authenticated;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA lp_v2 FROM authenticated;
  END IF;
END
$$;

-- Enable & FORCE Row-Level Security on EVERY table in lp_v2 (users & sessions default-deny)
ALTER TABLE lp_v2.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE lp_v2.users FORCE ROW LEVEL SECURITY;

ALTER TABLE lp_v2.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE lp_v2.sessions FORCE ROW LEVEL SECURITY;

ALTER TABLE lp_v2.agencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE lp_v2.agencies FORCE ROW LEVEL SECURITY;

ALTER TABLE lp_v2.workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE lp_v2.workspaces FORCE ROW LEVEL SECURITY;

ALTER TABLE lp_v2.workspace_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE lp_v2.workspace_memberships FORCE ROW LEVEL SECURITY;

ALTER TABLE lp_v2.custom_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE lp_v2.custom_domains FORCE ROW LEVEL SECURITY;

ALTER TABLE lp_v2.api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE lp_v2.api_keys FORCE ROW LEVEL SECURITY;

ALTER TABLE lp_v2.media_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE lp_v2.media_assets FORCE ROW LEVEL SECURITY;

ALTER TABLE lp_v2.webhook_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE lp_v2.webhook_endpoints FORCE ROW LEVEL SECURITY;

ALTER TABLE lp_v2.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE lp_v2.audit_logs FORCE ROW LEVEL SECURITY;

ALTER TABLE lp_v2.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE lp_v2.jobs FORCE ROW LEVEL SECURITY;

ALTER TABLE lp_v2.legacy_funnels ENABLE ROW LEVEL SECURITY;
ALTER TABLE lp_v2.legacy_funnels FORCE ROW LEVEL SECURITY;

ALTER TABLE lp_v2.legacy_leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE lp_v2.legacy_leads FORCE ROW LEVEL SECURITY;

-- Policies: agencies & workspaces visible only if current user is a member of a workspace in them
DROP POLICY IF EXISTS agencies_member_select ON lp_v2.agencies;
CREATE POLICY agencies_member_select ON lp_v2.agencies
  FOR SELECT TO leadpulse_app
  USING (
    EXISTS (
      SELECT 1 FROM lp_v2.workspaces w
      WHERE w.agency_id = agencies.id
        AND lp_v2.lp_is_workspace_member(w.id)
    )
  );

DROP POLICY IF EXISTS workspaces_member_select ON lp_v2.workspaces;
CREATE POLICY workspaces_member_select ON lp_v2.workspaces
  FOR SELECT TO leadpulse_app
  USING (lp_v2.lp_is_workspace_member(id));

DROP POLICY IF EXISTS workspaces_member_update ON lp_v2.workspaces;
CREATE POLICY workspaces_member_update ON lp_v2.workspaces
  FOR UPDATE TO leadpulse_app
  USING (id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(id))
  WITH CHECK (id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(id));

DROP POLICY IF EXISTS wm_member_select ON lp_v2.workspace_memberships;
CREATE POLICY wm_member_select ON lp_v2.workspace_memberships
  FOR SELECT TO leadpulse_app
  USING (
    user_id = lp_v2.lp_current_user_id()
    OR (
      workspace_id = lp_v2.lp_current_workspace_id()
      AND lp_v2.lp_is_workspace_member(workspace_id)
    )
  );

-- Strict active-workspace isolation policies across all tenant-scoped tables in lp_v2
DO $$
DECLARE
  tbl text;
  tenant_tables text[] := ARRAY[
    'custom_domains',
    'api_keys',
    'media_assets',
    'webhook_endpoints',
    'audit_logs',
    'jobs',
    'legacy_funnels',
    'legacy_leads'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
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
