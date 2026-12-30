-- LeadPulse Step 6 of 18 (Phase 3A): Unified Conversations Inbox, Live WebSockets,
-- Snippets, Internal Team Notes & Embeddable Web Chat Widget
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'msg_channel' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.msg_channel AS ENUM ('web_chat', 'email', 'sms', 'mms', 'call', 'review', 'internal_note');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'msg_direction' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.msg_direction AS ENUM ('inbound', 'outbound', 'internal');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'msg_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.msg_status AS ENUM ('queued', 'sent', 'delivered', 'read', 'failed');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'conv_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.conv_status AS ENUM ('open', 'pending', 'snoozed', 'closed');
  END IF;
END
$$;

-- 1. chat_widgets
CREATE TABLE IF NOT EXISTS lp_v2.chat_widgets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  widget_key text NOT NULL UNIQUE,
  name text NOT NULL DEFAULT 'Website Chat',
  brand_color text NOT NULL DEFAULT '#2563eb',
  greeting_title text NOT NULL DEFAULT 'Questions? Chat with us!',
  greeting_subtitle text NOT NULL DEFAULT 'We usually reply in under 5 minutes.',
  offline_mode_enabled boolean NOT NULL DEFAULT true,
  offline_prompt text NOT NULL DEFAULT 'Leave your phone number and we will text you right back.',
  is_online boolean NOT NULL DEFAULT true,
  allowed_origins_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  sla_minutes integer NOT NULL DEFAULT 15 CHECK (sla_minutes >= 1 AND sla_minutes <= 1440),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS chat_widgets_ws_idx ON lp_v2.chat_widgets (workspace_id) WHERE deleted_at IS NULL;

-- 2. conversations
CREATE TABLE IF NOT EXISTS lp_v2.conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  widget_id uuid REFERENCES lp_v2.chat_widgets(id) ON DELETE SET NULL,
  visitor_token_hash text,
  channel lp_v2.msg_channel NOT NULL DEFAULT 'web_chat',
  status lp_v2.conv_status NOT NULL DEFAULT 'open',
  subject text NOT NULL DEFAULT '',
  assigned_to_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  is_starred boolean NOT NULL DEFAULT false,
  unread_count integer NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
  last_message_preview text NOT NULL DEFAULT '',
  last_message_at timestamptz NOT NULL DEFAULT now(),
  last_inbound_at timestamptz,
  first_response_at timestamptz,
  sla_due_at timestamptz,
  snoozed_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS conversations_ws_last_idx ON lp_v2.conversations (workspace_id, status, last_message_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS conversations_ws_contact_idx ON lp_v2.conversations (workspace_id, contact_id) WHERE deleted_at IS NULL;

-- 3. messages
CREATE TABLE IF NOT EXISTS lp_v2.messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES lp_v2.conversations(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  sender_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  channel lp_v2.msg_channel NOT NULL DEFAULT 'web_chat',
  direction lp_v2.msg_direction NOT NULL DEFAULT 'inbound',
  status lp_v2.msg_status NOT NULL DEFAULT 'sent',
  body text NOT NULL DEFAULT '',
  is_internal boolean NOT NULL DEFAULT false,
  mentions_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  provider_msg_id text,
  attachments_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_ws_conv_idx ON lp_v2.messages (workspace_id, conversation_id, created_at ASC);

-- 4. snippets (canned replies with '/' shortcut and merge fields)
CREATE TABLE IF NOT EXISTS lp_v2.snippets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  shortcut text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  created_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS snippets_ws_shortcut_uniq ON lp_v2.snippets (workspace_id, lower(shortcut)) WHERE deleted_at IS NULL;

-- Grants strictly for leadpulse_app in lp_v2 ONLY
GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.chat_widgets,
  lp_v2.conversations,
  lp_v2.messages,
  lp_v2.snippets
TO leadpulse_app;

-- Keep Supabase API roles locked out of lp_v2
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.chat_widgets, lp_v2.conversations, lp_v2.messages, lp_v2.snippets FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.chat_widgets, lp_v2.conversations, lp_v2.messages, lp_v2.snippets FROM authenticated;
  END IF;
END
$$;

-- Enable & FORCE RLS + strict tenant isolation policies on all 4 Step 6 tables
DO $$
DECLARE
  tbl text;
  step6_tables text[] := ARRAY[
    'chat_widgets',
    'conversations',
    'messages',
    'snippets'
  ];
BEGIN
  FOREACH tbl IN ARRAY step6_tables LOOP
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
