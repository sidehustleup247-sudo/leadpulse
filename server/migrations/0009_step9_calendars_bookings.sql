-- LeadPulse Step 9 of 18 (Phase 4A): Booking & Appointments, Availability Rules,
-- External Calendar Connections (Encrypted OAuth2) & GiST Exclusion Anti-Double-Booking
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

CREATE EXTENSION IF NOT EXISTS btree_gist;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'calendar_type' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.calendar_type AS ENUM ('personal', 'round_robin', 'collective', 'class_group', 'service_menu');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'round_robin_mode' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.round_robin_mode AS ENUM ('equal', 'max_availability');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'booking_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.booking_status AS ENUM ('confirmed', 'rescheduled', 'cancelled', 'no_show');
  END IF;
END
$$;

-- 1. calendars
CREATE TABLE IF NOT EXISTS lp_v2.calendars (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  slug text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  calendar_type lp_v2.calendar_type NOT NULL DEFAULT 'personal',
  round_robin_mode lp_v2.round_robin_mode NOT NULL DEFAULT 'equal',
  timezone text NOT NULL DEFAULT 'UTC',
  duration_minutes integer NOT NULL DEFAULT 30 CHECK (duration_minutes >= 5 AND duration_minutes <= 480),
  slot_increment_minutes integer NOT NULL DEFAULT 30 CHECK (slot_increment_minutes >= 5 AND slot_increment_minutes <= 240),
  buffer_before_minutes integer NOT NULL DEFAULT 0 CHECK (buffer_before_minutes >= 0 AND buffer_before_minutes <= 180),
  buffer_after_minutes integer NOT NULL DEFAULT 0 CHECK (buffer_after_minutes >= 0 AND buffer_after_minutes <= 180),
  min_notice_minutes integer NOT NULL DEFAULT 120 CHECK (min_notice_minutes >= 0 AND min_notice_minutes <= 43200),
  booking_horizon_days integer NOT NULL DEFAULT 60 CHECK (booking_horizon_days >= 1 AND booking_horizon_days <= 365),
  daily_cap integer CHECK (daily_cap IS NULL OR daily_cap >= 1),
  capacity integer NOT NULL DEFAULT 1 CHECK (capacity >= 1 AND capacity <= 500),
  service_menu_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  intake_form_id uuid REFERENCES lp_v2.forms(id) ON DELETE SET NULL,
  deposit_amount_cents integer NOT NULL DEFAULT 0 CHECK (deposit_amount_cents >= 0),
  deposit_currency text NOT NULL DEFAULT 'USD',
  auto_conference text NOT NULL DEFAULT 'none' CHECK (auto_conference IN ('none', 'google_meet', 'teams')),
  color text NOT NULL DEFAULT '#2563eb',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS calendars_active_slug_uniq ON lp_v2.calendars (lower(slug)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS calendars_ws_idx ON lp_v2.calendars (workspace_id) WHERE deleted_at IS NULL;

-- 2. calendar_hosts
CREATE TABLE IF NOT EXISTS lp_v2.calendar_hosts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  calendar_id uuid NOT NULL REFERENCES lp_v2.calendars(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  display_name text NOT NULL DEFAULT '',
  weight integer NOT NULL DEFAULT 1 CHECK (weight >= 1),
  priority integer NOT NULL DEFAULT 0,
  last_assigned_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT calendar_hosts_cal_user_uniq UNIQUE (calendar_id, user_id)
);
CREATE INDEX IF NOT EXISTS calendar_hosts_ws_cal_idx ON lp_v2.calendar_hosts (workspace_id, calendar_id);

-- 3. availability_rules
CREATE TABLE IF NOT EXISTS lp_v2.availability_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  calendar_id uuid NOT NULL REFERENCES lp_v2.calendars(id) ON DELETE CASCADE,
  host_user_id uuid REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  day_of_week integer NOT NULL CHECK (day_of_week >= 0 AND day_of_week <= 6),
  start_time text NOT NULL CHECK (start_time ~ '^\d{2}:\d{2}$'),
  end_time text NOT NULL CHECK (end_time ~ '^\d{2}:\d{2}$'),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS availability_rules_ws_cal_idx ON lp_v2.availability_rules (workspace_id, calendar_id, day_of_week);

-- 4. date_overrides
CREATE TABLE IF NOT EXISTS lp_v2.date_overrides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  calendar_id uuid NOT NULL REFERENCES lp_v2.calendars(id) ON DELETE CASCADE,
  host_user_id uuid REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  override_date date NOT NULL,
  is_unavailable boolean NOT NULL DEFAULT true,
  start_time text,
  end_time text,
  reason text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS date_overrides_ws_cal_date_idx ON lp_v2.date_overrides (workspace_id, calendar_id, override_date);

-- 5. calendar_connections (encrypted Google / Microsoft OAuth2 tokens)
CREATE TABLE IF NOT EXISTS lp_v2.calendar_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('google', 'microsoft')),
  account_email text NOT NULL DEFAULT '',
  access_token_encrypted text,
  refresh_token_encrypted text,
  expires_at timestamptz,
  external_calendar_id text NOT NULL DEFAULT 'primary',
  webhook_channel_id text,
  webhook_expires_at timestamptz,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'disconnected')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT calendar_connections_ws_user_prov_uniq UNIQUE (workspace_id, user_id, provider)
);

-- 6. bookings (with HARD PostgreSQL GiST exclusion constraint preventing double bookings!)
CREATE TABLE IF NOT EXISTS lp_v2.bookings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  calendar_id uuid NOT NULL REFERENCES lp_v2.calendars(id) ON DELETE CASCADE,
  host_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  service_id text,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  visitor_timezone text NOT NULL DEFAULT 'UTC',
  visitor_name text NOT NULL,
  visitor_email text NOT NULL,
  visitor_phone text NOT NULL DEFAULT '',
  intake_answers_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status lp_v2.booking_status NOT NULL DEFAULT 'confirmed',
  enforce_exclusive boolean NOT NULL DEFAULT true,
  manage_token_hash text NOT NULL,
  conference_url text,
  external_event_id text,
  deposit_status text NOT NULL DEFAULT 'none' CHECK (deposit_status IN ('none', 'pending', 'paid', 'refunded')),
  deposit_payment_intent_id text,
  notes text NOT NULL DEFAULT '',
  cancelled_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS bookings_ws_cal_start_idx ON lp_v2.bookings (workspace_id, calendar_id, starts_at);
CREATE INDEX IF NOT EXISTS bookings_token_hash_idx ON lp_v2.bookings (manage_token_hash);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'bookings_no_double_booking_excl'
  ) THEN
    ALTER TABLE lp_v2.bookings
      ADD CONSTRAINT bookings_no_double_booking_excl
      EXCLUDE USING gist (
        host_user_id WITH =,
        tstzrange(starts_at, ends_at, '[)') WITH &&
      )
      WHERE (status = 'confirmed' AND enforce_exclusive = true AND host_user_id IS NOT NULL);
  END IF;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.calendars,
  lp_v2.calendar_hosts,
  lp_v2.availability_rules,
  lp_v2.date_overrides,
  lp_v2.calendar_connections,
  lp_v2.bookings
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.calendars, lp_v2.calendar_hosts, lp_v2.availability_rules, lp_v2.date_overrides, lp_v2.calendar_connections, lp_v2.bookings FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.calendars, lp_v2.calendar_hosts, lp_v2.availability_rules, lp_v2.date_overrides, lp_v2.calendar_connections, lp_v2.bookings FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  step9_tables text[] := ARRAY['calendars', 'calendar_hosts', 'availability_rules', 'date_overrides', 'calendar_connections', 'bookings'];
BEGIN
  FOREACH tbl IN ARRAY step9_tables LOOP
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
