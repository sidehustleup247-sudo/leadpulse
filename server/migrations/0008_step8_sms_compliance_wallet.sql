-- LeadPulse Step 8 of 18 (Phase 3C): 2-Way SMS/MMS Marketing, Carrier/Legal Compliance,
-- A2P 10DLC & TRAI DLT, Consent Proof, Keyword Auto-Replies & Append-Only Prepaid Wallet
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'sms_number_type' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.sms_number_type AS ENUM ('local', 'toll_free');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'a2p_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.a2p_status AS ENUM ('draft', 'brand_pending', 'brand_approved', 'campaign_pending', 'approved', 'rejected');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'ledger_entry_type' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.ledger_entry_type AS ENUM ('credit', 'debit', 'refund');
  END IF;
END
$$;

-- 1. sms_numbers
CREATE TABLE IF NOT EXISTS lp_v2.sms_numbers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  phone_e164 text NOT NULL UNIQUE,
  number_type lp_v2.sms_number_type NOT NULL DEFAULT 'local',
  friendly_name text NOT NULL DEFAULT '',
  provider text NOT NULL DEFAULT 'dev_sink',
  provider_sid text,
  capabilities_json jsonb NOT NULL DEFAULT '{"sms":true,"mms":true,"voice":false}'::jsonb,
  monthly_cost_micros integer NOT NULL DEFAULT 1150000 CHECK (monthly_cost_micros >= 0),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS sms_numbers_ws_idx ON lp_v2.sms_numbers (workspace_id) WHERE deleted_at IS NULL;

-- 2. a2p_registrations (US A2P 10DLC + optional India TRAI DLT)
CREATE TABLE IF NOT EXISTS lp_v2.a2p_registrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  region text NOT NULL DEFAULT 'US' CHECK (region IN ('US', 'IN', 'OTHER')),
  brand_name text NOT NULL,
  ein_or_entity_id text NOT NULL DEFAULT '',
  campaign_use_case text NOT NULL DEFAULT 'CUSTOMER_CARE',
  sample_messages_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  opt_in_description text NOT NULL DEFAULT '',
  opt_in_cta_url text NOT NULL DEFAULT '',
  status lp_v2.a2p_status NOT NULL DEFAULT 'draft',
  tcr_brand_id text,
  tcr_campaign_id text,
  dlt_entity_id text,
  dlt_header_id text,
  dlt_template_id text,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS a2p_registrations_ws_idx ON lp_v2.a2p_registrations (workspace_id);

-- 3. sms_keywords
CREATE TABLE IF NOT EXISTS lp_v2.sms_keywords (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  keyword text NOT NULL,
  action text NOT NULL CHECK (action IN ('opt_out', 'opt_in', 'help', 'auto_reply')),
  reply_body text NOT NULL,
  is_system boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS sms_keywords_ws_kw_uniq ON lp_v2.sms_keywords (workspace_id, lower(keyword));

-- 4. consent_records (immutable proof of TCPA/CTIA opt-in/opt-out)
CREATE TABLE IF NOT EXISTS lp_v2.consent_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  phone_e164 text NOT NULL,
  channel text NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms', 'mms', 'voice')),
  consent_status text NOT NULL CHECK (consent_status IN ('granted', 'revoked')),
  consent_source text NOT NULL DEFAULT '',
  consent_ip text,
  opt_in_copy text NOT NULL DEFAULT '',
  consented_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS consent_records_ws_phone_idx ON lp_v2.consent_records (workspace_id, phone_e164, created_at DESC);

-- 5. usage_ledger (APPEND-ONLY prepaid wallet — never UPDATE or DELETE!)
CREATE TABLE IF NOT EXISTS lp_v2.usage_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  entry_type lp_v2.ledger_entry_type NOT NULL,
  amount_micros integer NOT NULL CHECK (amount_micros > 0),
  balance_after_micros integer NOT NULL CHECK (balance_after_micros >= 0),
  unit text NOT NULL DEFAULT 'sms_segment',
  units_count integer NOT NULL DEFAULT 1 CHECK (units_count >= 1),
  reference_id text,
  idempotency_key text,
  description text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_ledger_ws_created_idx ON lp_v2.usage_ledger (workspace_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS usage_ledger_ws_idem_uniq ON lp_v2.usage_ledger (workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE OR REPLACE FUNCTION lp_v2.prevent_usage_ledger_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = lp_v2, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'usage_ledger rows are append-only; insert a refund or credit row instead.';
END;
$$;

DROP TRIGGER IF EXISTS usage_ledger_immutable_trg ON lp_v2.usage_ledger;
CREATE TRIGGER usage_ledger_immutable_trg
BEFORE UPDATE OR DELETE ON lp_v2.usage_ledger
FOR EACH ROW EXECUTE FUNCTION lp_v2.prevent_usage_ledger_mutation();

GRANT SELECT, INSERT, UPDATE, DELETE ON lp_v2.sms_numbers, lp_v2.a2p_registrations, lp_v2.sms_keywords TO leadpulse_app;
GRANT SELECT, INSERT ON lp_v2.consent_records, lp_v2.usage_ledger TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.sms_numbers, lp_v2.a2p_registrations, lp_v2.sms_keywords, lp_v2.consent_records, lp_v2.usage_ledger FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.sms_numbers, lp_v2.a2p_registrations, lp_v2.sms_keywords, lp_v2.consent_records, lp_v2.usage_ledger FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  rw_tables text[] := ARRAY['sms_numbers', 'a2p_registrations', 'sms_keywords'];
  ao_tables text[] := ARRAY['consent_records', 'usage_ledger'];
BEGIN
  FOREACH tbl IN ARRAY rw_tables LOOP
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

  FOREACH tbl IN ARRAY ao_tables LOOP
    EXECUTE format('ALTER TABLE lp_v2.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE lp_v2.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_select ON lp_v2.%I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_insert ON lp_v2.%I', tbl, tbl);
    EXECUTE format('CREATE POLICY %I_tenant_select ON lp_v2.%I FOR SELECT TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))', tbl, tbl);
    EXECUTE format('CREATE POLICY %I_tenant_insert ON lp_v2.%I FOR INSERT TO leadpulse_app WITH CHECK (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))', tbl, tbl);
  END LOOP;
END
$$;
