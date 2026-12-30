-- LeadPulse Step 11 of 18 (Phase 5A): Call Tracking, Dynamic Number Insertion (DNI), IVR,
-- Dual-Channel Private Recordings, Async Transcription/Sentiment & Missed-Call Text-Back
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'pool_type' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.pool_type AS ENUM ('static', 'dynamic');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'call_direction' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.call_direction AS ENUM ('inbound', 'outbound');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'call_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.call_status AS ENUM ('ringing', 'in_progress', 'completed', 'no_answer', 'busy', 'voicemail', 'failed', 'cancelled');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'disclosure_jurisdiction' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.disclosure_jurisdiction AS ENUM ('one_party', 'two_party', 'all_party');
  END IF;
END
$$;

-- 1. ivr_flows
CREATE TABLE IF NOT EXISTS lp_v2.ivr_flows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  greeting_text text NOT NULL DEFAULT 'Thank you for calling. Press 1 for Sales, or 2 to leave a message.',
  menu_options_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  timeout_seconds integer NOT NULL DEFAULT 8 CHECK (timeout_seconds >= 3 AND timeout_seconds <= 30),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS ivr_flows_ws_idx ON lp_v2.ivr_flows (workspace_id) WHERE deleted_at IS NULL;

-- 2. number_pools
CREATE TABLE IF NOT EXISTS lp_v2.number_pools (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  pool_key text NOT NULL UNIQUE,
  pool_type lp_v2.pool_type NOT NULL DEFAULT 'dynamic',
  source_label text NOT NULL DEFAULT '',
  swap_target_number text NOT NULL DEFAULT '',
  forward_to_number text NOT NULL DEFAULT '',
  whisper_message text NOT NULL DEFAULT '',
  ring_group_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  business_hours_json jsonb NOT NULL DEFAULT '{"enabled":false,"timezone":"America/New_York","openTime":"09:00","closeTime":"17:00","days":[1,2,3,4,5],"afterHoursAction":"voicemail","afterHoursForward":""}'::jsonb,
  ivr_flow_id uuid REFERENCES lp_v2.ivr_flows(id) ON DELETE SET NULL,
  voicemail_greeting text NOT NULL DEFAULT 'Sorry we missed your call. Please leave a message after the tone.',
  recording_enabled boolean NOT NULL DEFAULT true,
  recording_disclosure_enabled boolean NOT NULL DEFAULT true,
  recording_disclosure_text text NOT NULL DEFAULT 'This call may be recorded for quality and training purposes.',
  disclosure_jurisdiction lp_v2.disclosure_jurisdiction NOT NULL DEFAULT 'all_party',
  missed_call_sms_enabled boolean NOT NULL DEFAULT true,
  missed_call_sms_template text NOT NULL DEFAULT 'Sorry we missed your call! How can we help you today?',
  lease_ttl_seconds integer NOT NULL DEFAULT 1800 CHECK (lease_ttl_seconds >= 60 AND lease_ttl_seconds <= 86400),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS number_pools_ws_idx ON lp_v2.number_pools (workspace_id) WHERE deleted_at IS NULL;

-- 3. phone_numbers
CREATE TABLE IF NOT EXISTS lp_v2.phone_numbers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  pool_id uuid REFERENCES lp_v2.number_pools(id) ON DELETE SET NULL,
  phone_e164 text NOT NULL UNIQUE,
  friendly_name text NOT NULL DEFAULT '',
  number_type text NOT NULL DEFAULT 'local' CHECK (number_type IN ('local', 'toll_free')),
  provider text NOT NULL DEFAULT 'dev_sink' CHECK (provider IN ('twilio', 'telnyx', 'dev_sink')),
  provider_sid text,
  static_source_label text NOT NULL DEFAULT '',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS phone_numbers_ws_pool_idx ON lp_v2.phone_numbers (workspace_id, pool_id) WHERE deleted_at IS NULL;

-- 4. dni_sessions
CREATE TABLE IF NOT EXISTS lp_v2.dni_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  pool_id uuid NOT NULL REFERENCES lp_v2.number_pools(id) ON DELETE CASCADE,
  phone_number_id uuid NOT NULL REFERENCES lp_v2.phone_numbers(id) ON DELETE CASCADE,
  session_token_hash text NOT NULL UNIQUE,
  assigned_phone_e164 text NOT NULL,
  visitor_id text NOT NULL DEFAULT '',
  utm_source text NOT NULL DEFAULT '',
  utm_medium text NOT NULL DEFAULT '',
  utm_campaign text NOT NULL DEFAULT '',
  utm_term text NOT NULL DEFAULT '',
  utm_content text NOT NULL DEFAULT '',
  gclid text NOT NULL DEFAULT '',
  fbclid text NOT NULL DEFAULT '',
  referrer text NOT NULL DEFAULT '',
  landing_url text NOT NULL DEFAULT '',
  lease_expires_at timestamptz NOT NULL,
  last_heartbeat_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dni_sessions_pool_phone_exp_idx ON lp_v2.dni_sessions (pool_id, assigned_phone_e164, lease_expires_at DESC);

-- 5. calls
CREATE TABLE IF NOT EXISTS lp_v2.calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  pool_id uuid REFERENCES lp_v2.number_pools(id) ON DELETE SET NULL,
  phone_number_id uuid REFERENCES lp_v2.phone_numbers(id) ON DELETE SET NULL,
  dni_session_id uuid REFERENCES lp_v2.dni_sessions(id) ON DELETE SET NULL,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  provider text NOT NULL DEFAULT 'dev_sink',
  provider_call_sid text NOT NULL UNIQUE,
  direction lp_v2.call_direction NOT NULL DEFAULT 'inbound',
  from_e164 text NOT NULL,
  to_e164 text NOT NULL,
  forwarded_to_e164 text,
  status lp_v2.call_status NOT NULL DEFAULT 'ringing',
  duration_seconds integer NOT NULL DEFAULT 0,
  whisper_played boolean NOT NULL DEFAULT false,
  disclosure_played boolean NOT NULL DEFAULT false,
  attribution_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  google_ads_uploaded_at timestamptz,
  google_ads_conversion_status text,
  notes text NOT NULL DEFAULT '',
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS calls_ws_started_idx ON lp_v2.calls (workspace_id, started_at DESC);
CREATE INDEX IF NOT EXISTS calls_ws_contact_idx ON lp_v2.calls (workspace_id, contact_id);

-- 6. call_recordings (dual-channel private object references)
CREATE TABLE IF NOT EXISTS lp_v2.call_recordings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  call_id uuid NOT NULL REFERENCES lp_v2.calls(id) ON DELETE CASCADE,
  provider_recording_sid text,
  channels text NOT NULL DEFAULT 'dual' CHECK (channels IN ('dual', 'mono')),
  duration_seconds integer NOT NULL DEFAULT 0,
  storage_provider text NOT NULL DEFAULT 'supabase',
  bucket text NOT NULL DEFAULT 'leadpulse-v2-private',
  object_key text NOT NULL,
  mime_type text NOT NULL DEFAULT 'audio/mpeg',
  disclosure_confirmed boolean NOT NULL DEFAULT false,
  retention_days integer NOT NULL DEFAULT 90,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS call_recordings_ws_call_idx ON lp_v2.call_recordings (workspace_id, call_id);

-- 7. call_transcripts
CREATE TABLE IF NOT EXISTS lp_v2.call_transcripts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  call_id uuid NOT NULL UNIQUE REFERENCES lp_v2.calls(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'local_heuristic',
  transcript_text text NOT NULL DEFAULT '',
  summary text NOT NULL DEFAULT '',
  sentiment text NOT NULL DEFAULT 'unknown' CHECK (sentiment IN ('positive', 'neutral', 'negative', 'unknown')),
  action_items_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  keywords_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.ivr_flows,
  lp_v2.number_pools,
  lp_v2.phone_numbers,
  lp_v2.dni_sessions,
  lp_v2.calls,
  lp_v2.call_recordings,
  lp_v2.call_transcripts
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.ivr_flows, lp_v2.number_pools, lp_v2.phone_numbers, lp_v2.dni_sessions, lp_v2.calls, lp_v2.call_recordings, lp_v2.call_transcripts FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.ivr_flows, lp_v2.number_pools, lp_v2.phone_numbers, lp_v2.dni_sessions, lp_v2.calls, lp_v2.call_recordings, lp_v2.call_transcripts FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  step11_tables text[] := ARRAY['ivr_flows', 'number_pools', 'phone_numbers', 'dni_sessions', 'calls', 'call_recordings', 'call_transcripts'];
BEGIN
  FOREACH tbl IN ARRAY step11_tables LOOP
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
