-- LeadPulse Step 12 of 14: Outbound Sales Accelerators
-- Adds 5 tenant-isolated tables with strict FORCE RLS:
-- dialer_sessions, dialer_queue_items, sending_mailboxes, enrichment_providers, enrichment_jobs.

CREATE TABLE IF NOT EXISTS lp_v2.dialer_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  owner_user_id uuid NOT NULL,
  name text NOT NULL,
  source_type text NOT NULL DEFAULT 'prospects' CHECK (source_type IN ('segment', 'prospects', 'manual')),
  source_id text,
  script_text text NOT NULL DEFAULT '',
  local_presence_enabled boolean NOT NULL DEFAULT true,
  caller_id_e164 text,
  voicemail_drop_enabled boolean NOT NULL DEFAULT false,
  voicemail_drop_url text NOT NULL DEFAULT '',
  voicemail_drop_compliance_ack boolean NOT NULL DEFAULT false,
  quiet_hours_start text NOT NULL DEFAULT '08:00',
  quiet_hours_end text NOT NULL DEFAULT '21:00',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed')),
  current_index integer NOT NULL DEFAULT 0,
  stats_json jsonb NOT NULL DEFAULT '{"connected":0,"voicemail":0,"no_answer":0,"dnc":0,"booked":0,"skipped":0}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dialer_sessions_ws_idx ON lp_v2.dialer_sessions (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS lp_v2.dialer_queue_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES lp_v2.dialer_sessions(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  prospect_id uuid REFERENCES lp_v2.prospects(id) ON DELETE SET NULL,
  display_name text NOT NULL DEFAULT 'Unknown',
  phone_raw text NOT NULL DEFAULT '',
  phone_e164 text,
  timezone text NOT NULL DEFAULT 'UTC',
  position integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'dialing', 'completed', 'skipped_dnc', 'skipped_quiet_hours')),
  disposition text CHECK (disposition IS NULL OR disposition IN ('connected', 'voicemail', 'no_answer', 'dnc', 'booked')),
  notes text NOT NULL DEFAULT '',
  local_caller_id_used text,
  voicemail_dropped boolean NOT NULL DEFAULT false,
  called_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dialer_queue_items_sess_pos_idx ON lp_v2.dialer_queue_items (session_id, position);

CREATE TABLE IF NOT EXISTS lp_v2.sending_mailboxes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  email_address text NOT NULL,
  display_name text NOT NULL DEFAULT '',
  domain text NOT NULL,
  dkim_selector text NOT NULL DEFAULT 'lp1',
  provider text NOT NULL DEFAULT 'smtp' CHECK (provider IN ('smtp', 'resend', 'postmark', 'api')),
  smtp_host text NOT NULL DEFAULT '',
  smtp_port integer NOT NULL DEFAULT 587,
  imap_host text NOT NULL DEFAULT '',
  imap_port integer NOT NULL DEFAULT 993,
  credentials_encrypted text,
  daily_cap integer NOT NULL DEFAULT 40 CHECK (daily_cap >= 1 AND daily_cap <= 50000),
  sent_today integer NOT NULL DEFAULT 0 CHECK (sent_today >= 0),
  sent_today_date text NOT NULL DEFAULT '',
  sent_total integer NOT NULL DEFAULT 0 CHECK (sent_total >= 0),
  bounces_count integer NOT NULL DEFAULT 0 CHECK (bounces_count >= 0),
  complaints_count integer NOT NULL DEFAULT 0 CHECK (complaints_count >= 0),
  bounce_pause_threshold_pct numeric(5,2) NOT NULL DEFAULT 5.00,
  complaint_pause_threshold_pct numeric(5,2) NOT NULL DEFAULT 0.30,
  status text NOT NULL DEFAULT 'needs_dns' CHECK (status IN ('active', 'paused_circuit_breaker', 'paused_manual', 'needs_dns')),
  pause_reason text NOT NULL DEFAULT '',
  dns_status_json jsonb NOT NULL DEFAULT '{"spf":false,"dkim":false,"dmarc":false,"mx":false}'::jsonb,
  warmup_status text NOT NULL DEFAULT 'not_started' CHECK (warmup_status IN ('not_started', 'in_progress', 'graduated', 'unknown')),
  warmup_started_at timestamptz,
  reply_paused_emails_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sending_mailboxes_ws_email_uniq UNIQUE (workspace_id, email_address)
);
CREATE INDEX IF NOT EXISTS sending_mailboxes_ws_status_idx ON lp_v2.sending_mailboxes (workspace_id, status);

CREATE TABLE IF NOT EXISTS lp_v2.enrichment_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('website_crawler', 'dns_mx', 'apollo', 'hunter', 'clearbit')),
  enabled boolean NOT NULL DEFAULT true,
  priority integer NOT NULL DEFAULT 10,
  api_key_encrypted text,
  daily_limit integer NOT NULL DEFAULT 200 CHECK (daily_limit >= 1),
  used_today integer NOT NULL DEFAULT 0 CHECK (used_today >= 0),
  used_today_date text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT enrichment_providers_ws_provider_uniq UNIQUE (workspace_id, provider)
);

CREATE TABLE IF NOT EXISTS lp_v2.enrichment_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  target_type text NOT NULL CHECK (target_type IN ('prospect', 'contact')),
  target_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed')),
  steps_log_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  result_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  applied_fields_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  skipped_manual_fields_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS enrichment_jobs_ws_target_idx ON lp_v2.enrichment_jobs (workspace_id, target_type, target_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.dialer_sessions,
  lp_v2.dialer_queue_items,
  lp_v2.sending_mailboxes,
  lp_v2.enrichment_providers,
  lp_v2.enrichment_jobs
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.dialer_sessions, lp_v2.dialer_queue_items, lp_v2.sending_mailboxes, lp_v2.enrichment_providers, lp_v2.enrichment_jobs FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.dialer_sessions, lp_v2.dialer_queue_items, lp_v2.sending_mailboxes, lp_v2.enrichment_providers, lp_v2.enrichment_jobs FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  outbound_tables text[] := ARRAY[
    'dialer_sessions',
    'dialer_queue_items',
    'sending_mailboxes',
    'enrichment_providers',
    'enrichment_jobs'
  ];
BEGIN
  FOREACH tbl IN ARRAY outbound_tables LOOP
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
