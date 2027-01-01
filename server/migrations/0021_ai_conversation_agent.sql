-- LeadPulse Step 5 of 14: 24/7 AI Conversation Agent ("AI Employee")
-- Adds per-thread takeover state to conversations and 4 tenant-isolated tables with strict FORCE RLS.

ALTER TABLE lp_v2.conversations
  ADD COLUMN IF NOT EXISTS ai_paused boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ai_paused_reason text,
  ADD COLUMN IF NOT EXISTS ai_paused_at timestamptz,
  ADD COLUMN IF NOT EXISTS ai_turns_count integer NOT NULL DEFAULT 0;

-- 1. ai_agents (instructions, tone, provider/model, encrypted BYOK key, channels, business hours, caps)
CREATE TABLE IF NOT EXISTS lp_v2.ai_agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL DEFAULT 'LeadPulse AI Assistant',
  system_instructions text NOT NULL DEFAULT '',
  tone text NOT NULL DEFAULT 'friendly' CHECK (tone IN ('friendly', 'professional', 'concise', 'consultative', 'enthusiastic')),
  provider text NOT NULL DEFAULT 'openai' CHECK (provider IN ('openai', 'gemini', 'anthropic')),
  model text NOT NULL DEFAULT 'gpt-4o-mini',
  api_key_encrypted text,
  enabled_channels_json jsonb NOT NULL DEFAULT '["web_chat","sms","email","whatsapp","instagram_dm","facebook_messenger"]'::jsonb,
  business_hours_json jsonb NOT NULL DEFAULT '{"enabled":false,"timezone":"UTC","openTime":"09:00","closeTime":"17:00","days":[1,2,3,4,5]}'::jsonb,
  auto_reply_mode text NOT NULL DEFAULT 'suggest' CHECK (auto_reply_mode IN ('off', 'suggest', 'auto')),
  max_turns_per_thread integer NOT NULL DEFAULT 6 CHECK (max_turns_per_thread >= 1 AND max_turns_per_thread <= 50),
  confidence_threshold integer NOT NULL DEFAULT 65 CHECK (confidence_threshold >= 0 AND confidence_threshold <= 100),
  allow_calendar_tools boolean NOT NULL DEFAULT true,
  allow_crm_tools boolean NOT NULL DEFAULT true,
  default_calendar_id uuid REFERENCES lp_v2.calendars(id) ON DELETE SET NULL,
  daily_cost_cap_micros integer NOT NULL DEFAULT 5000000 CHECK (daily_cost_cap_micros >= 10000),
  max_daily_runs integer NOT NULL DEFAULT 500 CHECK (max_daily_runs >= 1 AND max_daily_runs <= 10000),
  escalation_message text NOT NULL DEFAULT 'I am looping in a team member to help you right away.',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_agents_ws_active_idx ON lp_v2.ai_agents (workspace_id, is_active, updated_at DESC);

-- 2. ai_knowledge_sources (FAQs, pasted text, uploaded PDFs, imported URLs)
CREATE TABLE IF NOT EXISTS lp_v2.ai_knowledge_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  agent_id uuid REFERENCES lp_v2.ai_agents(id) ON DELETE CASCADE,
  source_type text NOT NULL CHECK (source_type IN ('faq', 'text', 'pdf', 'url')),
  title text NOT NULL,
  source_url text NOT NULL DEFAULT '',
  raw_content text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'error')),
  chunk_count integer NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_knowledge_sources_ws_idx ON lp_v2.ai_knowledge_sources (workspace_id, created_at DESC);

-- 3. ai_knowledge_chunks (full-text tsvector GIN index for grounded workspace RAG)
CREATE TABLE IF NOT EXISTS lp_v2.ai_knowledge_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  source_id uuid NOT NULL REFERENCES lp_v2.ai_knowledge_sources(id) ON DELETE CASCADE,
  chunk_index integer NOT NULL DEFAULT 0,
  content text NOT NULL,
  token_estimate integer NOT NULL DEFAULT 0,
  search_tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_knowledge_chunks_tsv_idx ON lp_v2.ai_knowledge_chunks USING gin (search_tsv);
CREATE INDEX IF NOT EXISTS ai_knowledge_chunks_ws_src_idx ON lp_v2.ai_knowledge_chunks (workspace_id, source_id);

-- 4. ai_runs (immutable audit log of tokens, cost_micros, confidence, escalation & tool calls)
CREATE TABLE IF NOT EXISTS lp_v2.ai_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  agent_id uuid REFERENCES lp_v2.ai_agents(id) ON DELETE SET NULL,
  conversation_id uuid REFERENCES lp_v2.conversations(id) ON DELETE SET NULL,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  channel text NOT NULL DEFAULT 'web_chat',
  mode text NOT NULL CHECK (mode IN ('suggest', 'auto', 'tool')),
  provider text NOT NULL,
  model text NOT NULL,
  billing_source text NOT NULL DEFAULT 'env' CHECK (billing_source IN ('env', 'byok')),
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  total_tokens integer NOT NULL DEFAULT 0,
  cost_micros integer NOT NULL DEFAULT 0,
  confidence integer NOT NULL DEFAULT 0 CHECK (confidence >= 0 AND confidence <= 100),
  escalated boolean NOT NULL DEFAULT false,
  escalation_reason text,
  tool_calls_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  retrieved_chunk_ids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  prompt_preview text NOT NULL DEFAULT '',
  response_text text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'escalated', 'blocked_cap', 'paused', 'error')),
  error_text text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_runs_ws_created_idx ON lp_v2.ai_runs (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_runs_conv_idx ON lp_v2.ai_runs (conversation_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.ai_agents,
  lp_v2.ai_knowledge_sources,
  lp_v2.ai_knowledge_chunks,
  lp_v2.ai_runs
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.ai_agents, lp_v2.ai_knowledge_sources, lp_v2.ai_knowledge_chunks, lp_v2.ai_runs FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.ai_agents, lp_v2.ai_knowledge_sources, lp_v2.ai_knowledge_chunks, lp_v2.ai_runs FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  ai_tables text[] := ARRAY[
    'ai_agents',
    'ai_knowledge_sources',
    'ai_knowledge_chunks',
    'ai_runs'
  ];
BEGIN
  FOREACH tbl IN ARRAY ai_tables LOOP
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
