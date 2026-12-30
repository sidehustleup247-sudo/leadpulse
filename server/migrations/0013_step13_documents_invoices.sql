-- LeadPulse Step 13 of 18 (Phase 6): Document Signing (Embedded Self-Hosted Documenso + pdf-lib),
-- Append-Only Audit Events, Tamper-Evident SHA-256/Certificate, WORM Storage & Stripe Invoicing Bridge
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'doc_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.doc_status AS ENUM ('draft', 'sent', 'viewed', 'partially_signed', 'completed', 'declined', 'voided', 'expired');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'signer_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.signer_status AS ENUM ('pending', 'notified', 'viewed', 'signed', 'declined');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'invoice_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.invoice_status AS ENUM ('draft', 'sent', 'partial', 'paid', 'overdue', 'void');
  END IF;
END
$$;

-- 1. doc_templates
CREATE TABLE IF NOT EXISTS lp_v2.doc_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  category text NOT NULL DEFAULT 'Proposal',
  mode text NOT NULL DEFAULT 'composer' CHECK (mode IN ('composer', 'pdf_upload')),
  composer_json jsonb NOT NULL DEFAULT '{"sections":[],"items":[]}'::jsonb,
  source_pdf_object_key text,
  source_pdf_sha256 text,
  default_signers_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  default_fields_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS doc_templates_ws_idx ON lp_v2.doc_templates (workspace_id) WHERE deleted_at IS NULL;

-- 2. documents
CREATE TABLE IF NOT EXISTS lp_v2.documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  template_id uuid REFERENCES lp_v2.doc_templates(id) ON DELETE SET NULL,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  opportunity_id uuid REFERENCES lp_v2.opportunities(id) ON DELETE SET NULL,
  title text NOT NULL,
  mode text NOT NULL DEFAULT 'composer' CHECK (mode IN ('composer', 'pdf_upload')),
  signing_order text NOT NULL DEFAULT 'sequential' CHECK (signing_order IN ('sequential', 'parallel')),
  status lp_v2.doc_status NOT NULL DEFAULT 'draft',
  composer_json jsonb NOT NULL DEFAULT '{"sections":[]}'::jsonb,
  pricing_json jsonb NOT NULL DEFAULT '{"items":[],"subtotalCents":0,"discountCents":0,"taxCents":0,"totalCents":0,"currency":"USD"}'::jsonb,
  documenso_document_id text,
  documenso_embed_url text,
  original_pdf_object_key text,
  original_pdf_sha256 text,
  final_pdf_object_key text,
  final_pdf_sha256 text,
  certificate_pdf_object_key text,
  pades_seal_info_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_worm_locked boolean NOT NULL DEFAULT false,
  expires_at timestamptz,
  sent_at timestamptz,
  completed_at timestamptz,
  declined_reason text,
  voided_reason text,
  created_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS documents_ws_status_idx ON lp_v2.documents (workspace_id, status, created_at DESC) WHERE deleted_at IS NULL;

-- 3. document_signers (256-bit hashed single-use tokens + optional Email/SMS OTP + ESIGN consent)
CREATE TABLE IF NOT EXISTS lp_v2.document_signers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES lp_v2.documents(id) ON DELETE CASCADE,
  role_name text NOT NULL DEFAULT 'Client',
  full_name text NOT NULL,
  email text NOT NULL,
  phone_e164 text,
  signing_order integer NOT NULL DEFAULT 1 CHECK (signing_order >= 1),
  signing_token_hash text NOT NULL UNIQUE,
  require_otp_channel text NOT NULL DEFAULT 'none' CHECK (require_otp_channel IN ('none', 'email', 'sms')),
  otp_code_hash text,
  otp_expires_at timestamptz,
  otp_verified_at timestamptz,
  otp_method_used text,
  consent_accepted_at timestamptz,
  consent_copy text,
  signer_ip text,
  signer_user_agent text,
  signature_type text CHECK (signature_type IS NULL OR signature_type IN ('draw', 'type', 'upload', 'documenso')),
  signature_data text,
  status lp_v2.signer_status NOT NULL DEFAULT 'pending',
  documenso_recipient_id text,
  documenso_signing_url text,
  signed_at timestamptz,
  declined_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS document_signers_ws_doc_idx ON lp_v2.document_signers (workspace_id, document_id, signing_order);

-- 4. document_fields
CREATE TABLE IF NOT EXISTS lp_v2.document_fields (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES lp_v2.documents(id) ON DELETE CASCADE,
  signer_id uuid NOT NULL REFERENCES lp_v2.document_signers(id) ON DELETE CASCADE,
  field_type text NOT NULL CHECK (field_type IN ('signature', 'initials', 'date_signed', 'full_name', 'email', 'text', 'checkbox', 'dropdown')),
  label text NOT NULL DEFAULT '',
  page_number integer NOT NULL DEFAULT 1 CHECK (page_number >= 1),
  x numeric NOT NULL DEFAULT 40,
  y numeric NOT NULL DEFAULT 120,
  width numeric NOT NULL DEFAULT 180,
  height numeric NOT NULL DEFAULT 42,
  required boolean NOT NULL DEFAULT true,
  options_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  value text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS document_fields_ws_doc_idx ON lp_v2.document_fields (workspace_id, document_id);

-- 5. document_events (STRICTLY APPEND-ONLY immutable audit trail!)
CREATE TABLE IF NOT EXISTS lp_v2.document_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES lp_v2.documents(id) ON DELETE CASCADE,
  signer_id uuid REFERENCES lp_v2.document_signers(id) ON DELETE SET NULL,
  event_type text NOT NULL,
  actor_email text NOT NULL DEFAULT '',
  ip_address text,
  user_agent text,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS document_events_ws_doc_idx ON lp_v2.document_events (workspace_id, document_id, occurred_at ASC);

CREATE OR REPLACE FUNCTION lp_v2.prevent_document_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'lp_v2.document_events rows are strictly append-only';
END;
$$;

DROP TRIGGER IF EXISTS document_events_immutable_trg ON lp_v2.document_events;
CREATE TRIGGER document_events_immutable_trg
  BEFORE UPDATE OR DELETE ON lp_v2.document_events
  FOR EACH ROW
  EXECUTE FUNCTION lp_v2.prevent_document_event_mutation();

-- 6. invoices
CREATE TABLE IF NOT EXISTS lp_v2.invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  document_id uuid REFERENCES lp_v2.documents(id) ON DELETE SET NULL,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  opportunity_id uuid REFERENCES lp_v2.opportunities(id) ON DELETE SET NULL,
  invoice_number text NOT NULL,
  status lp_v2.invoice_status NOT NULL DEFAULT 'draft',
  currency text NOT NULL DEFAULT 'USD',
  subtotal_cents integer NOT NULL DEFAULT 0,
  discount_cents integer NOT NULL DEFAULT 0,
  tax_cents integer NOT NULL DEFAULT 0,
  deposit_cents integer NOT NULL DEFAULT 0,
  total_cents integer NOT NULL DEFAULT 0,
  amount_paid_cents integer NOT NULL DEFAULT 0,
  is_recurring boolean NOT NULL DEFAULT false,
  billing_interval text CHECK (billing_interval IS NULL OR billing_interval IN ('month', 'quarter', 'year')),
  due_date date,
  stripe_payment_link_url text,
  stripe_payment_intent_id text,
  receipt_pdf_object_key text,
  receipt_pdf_sha256 text,
  last_reminder_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT invoices_ws_num_uniq UNIQUE (workspace_id, invoice_number)
);
CREATE INDEX IF NOT EXISTS invoices_ws_status_idx ON lp_v2.invoices (workspace_id, status, due_date);

-- 7. invoice_items
CREATE TABLE IF NOT EXISTS lp_v2.invoice_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL REFERENCES lp_v2.invoices(id) ON DELETE CASCADE,
  description text NOT NULL,
  quantity numeric NOT NULL DEFAULT 1,
  unit_price_cents integer NOT NULL DEFAULT 0,
  is_optional_addon boolean NOT NULL DEFAULT false,
  selected boolean NOT NULL DEFAULT true,
  tax_rate_percent numeric NOT NULL DEFAULT 0,
  line_total_cents integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- 8. payments
CREATE TABLE IF NOT EXISTS lp_v2.payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL REFERENCES lp_v2.invoices(id) ON DELETE CASCADE,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  currency text NOT NULL DEFAULT 'USD',
  payment_type text NOT NULL DEFAULT 'full' CHECK (payment_type IN ('deposit', 'full', 'retainer', 'partial')),
  method text NOT NULL DEFAULT 'stripe',
  stripe_payment_intent_id text,
  status text NOT NULL DEFAULT 'succeeded' CHECK (status IN ('pending', 'succeeded', 'refunded', 'failed')),
  receipt_number text NOT NULL DEFAULT '',
  paid_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.doc_templates,
  lp_v2.documents,
  lp_v2.document_signers,
  lp_v2.document_fields,
  lp_v2.document_events,
  lp_v2.invoices,
  lp_v2.invoice_items,
  lp_v2.payments
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.doc_templates, lp_v2.documents, lp_v2.document_signers, lp_v2.document_fields, lp_v2.document_events, lp_v2.invoices, lp_v2.invoice_items, lp_v2.payments FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.doc_templates, lp_v2.documents, lp_v2.document_signers, lp_v2.document_fields, lp_v2.document_events, lp_v2.invoices, lp_v2.invoice_items, lp_v2.payments FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  step13_tables text[] := ARRAY['doc_templates', 'documents', 'document_signers', 'document_fields', 'document_events', 'invoices', 'invoice_items', 'payments'];
BEGIN
  FOREACH tbl IN ARRAY step13_tables LOOP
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
