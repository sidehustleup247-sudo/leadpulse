-- LeadPulse Step 17 of 18 (Phase 8B): Installable PWA & Gray-Labeled Native Expo Mobile App
-- Dynamic Workspace Branding, Device Registry, Push Tokens (FCM / APNs / Web Push)
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

-- 1. workspace_branding (drives PWA manifest + single neutral gray-labeled Expo app dynamic theming)
CREATE TABLE IF NOT EXISTS lp_v2.workspace_branding (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL UNIQUE REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  app_name text NOT NULL DEFAULT 'LeadPulse',
  logo_url text NOT NULL DEFAULT '',
  icon_192_url text NOT NULL DEFAULT '/icon-192.svg',
  icon_512_url text NOT NULL DEFAULT '/icon-512.svg',
  primary_color text NOT NULL DEFAULT '#2563eb',
  accent_color text NOT NULL DEFAULT '#059669',
  bg_color text NOT NULL DEFAULT '#f8fafc',
  enabled_tabs_json jsonb NOT NULL DEFAULT '["inbox","pipelines","contacts","calendar","dashboard"]'::jsonb,
  terminology_json jsonb NOT NULL DEFAULT '{"lead":"Lead","deal":"Deal","contact":"Contact","inbox":"Inbox","calendar":"Calendar","pipeline":"Pipeline"}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 2. mobile_devices
CREATE TABLE IF NOT EXISTS lp_v2.mobile_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  device_name text NOT NULL DEFAULT 'Mobile Device',
  platform text NOT NULL CHECK (platform IN ('ios', 'android', 'web')),
  app_version text NOT NULL DEFAULT '1.0.0',
  biometric_enabled boolean NOT NULL DEFAULT false,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mobile_devices_ws_user_name_uniq UNIQUE (workspace_id, user_id, device_name)
);
CREATE INDEX IF NOT EXISTS mobile_devices_ws_user_idx ON lp_v2.mobile_devices (workspace_id, user_id);

-- 3. push_tokens (FCM / APNs / Web Push)
CREATE TABLE IF NOT EXISTS lp_v2.push_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  device_id uuid REFERENCES lp_v2.mobile_devices(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('fcm', 'apns', 'web_push')),
  token text NOT NULL UNIQUE,
  subscription_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS push_tokens_ws_active_idx ON lp_v2.push_tokens (workspace_id, is_active);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.workspace_branding,
  lp_v2.mobile_devices,
  lp_v2.push_tokens
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.workspace_branding, lp_v2.mobile_devices, lp_v2.push_tokens FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.workspace_branding, lp_v2.mobile_devices, lp_v2.push_tokens FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  step17_tables text[] := ARRAY['workspace_branding', 'mobile_devices', 'push_tokens'];
BEGIN
  FOREACH tbl IN ARRAY step17_tables LOOP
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
