-- LeadPulse Step 15 of 18 (Phase 7B): Communities (Skool / Mighty / Circle Style)
-- Spaces (public, private, offer_gated, read_only), Posts + Polls + Full-Text Search, Nested Comments,
-- Reactions, Gamification XP/Levels (1-9) & Leaderboards, Events + RSVP + .ics, Moderation & Notification Prefs
-- Plus min_community_level on lp_v2.lms_products for level-gated Course unlocks inside Step 14!
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'community_space_visibility' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.community_space_visibility AS ENUM ('public', 'private', 'offer_gated', 'read_only');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'community_member_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.community_member_status AS ENUM ('active', 'muted', 'suspended', 'banned');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'community_member_role' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.community_member_role AS ENUM ('member', 'moderator', 'admin');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'digest_frequency' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.digest_frequency AS ENUM ('instant', 'daily', 'off');
  END IF;
END
$$;

-- Link Skool-style level-gated Course unlocks directly into Step 14 LMS!
ALTER TABLE lp_v2.lms_products
  ADD COLUMN IF NOT EXISTS min_community_level integer NOT NULL DEFAULT 0 CHECK (min_community_level >= 0 AND min_community_level <= 9);

-- 1. communities
CREATE TABLE IF NOT EXISTS lp_v2.communities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  slug text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  accent_color text NOT NULL DEFAULT '#2563eb',
  xp_per_like integer NOT NULL DEFAULT 5 CHECK (xp_per_like >= 0),
  xp_per_post integer NOT NULL DEFAULT 10 CHECK (xp_per_post >= 0),
  xp_per_comment integer NOT NULL DEFAULT 2 CHECK (xp_per_comment >= 0),
  profanity_words_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  spam_rate_per_min integer NOT NULL DEFAULT 5 CHECK (spam_rate_per_min >= 1),
  max_links_per_post integer NOT NULL DEFAULT 3 CHECK (max_links_per_post >= 0),
  is_published boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT communities_ws_slug_uniq UNIQUE (workspace_id, slug)
);

-- 2. community_spaces
CREATE TABLE IF NOT EXISTS lp_v2.community_spaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  community_id uuid NOT NULL REFERENCES lp_v2.communities(id) ON DELETE CASCADE,
  slug text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  icon text NOT NULL DEFAULT '💬',
  visibility lp_v2.community_space_visibility NOT NULL DEFAULT 'public',
  required_offer_id uuid REFERENCES lp_v2.lms_offers(id) ON DELETE SET NULL,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT community_spaces_comm_slug_uniq UNIQUE (community_id, slug)
);
CREATE INDEX IF NOT EXISTS community_spaces_comm_idx ON lp_v2.community_spaces (workspace_id, community_id, position);

-- 3. community_members
CREATE TABLE IF NOT EXISTS lp_v2.community_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  community_id uuid NOT NULL REFERENCES lp_v2.communities(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  role lp_v2.community_member_role NOT NULL DEFAULT 'member',
  display_name text NOT NULL DEFAULT '',
  bio text NOT NULL DEFAULT '',
  location text NOT NULL DEFAULT '',
  badges_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  social_links_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  dm_opt_in boolean NOT NULL DEFAULT false,
  xp_total integer NOT NULL DEFAULT 0 CHECK (xp_total >= 0),
  level integer NOT NULL DEFAULT 1 CHECK (level >= 1 AND level <= 9),
  status lp_v2.community_member_status NOT NULL DEFAULT 'active',
  muted_until timestamptz,
  joined_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT community_members_comm_user_uniq UNIQUE (community_id, user_id)
);
CREATE INDEX IF NOT EXISTS community_members_xp_idx ON lp_v2.community_members (workspace_id, community_id, xp_total DESC);

-- 4. posts (with GIN full-text search index!)
CREATE TABLE IF NOT EXISTS lp_v2.posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  community_id uuid NOT NULL REFERENCES lp_v2.communities(id) ON DELETE CASCADE,
  space_id uuid NOT NULL REFERENCES lp_v2.community_spaces(id) ON DELETE CASCADE,
  author_user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  author_name text NOT NULL DEFAULT '',
  title text NOT NULL DEFAULT '',
  body_text text NOT NULL,
  media_urls_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  poll_json jsonb,
  is_pinned boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'hidden', 'deleted')),
  mentions_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  likes_count integer NOT NULL DEFAULT 0,
  comments_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS posts_space_idx ON lp_v2.posts (workspace_id, space_id, is_pinned DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS posts_fts_idx ON lp_v2.posts USING gin (to_tsvector('english', coalesce(title, '') || ' ' || coalesce(body_text, '')));

-- 5. comments (nested threads via parent_comment_id)
CREATE TABLE IF NOT EXISTS lp_v2.comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  community_id uuid NOT NULL REFERENCES lp_v2.communities(id) ON DELETE CASCADE,
  post_id uuid NOT NULL REFERENCES lp_v2.posts(id) ON DELETE CASCADE,
  parent_comment_id uuid REFERENCES lp_v2.comments(id) ON DELETE CASCADE,
  author_user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  author_name text NOT NULL DEFAULT '',
  body_text text NOT NULL,
  mentions_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  likes_count integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'hidden', 'deleted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS comments_post_idx ON lp_v2.comments (workspace_id, post_id, created_at ASC);

-- 6. reactions
CREATE TABLE IF NOT EXISTS lp_v2.reactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  community_id uuid NOT NULL REFERENCES lp_v2.communities(id) ON DELETE CASCADE,
  target_type text NOT NULL CHECK (target_type IN ('post', 'comment')),
  target_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  emoji text NOT NULL DEFAULT '👍',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT reactions_unique_target_user_emoji UNIQUE (target_type, target_id, user_id, emoji)
);
CREATE INDEX IF NOT EXISTS reactions_target_idx ON lp_v2.reactions (workspace_id, target_type, target_id);

-- 7. xp_events (drives 7d / 30d / all-time leaderboards!)
CREATE TABLE IF NOT EXISTS lp_v2.xp_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  community_id uuid NOT NULL REFERENCES lp_v2.communities(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  points integer NOT NULL,
  reason text NOT NULL,
  source_type text NOT NULL DEFAULT 'engagement',
  source_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS xp_events_comm_time_idx ON lp_v2.xp_events (workspace_id, community_id, created_at DESC);

-- 8. community_events (reuses Step 9 IANA timezone convention + .ics export!)
CREATE TABLE IF NOT EXISTS lp_v2.community_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  community_id uuid NOT NULL REFERENCES lp_v2.communities(id) ON DELETE CASCADE,
  space_id uuid REFERENCES lp_v2.community_spaces(id) ON DELETE SET NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  timezone text NOT NULL DEFAULT 'UTC',
  meeting_url text NOT NULL DEFAULT '',
  location_text text NOT NULL DEFAULT '',
  max_attendees integer,
  created_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS community_events_comm_idx ON lp_v2.community_events (workspace_id, community_id, starts_at ASC);

-- 9. event_rsvps
CREATE TABLE IF NOT EXISTS lp_v2.event_rsvps (
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  event_id uuid NOT NULL REFERENCES lp_v2.community_events(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'going' CHECK (status IN ('going', 'interested', 'declined')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, user_id)
);

-- 10. moderation_reports
CREATE TABLE IF NOT EXISTS lp_v2.moderation_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  community_id uuid NOT NULL REFERENCES lp_v2.communities(id) ON DELETE CASCADE,
  reporter_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  target_type text NOT NULL CHECK (target_type IN ('post', 'comment', 'member')),
  target_id uuid NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  action_taken text NOT NULL DEFAULT '',
  resolved_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS moderation_reports_ws_idx ON lp_v2.moderation_reports (workspace_id, status, created_at DESC);

-- 11. notification_prefs
CREATE TABLE IF NOT EXISTS lp_v2.notification_prefs (
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  community_id uuid NOT NULL REFERENCES lp_v2.communities(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  email_digest lp_v2.digest_frequency NOT NULL DEFAULT 'daily',
  notify_replies boolean NOT NULL DEFAULT true,
  notify_mentions boolean NOT NULL DEFAULT true,
  notify_events boolean NOT NULL DEFAULT true,
  notify_likes boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (community_id, user_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.communities,
  lp_v2.community_spaces,
  lp_v2.community_members,
  lp_v2.posts,
  lp_v2.comments,
  lp_v2.reactions,
  lp_v2.xp_events,
  lp_v2.community_events,
  lp_v2.event_rsvps,
  lp_v2.moderation_reports,
  lp_v2.notification_prefs
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.communities, lp_v2.community_spaces, lp_v2.community_members, lp_v2.posts, lp_v2.comments, lp_v2.reactions, lp_v2.xp_events, lp_v2.community_events, lp_v2.event_rsvps, lp_v2.moderation_reports, lp_v2.notification_prefs FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.communities, lp_v2.community_spaces, lp_v2.community_members, lp_v2.posts, lp_v2.comments, lp_v2.reactions, lp_v2.xp_events, lp_v2.community_events, lp_v2.event_rsvps, lp_v2.moderation_reports, lp_v2.notification_prefs FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  step15_tables text[] := ARRAY[
    'communities',
    'community_spaces',
    'community_members',
    'posts',
    'comments',
    'reactions',
    'xp_events',
    'community_events',
    'event_rsvps',
    'moderation_reports',
    'notification_prefs'
  ];
BEGIN
  FOREACH tbl IN ARRAY step15_tables LOOP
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
