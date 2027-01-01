-- LeadPulse Step 3 of 14: Meta WhatsApp Business Cloud API
-- Adds 'whatsapp' channel, contact dnd_whatsapp flag, and 3 tenant-isolated tables with strict FORCE RLS.

ALTER TYPE lp_v2.msg_channel ADD VALUE IF NOT EXISTS 'whatsapp';

ALTER TABLE lp_v2.contacts
  ADD COLUMN IF NOT EXISTS dnd_whatsapp boolean NOT NULL DEFAULT false;

-- 1. whatsapp_accounts (encrypted Meta Cloud API tokens, phone_number_id, waba_id, verify_token)
CREATE TABLE IF NOT EXISTS lp_v2.whatsapp_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  display_name text NOT NULL DEFAULT 'WhatsApp Business',
  phone_number_id text NOT NULL UNIQUE,
  waba_id text NOT NULL DEFAULT '',
  display_phone_number text NOT NULL DEFAULT '',
  verify_token text NOT NULL,
  access_token_encrypted text,
  app_secret_encrypted text,
  status text NOT NULL DEFAULT 'unconfigured' CHECK (status IN ('connected', 'unconfigured', 'error')),
  last_synced_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wa_accounts_ws_idx ON lp_v2.whatsapp_accounts (workspace_id);

-- 2. whatsapp_templates (synced Meta-approved templates + language + status)
CREATE TABLE IF NOT EXISTS lp_v2.whatsapp_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES lp_v2.whatsapp_accounts(id) ON DELETE CASCADE,
  meta_template_id text NOT NULL DEFAULT '',
  name text NOT NULL,
  language text NOT NULL DEFAULT 'en_US',
  category text NOT NULL DEFAULT 'UTILITY',
  status text NOT NULL DEFAULT 'PENDING',
  body_text text NOT NULL DEFAULT '',
  components_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT wa_templates_ws_acct_name_lang_uniq UNIQUE (workspace_id, account_id, name, language)
);
CREATE INDEX IF NOT EXISTS wa_templates_ws_status_idx ON lp_v2.whatsapp_templates (workspace_id, status);

-- 3. whatsapp_consent_logs (opt-in / opt-out audit trail)
CREATE TABLE IF NOT EXISTS lp_v2.whatsapp_consent_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  phone_e164 text NOT NULL DEFAULT '',
  action text NOT NULL CHECK (action IN ('opt_in', 'opt_out')),
  keyword text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT 'webhook' CHECK (source IN ('webhook', 'manual', 'api')),
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS wa_consent_ws_contact_idx ON lp_v2.whatsapp_consent_logs (workspace_id, contact_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.whatsapp_accounts,
  lp_v2.whatsapp_templates,
  lp_v2.whatsapp_consent_logs
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.whatsapp_accounts, lp_v2.whatsapp_templates, lp_v2.whatsapp_consent_logs FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.whatsapp_accounts, lp_v2.whatsapp_templates, lp_v2.whatsapp_consent_logs FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  wa_tables text[] := ARRAY[
    'whatsapp_accounts',
    'whatsapp_templates',
    'whatsapp_consent_logs'
  ];
BEGIN
  FOREACH tbl IN ARRAY wa_tables LOOP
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
