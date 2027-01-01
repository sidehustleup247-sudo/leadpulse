-- LeadPulse Step 14 of 14: Enterprise & Agency Closure
-- Adds 6 tenant-isolated tables with strict FORCE RLS:
-- local_listings_profiles, seo_audits, user_security_factors, sso_connections,
-- integration_connections, workspace_locale_settings.

CREATE TABLE IF NOT EXISTS lp_v2.local_listings_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL UNIQUE REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  business_name text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  phone text NOT NULL DEFAULT '',
  website text NOT NULL DEFAULT '',
  hours_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  provider text NOT NULL DEFAULT 'manual' CHECK (provider IN ('yext', 'data_axle', 'manual')),
  api_key_encrypted text,
  sync_status text NOT NULL DEFAULT 'manual_pending',
  listings_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lp_v2.seo_audits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  domain text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed')),
  pages_crawled integer NOT NULL DEFAULT 0,
  issues_count integer NOT NULL DEFAULT 0,
  robots_ok boolean NOT NULL DEFAULT false,
  sitemap_ok boolean NOT NULL DEFAULT false,
  issues_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  score_hints_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS seo_audits_ws_idx ON lp_v2.seo_audits (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS lp_v2.user_security_factors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  totp_enabled boolean NOT NULL DEFAULT false,
  totp_secret_encrypted text,
  recovery_codes_hashes_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  passkeys_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  require_2fa_workspace boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_security_factors_ws_user_uniq UNIQUE (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS lp_v2.sso_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL UNIQUE REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  provider text NOT NULL DEFAULT 'native_saml' CHECK (provider IN ('workos', 'native_saml')),
  idp_entity_id text NOT NULL DEFAULT '',
  idp_sso_url text NOT NULL DEFAULT '',
  idp_cert_pem text NOT NULL DEFAULT '',
  scim_token_hash text,
  enforced boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lp_v2.integration_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('slack', 'quickbooks', 'xero')),
  webhook_url_encrypted text,
  credentials_encrypted text,
  events_json jsonb NOT NULL DEFAULT '["new_lead","won_deal","ticket_breach"]'::jsonb,
  enabled boolean NOT NULL DEFAULT false,
  last_status text NOT NULL DEFAULT 'unconfigured',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT integration_connections_ws_prov_uniq UNIQUE (workspace_id, provider)
);

CREATE TABLE IF NOT EXISTS lp_v2.workspace_locale_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL UNIQUE REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  default_locale text NOT NULL DEFAULT 'en' CHECK (default_locale IN ('en', 'hi', 'es', 'ar')),
  rtl_enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.local_listings_profiles,
  lp_v2.seo_audits,
  lp_v2.user_security_factors,
  lp_v2.sso_connections,
  lp_v2.integration_connections,
  lp_v2.workspace_locale_settings
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.local_listings_profiles, lp_v2.seo_audits, lp_v2.user_security_factors, lp_v2.sso_connections, lp_v2.integration_connections, lp_v2.workspace_locale_settings FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.local_listings_profiles, lp_v2.seo_audits, lp_v2.user_security_factors, lp_v2.sso_connections, lp_v2.integration_connections, lp_v2.workspace_locale_settings FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  ent_tables text[] := ARRAY[
    'local_listings_profiles',
    'seo_audits',
    'user_security_factors',
    'sso_connections',
    'integration_connections',
    'workspace_locale_settings'
  ];
BEGIN
  FOREACH tbl IN ARRAY ent_tables LOOP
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
