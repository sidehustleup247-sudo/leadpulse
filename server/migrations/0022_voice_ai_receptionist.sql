-- LeadPulse Step 6 of 14: Optional 24/7 Voice AI Receptionist
-- Adds voice_ai_agents & voice_ai_sessions with strict FORCE RLS.

CREATE TABLE IF NOT EXISTS lp_v2.voice_ai_agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  ai_agent_id uuid REFERENCES lp_v2.ai_agents(id) ON DELETE SET NULL,
  name text NOT NULL DEFAULT 'AI Phone Receptionist',
  pipeline_mode text NOT NULL DEFAULT 'openai_realtime' CHECK (pipeline_mode IN ('openai_realtime', 'modular_stt_llm_tts')),
  voice_id text NOT NULL DEFAULT 'alloy',
  greeting text NOT NULL DEFAULT 'Hi! Thanks for calling. How can I help you today?',
  recording_disclosure_text text NOT NULL DEFAULT 'This call is answered by an AI assistant and may be recorded for quality and training purposes.',
  fallback_transfer_number text NOT NULL DEFAULT '',
  max_call_seconds integer NOT NULL DEFAULT 300 CHECK (max_call_seconds >= 30 AND max_call_seconds <= 1800),
  enabled_numbers_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  default_calendar_id uuid REFERENCES lp_v2.calendars(id) ON DELETE SET NULL,
  sms_followup_enabled boolean NOT NULL DEFAULT true,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_ai_agents_ws_active_idx ON lp_v2.voice_ai_agents (workspace_id, is_active, updated_at DESC);

CREATE TABLE IF NOT EXISTS lp_v2.voice_ai_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  voice_agent_id uuid REFERENCES lp_v2.voice_ai_agents(id) ON DELETE SET NULL,
  call_id uuid REFERENCES lp_v2.calls(id) ON DELETE SET NULL,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  call_sid text NOT NULL UNIQUE,
  from_e164 text NOT NULL DEFAULT '',
  to_e164 text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'transferred', 'max_duration', 'failed', 'unconfigured')),
  disclosure_played boolean NOT NULL DEFAULT false,
  transcript text NOT NULL DEFAULT '',
  summary text NOT NULL DEFAULT '',
  sentiment text NOT NULL DEFAULT 'unknown' CHECK (sentiment IN ('positive', 'neutral', 'negative', 'unknown')),
  outcome text NOT NULL DEFAULT 'in_progress',
  booked_booking_id uuid REFERENCES lp_v2.bookings(id) ON DELETE SET NULL,
  transferred_to text,
  duration_seconds integer NOT NULL DEFAULT 0,
  cost_micros integer NOT NULL DEFAULT 0,
  tool_calls_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  recording_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);
CREATE INDEX IF NOT EXISTS voice_ai_sessions_ws_created_idx ON lp_v2.voice_ai_sessions (workspace_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.voice_ai_agents,
  lp_v2.voice_ai_sessions
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.voice_ai_agents, lp_v2.voice_ai_sessions FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.voice_ai_agents, lp_v2.voice_ai_sessions FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  voice_tables text[] := ARRAY[
    'voice_ai_agents',
    'voice_ai_sessions'
  ];
BEGIN
  FOREACH tbl IN ARRAY voice_tables LOOP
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
