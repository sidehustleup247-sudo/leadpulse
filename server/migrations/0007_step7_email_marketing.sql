-- LeadPulse Step 7 of 18 (Phase 3B): Email Marketing Engine, Domain Verification,
-- Visual Templates (MJML/HTML/Text), Campaigns, Suppressions & RFC 8058 Compliance
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'email_stream' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.email_stream AS ENUM ('transactional', 'marketing');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'email_domain_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.email_domain_status AS ENUM ('pending', 'verified', 'failed');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'email_provider' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.email_provider AS ENUM ('dev_sink', 'resend', 'postmark', 'ses');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'campaign_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.campaign_status AS ENUM ('draft', 'scheduled', 'sending', 'sent', 'paused', 'cancelled');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'recipient_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.recipient_status AS ENUM ('queued', 'sent', 'delivered', 'opened', 'clicked', 'replied', 'bounced', 'complained', 'unsubscribed', 'skipped_suppressed', 'failed');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'suppression_reason' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.suppression_reason AS ENUM ('unsubscribe', 'hard_bounce', 'complaint', 'manual', 'double_opt_in_pending');
  END IF;
END
$$;

-- 1. email_domains
CREATE TABLE IF NOT EXISTS lp_v2.email_domains (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  domain text NOT NULL,
  stream lp_v2.email_stream NOT NULL DEFAULT 'marketing',
  provider lp_v2.email_provider NOT NULL DEFAULT 'dev_sink',
  dkim_selector text NOT NULL DEFAULT 'lp1',
  tracking_subdomain text NOT NULL DEFAULT '',
  dns_records_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  status lp_v2.email_domain_status NOT NULL DEFAULT 'pending',
  verified_at timestamptz,
  warmup_enabled boolean NOT NULL DEFAULT true,
  daily_cap integer NOT NULL DEFAULT 250 CHECK (daily_cap >= 1 AND daily_cap <= 500000),
  sent_today integer NOT NULL DEFAULT 0 CHECK (sent_today >= 0),
  sent_today_date date NOT NULL DEFAULT current_date,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS email_domains_ws_dom_stream_uniq ON lp_v2.email_domains (workspace_id, lower(domain), stream) WHERE deleted_at IS NULL;

-- 2. email_templates
CREATE TABLE IF NOT EXISTS lp_v2.email_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  subject text NOT NULL,
  preheader text NOT NULL DEFAULT '',
  ast_json jsonb NOT NULL DEFAULT '{"version":1,"blocks":[]}'::jsonb,
  mjml_source text NOT NULL DEFAULT '',
  compiled_html text NOT NULL DEFAULT '',
  compiled_text text NOT NULL DEFAULT '',
  physical_address text NOT NULL DEFAULT '',
  created_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS email_templates_ws_idx ON lp_v2.email_templates (workspace_id, updated_at DESC) WHERE deleted_at IS NULL;

-- 3. campaigns
CREATE TABLE IF NOT EXISTS lp_v2.campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  stream lp_v2.email_stream NOT NULL DEFAULT 'marketing',
  email_domain_id uuid REFERENCES lp_v2.email_domains(id) ON DELETE SET NULL,
  template_id uuid REFERENCES lp_v2.email_templates(id) ON DELETE SET NULL,
  segment_id uuid REFERENCES lp_v2.saved_segments(id) ON DELETE SET NULL,
  from_name text NOT NULL DEFAULT '',
  from_email text NOT NULL DEFAULT '',
  reply_to text NOT NULL DEFAULT '',
  subject text NOT NULL,
  preheader text NOT NULL DEFAULT '',
  physical_address text NOT NULL DEFAULT '',
  status lp_v2.campaign_status NOT NULL DEFAULT 'draft',
  send_in_recipient_tz boolean NOT NULL DEFAULT false,
  throttle_per_minute integer NOT NULL DEFAULT 60 CHECK (throttle_per_minute >= 1 AND throttle_per_minute <= 10000),
  double_opt_in boolean NOT NULL DEFAULT false,
  scheduled_for timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  stats_json jsonb NOT NULL DEFAULT '{"queued":0,"sent":0,"delivered":0,"opened":0,"clicked":0,"replied":0,"bounced":0,"complained":0,"unsubscribed":0,"skipped":0,"failed":0}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS campaigns_ws_idx ON lp_v2.campaigns (workspace_id, created_at DESC) WHERE deleted_at IS NULL;

-- 4. campaign_recipients
CREATE TABLE IF NOT EXISTS lp_v2.campaign_recipients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  campaign_id uuid NOT NULL REFERENCES lp_v2.campaigns(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  email text NOT NULL,
  status lp_v2.recipient_status NOT NULL DEFAULT 'queued',
  provider_msg_id text,
  unsubscribe_token_hash text,
  double_opt_in_token_hash text,
  confirmed_at timestamptz,
  scheduled_for timestamptz,
  sent_at timestamptz,
  delivered_at timestamptz,
  opened_at timestamptz,
  clicked_at timestamptz,
  bounced_at timestamptz,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS campaign_recipients_camp_email_uniq ON lp_v2.campaign_recipients (campaign_id, lower(email));
CREATE INDEX IF NOT EXISTS campaign_recipients_ws_status_idx ON lp_v2.campaign_recipients (workspace_id, status);
CREATE INDEX IF NOT EXISTS campaign_recipients_msg_id_idx ON lp_v2.campaign_recipients (provider_msg_id) WHERE provider_msg_id IS NOT NULL;

-- 5. suppressions
CREATE TABLE IF NOT EXISTS lp_v2.suppressions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  email text NOT NULL,
  reason lp_v2.suppression_reason NOT NULL DEFAULT 'unsubscribe',
  source text NOT NULL DEFAULT 'manual',
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS suppressions_ws_email_uniq ON lp_v2.suppressions (workspace_id, lower(email));

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.email_domains,
  lp_v2.email_templates,
  lp_v2.campaigns,
  lp_v2.campaign_recipients,
  lp_v2.suppressions
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.email_domains, lp_v2.email_templates, lp_v2.campaigns, lp_v2.campaign_recipients, lp_v2.suppressions FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.email_domains, lp_v2.email_templates, lp_v2.campaigns, lp_v2.campaign_recipients, lp_v2.suppressions FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  step7_tables text[] := ARRAY[
    'email_domains',
    'email_templates',
    'campaigns',
    'campaign_recipients',
    'suppressions'
  ];
BEGIN
  FOREACH tbl IN ARRAY step7_tables LOOP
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
