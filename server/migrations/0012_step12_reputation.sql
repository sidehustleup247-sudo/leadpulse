-- LeadPulse Step 12 of 18 (Phase 5B): Reputation Management, Reviews Inbox, Non-Gated Feedback,
-- QR Codes, Reply Templates, 5-Star Auto-Reply Rules & Embeddable Review Widgets
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'review_platform' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.review_platform AS ENUM ('google', 'meta', 'yelp', 'trustpilot', 'g2', 'tripadvisor', 'custom');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'review_reply_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.review_reply_status AS ENUM ('unreplied', 'drafted', 'published');
  END IF;
END
$$;

-- 1. review_connections
CREATE TABLE IF NOT EXISTS lp_v2.review_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  platform lp_v2.review_platform NOT NULL DEFAULT 'google',
  account_name text NOT NULL,
  location_id text NOT NULL DEFAULT '',
  review_url text NOT NULL DEFAULT '',
  access_token_encrypted text,
  refresh_token_encrypted text,
  expires_at timestamptz,
  auto_reply_5_star boolean NOT NULL DEFAULT false,
  auto_reply_template text NOT NULL DEFAULT 'Thank you so much for the 5-star review! We truly appreciate your support.',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending_approval', 'disconnected')),
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS review_connections_ws_idx ON lp_v2.review_connections (workspace_id) WHERE deleted_at IS NULL;

-- 2. reviews
CREATE TABLE IF NOT EXISTS lp_v2.reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  connection_id uuid REFERENCES lp_v2.review_connections(id) ON DELETE SET NULL,
  platform lp_v2.review_platform NOT NULL DEFAULT 'google',
  external_review_id text NOT NULL,
  reviewer_name text NOT NULL DEFAULT 'Anonymous',
  rating integer NOT NULL CHECK (rating >= 1 AND rating <= 5),
  comment text NOT NULL DEFAULT '',
  reply_text text,
  ai_draft_reply text,
  reply_status lp_v2.review_reply_status NOT NULL DEFAULT 'unreplied',
  is_negative_alert boolean NOT NULL DEFAULT false,
  replied_at timestamptz,
  review_date timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reviews_ws_plat_ext_uniq UNIQUE (workspace_id, platform, external_review_id)
);
CREATE INDEX IF NOT EXISTS reviews_ws_date_idx ON lp_v2.reviews (workspace_id, review_date DESC);
CREATE INDEX IF NOT EXISTS reviews_ws_rating_idx ON lp_v2.reviews (workspace_id, rating, reply_status);

-- 3. review_requests (tracked /r/:token links — ALWAYS displays direct public review links, zero review gating!)
CREATE TABLE IF NOT EXISTS lp_v2.review_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  connection_id uuid REFERENCES lp_v2.review_connections(id) ON DELETE SET NULL,
  tracking_token_hash text NOT NULL UNIQUE,
  channel text NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms', 'email', 'link', 'qr')),
  recipient text NOT NULL DEFAULT '',
  business_name text NOT NULL DEFAULT '',
  review_url text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'clicked', 'private_feedback', 'completed')),
  clicked_at timestamptz,
  private_feedback_rating integer CHECK (private_feedback_rating IS NULL OR (private_feedback_rating >= 1 AND private_feedback_rating <= 5)),
  private_feedback_text text,
  reminder_sent_at timestamptz,
  sent_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS review_requests_ws_idx ON lp_v2.review_requests (workspace_id, sent_at DESC);

-- 4. review_widgets
CREATE TABLE IF NOT EXISTS lp_v2.review_widgets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  widget_key text NOT NULL UNIQUE,
  name text NOT NULL DEFAULT 'Google Reviews Carousel',
  theme text NOT NULL DEFAULT 'light' CHECK (theme IN ('light', 'dark')),
  min_rating integer NOT NULL DEFAULT 4 CHECK (min_rating >= 1 AND min_rating <= 5),
  max_items integer NOT NULL DEFAULT 10 CHECK (max_items >= 1 AND max_items <= 50),
  show_aggregate_schema boolean NOT NULL DEFAULT true,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

-- 5. review_reply_templates
CREATE TABLE IF NOT EXISTS lp_v2.review_reply_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  title text NOT NULL,
  rating_scope text NOT NULL DEFAULT 'all' CHECK (rating_scope IN ('all', 'positive', 'neutral', 'negative')),
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.review_connections,
  lp_v2.reviews,
  lp_v2.review_requests,
  lp_v2.review_widgets,
  lp_v2.review_reply_templates
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.review_connections, lp_v2.reviews, lp_v2.review_requests, lp_v2.review_widgets, lp_v2.review_reply_templates FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.review_connections, lp_v2.reviews, lp_v2.review_requests, lp_v2.review_widgets, lp_v2.review_reply_templates FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  step12_tables text[] := ARRAY['review_connections', 'reviews', 'review_requests', 'review_widgets', 'review_reply_templates'];
BEGIN
  FOREACH tbl IN ARRAY step12_tables LOOP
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
