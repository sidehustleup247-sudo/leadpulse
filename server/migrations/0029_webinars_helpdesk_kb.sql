-- LeadPulse Step 13 of 14: Live & Evergreen Webinars, Helpdesk Ticketing & Public Knowledge Base
-- Adds 10 tenant-isolated tables with strict FORCE RLS.

-- 1. Live & Evergreen Webinars
CREATE TABLE IF NOT EXISTS lp_v2.webinars (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  slug text NOT NULL UNIQUE,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  mode text NOT NULL DEFAULT 'live' CHECK (mode IN ('live', 'evergreen')),
  room_provider text NOT NULL DEFAULT 'embed' CHECK (room_provider IN ('livekit', 'daily', 'mux_live', 'embed')),
  embed_url text NOT NULL DEFAULT '',
  replay_url text NOT NULL DEFAULT '',
  scheduled_at timestamptz,
  timezone text NOT NULL DEFAULT 'UTC',
  duration_minutes integer NOT NULL DEFAULT 60 CHECK (duration_minutes >= 5 AND duration_minutes <= 600),
  host_name text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'live', 'ended', 'replay')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lp_v2.webinar_registrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  webinar_id uuid NOT NULL REFERENCES lp_v2.webinars(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  name text NOT NULL DEFAULT '',
  email text NOT NULL,
  phone text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'registered' CHECK (status IN ('registered', 'attended', 'missed')),
  reminders_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  attended_at timestamptz,
  watch_seconds integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT webinar_registrations_uniq UNIQUE (webinar_id, email)
);

CREATE TABLE IF NOT EXISTS lp_v2.webinar_chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  webinar_id uuid NOT NULL REFERENCES lp_v2.webinars(id) ON DELETE CASCADE,
  sender_name text NOT NULL DEFAULT 'Attendee',
  body text NOT NULL,
  is_question boolean NOT NULL DEFAULT false,
  is_host boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lp_v2.webinar_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  webinar_id uuid NOT NULL REFERENCES lp_v2.webinars(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  cta_label text NOT NULL DEFAULT 'Claim Offer',
  cta_url text NOT NULL DEFAULT '#',
  show_at_seconds integer NOT NULL DEFAULT 0 CHECK (show_at_seconds >= 0),
  duration_seconds integer NOT NULL DEFAULT 300 CHECK (duration_seconds >= 10),
  clicks_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 2. Helpdesk / Support Ticketing
CREATE TABLE IF NOT EXISTS lp_v2.ticket_sla_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  priority text NOT NULL CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  first_response_minutes integer NOT NULL CHECK (first_response_minutes >= 1),
  resolution_minutes integer NOT NULL CHECK (resolution_minutes >= 1),
  is_default boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ticket_sla_ws_prio_uniq UNIQUE (workspace_id, priority)
);

CREATE TABLE IF NOT EXISTS lp_v2.tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  ticket_number text NOT NULL,
  conversation_id uuid REFERENCES lp_v2.conversations(id) ON DELETE SET NULL,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  sla_policy_id uuid REFERENCES lp_v2.ticket_sla_policies(id) ON DELETE SET NULL,
  subject text NOT NULL,
  priority text NOT NULL DEFAULT 'medium' CHECK (priority IN ('low', 'medium', 'high', 'urgent')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'pending', 'waiting', 'resolved', 'closed')),
  assignee_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  first_response_due_at timestamptz,
  resolution_due_at timestamptz,
  first_response_at timestamptz,
  resolved_at timestamptz,
  closed_at timestamptz,
  csat_token text UNIQUE,
  csat_score integer CHECK (csat_score IS NULL OR (csat_score >= 1 AND csat_score <= 5)),
  csat_comment text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tickets_ws_status_idx ON lp_v2.tickets (workspace_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS lp_v2.ticket_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  ticket_id uuid NOT NULL REFERENCES lp_v2.tickets(id) ON DELETE CASCADE,
  sender_type text NOT NULL DEFAULT 'agent' CHECK (sender_type IN ('customer', 'agent', 'system')),
  sender_name text NOT NULL DEFAULT '',
  body text NOT NULL,
  is_internal boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ticket_messages_ticket_idx ON lp_v2.ticket_messages (ticket_id, created_at ASC);

-- 3. Public Knowledge Base (Help Center)
CREATE TABLE IF NOT EXISTS lp_v2.kb_collections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  slug text NOT NULL,
  description text NOT NULL DEFAULT '',
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT kb_collections_ws_slug_uniq UNIQUE (workspace_id, slug)
);

CREATE TABLE IF NOT EXISTS lp_v2.kb_articles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  collection_id uuid REFERENCES lp_v2.kb_collections(id) ON DELETE SET NULL,
  title text NOT NULL,
  slug text NOT NULL UNIQUE,
  body_markdown text NOT NULL DEFAULT '',
  excerpt text NOT NULL DEFAULT '',
  seo_title text NOT NULL DEFAULT '',
  seo_description text NOT NULL DEFAULT '',
  tags_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  ai_source_id uuid REFERENCES lp_v2.ai_knowledge_sources(id) ON DELETE SET NULL,
  helpful_yes integer NOT NULL DEFAULT 0,
  helpful_no integer NOT NULL DEFAULT 0,
  views_count integer NOT NULL DEFAULT 0,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS kb_articles_fts_idx ON lp_v2.kb_articles
  USING gin (to_tsvector('english', coalesce(title, '') || ' ' || coalesce(excerpt, '') || ' ' || coalesce(body_markdown, '')));

CREATE TABLE IF NOT EXISTS lp_v2.kb_feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  article_id uuid NOT NULL REFERENCES lp_v2.kb_articles(id) ON DELETE CASCADE,
  helpful boolean NOT NULL,
  comment text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.webinars,
  lp_v2.webinar_registrations,
  lp_v2.webinar_chat_messages,
  lp_v2.webinar_offers,
  lp_v2.ticket_sla_policies,
  lp_v2.tickets,
  lp_v2.ticket_messages,
  lp_v2.kb_collections,
  lp_v2.kb_articles,
  lp_v2.kb_feedback
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.webinars, lp_v2.webinar_registrations, lp_v2.webinar_chat_messages, lp_v2.webinar_offers, lp_v2.ticket_sla_policies, lp_v2.tickets, lp_v2.ticket_messages, lp_v2.kb_collections, lp_v2.kb_articles, lp_v2.kb_feedback FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.webinars, lp_v2.webinar_registrations, lp_v2.webinar_chat_messages, lp_v2.webinar_offers, lp_v2.ticket_sla_policies, lp_v2.tickets, lp_v2.ticket_messages, lp_v2.kb_collections, lp_v2.kb_articles, lp_v2.kb_feedback FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  ret_tables text[] := ARRAY[
    'webinars',
    'webinar_registrations',
    'webinar_chat_messages',
    'webinar_offers',
    'ticket_sla_policies',
    'tickets',
    'ticket_messages',
    'kb_collections',
    'kb_articles',
    'kb_feedback'
  ];
BEGIN
  FOREACH tbl IN ARRAY ret_tables LOOP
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
