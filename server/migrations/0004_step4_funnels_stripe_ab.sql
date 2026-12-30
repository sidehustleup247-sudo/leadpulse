-- LeadPulse Step 4 of 18 (Phase 2B): Unlimited Multi-Step Sales Funnels, Stripe Connect Checkout,
-- Template Library, Order Bumps, 1-Click Upsells (OTO), Webhooks & A/B Split Testing
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'product_type' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.product_type AS ENUM ('main', 'order_bump', 'upsell', 'downsell');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'billing_interval' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.billing_interval AS ENUM ('one_time', 'month', 'year');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'tax_behavior' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.tax_behavior AS ENUM ('exclusive', 'inclusive', 'unspecified');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'discount_type' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.discount_type AS ENUM ('percent', 'fixed');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'funnel_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.funnel_status AS ENUM ('draft', 'published');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'funnel_step_type' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.funnel_step_type AS ENUM ('opt_in', 'sales_vsl', 'quiz_form', 'order_form', 'order_bump', 'upsell_oto', 'downsell', 'thank_you');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'ab_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.ab_status AS ENUM ('running', 'paused', 'completed');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'order_kind' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.order_kind AS ENUM ('initial', 'upsell', 'downsell');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'order_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.order_status AS ENUM ('pending', 'paid', 'refunded', 'failed');
  END IF;
END
$$;

-- 1. stripe_accounts (workspace-owned Stripe Connect OAuth tokens encrypted with AES-256-GCM)
CREATE TABLE IF NOT EXISTS lp_v2.stripe_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL UNIQUE REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  stripe_account_id text NOT NULL,
  access_token_encrypted text,
  refresh_token_encrypted text,
  publishable_key text NOT NULL DEFAULT '',
  scope text NOT NULL DEFAULT 'read_write',
  charges_enabled boolean NOT NULL DEFAULT false,
  payouts_enabled boolean NOT NULL DEFAULT false,
  livemode boolean NOT NULL DEFAULT false,
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS stripe_accounts_acct_idx ON lp_v2.stripe_accounts (stripe_account_id);

-- 2. products
CREATE TABLE IF NOT EXISTS lp_v2.products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  product_type lp_v2.product_type NOT NULL DEFAULT 'main',
  active boolean NOT NULL DEFAULT true,
  stripe_product_id text,
  tax_code text NOT NULL DEFAULT 'txcd_10000000',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS products_ws_idx ON lp_v2.products (workspace_id) WHERE deleted_at IS NULL;

-- 3. prices
CREATE TABLE IF NOT EXISTS lp_v2.prices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES lp_v2.products(id) ON DELETE CASCADE,
  unit_amount_cents integer NOT NULL CHECK (unit_amount_cents >= 0),
  currency text NOT NULL DEFAULT 'USD',
  billing_interval lp_v2.billing_interval NOT NULL DEFAULT 'one_time',
  trial_days integer NOT NULL DEFAULT 0 CHECK (trial_days >= 0),
  tax_behavior lp_v2.tax_behavior NOT NULL DEFAULT 'exclusive',
  stripe_price_id text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS prices_ws_product_idx ON lp_v2.prices (workspace_id, product_id);

-- 4. coupons
CREATE TABLE IF NOT EXISTS lp_v2.coupons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  code text NOT NULL,
  discount_type lp_v2.discount_type NOT NULL DEFAULT 'percent',
  percent_off integer CHECK (percent_off IS NULL OR (percent_off >= 1 AND percent_off <= 100)),
  amount_off_cents integer CHECK (amount_off_cents IS NULL OR amount_off_cents >= 0),
  currency text NOT NULL DEFAULT 'USD',
  max_redemptions integer,
  redeemed_count integer NOT NULL DEFAULT 0,
  expires_at timestamptz,
  active boolean NOT NULL DEFAULT true,
  stripe_coupon_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS coupons_ws_code_uniq ON lp_v2.coupons (workspace_id, lower(code));

-- 5. funnels (also serves searchable Template Library when is_template = true)
CREATE TABLE IF NOT EXISTS lp_v2.funnels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  slug text NOT NULL,
  name text NOT NULL,
  category text NOT NULL DEFAULT 'General',
  description text NOT NULL DEFAULT '',
  accent_color text NOT NULL DEFAULT '#2563eb',
  status lp_v2.funnel_status NOT NULL DEFAULT 'draft',
  is_template boolean NOT NULL DEFAULT false,
  template_tags_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  stripe_tax_enabled boolean NOT NULL DEFAULT false,
  legacy_preset_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS funnels_active_slug_uniq ON lp_v2.funnels (lower(slug)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS funnels_ws_idx ON lp_v2.funnels (workspace_id, is_template, created_at DESC) WHERE deleted_at IS NULL;

-- 6. funnel_steps (shared JSON AST page_ast_json reused in Step 5 Website Builder)
CREATE TABLE IF NOT EXISTS lp_v2.funnel_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  funnel_id uuid NOT NULL REFERENCES lp_v2.funnels(id) ON DELETE CASCADE,
  slug text NOT NULL,
  name text NOT NULL,
  step_type lp_v2.funnel_step_type NOT NULL DEFAULT 'opt_in',
  position integer NOT NULL DEFAULT 0,
  page_ast_json jsonb NOT NULL DEFAULT '{"version":1,"nodes":[]}'::jsonb,
  form_id uuid REFERENCES lp_v2.forms(id) ON DELETE SET NULL,
  main_product_id uuid REFERENCES lp_v2.products(id) ON DELETE SET NULL,
  main_price_id uuid REFERENCES lp_v2.prices(id) ON DELETE SET NULL,
  bump_product_id uuid REFERENCES lp_v2.products(id) ON DELETE SET NULL,
  bump_price_id uuid REFERENCES lp_v2.prices(id) ON DELETE SET NULL,
  next_step_id uuid,
  accept_step_id uuid,
  decline_step_id uuid,
  views_count integer NOT NULL DEFAULT 0,
  conversions_count integer NOT NULL DEFAULT 0,
  revenue_cents integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT funnel_steps_funnel_slug_uniq UNIQUE (funnel_id, slug)
);
CREATE INDEX IF NOT EXISTS funnel_steps_ws_funnel_pos_idx ON lp_v2.funnel_steps (workspace_id, funnel_id, position) WHERE deleted_at IS NULL;

-- 7. ab_experiments
CREATE TABLE IF NOT EXISTS lp_v2.ab_experiments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  funnel_id uuid NOT NULL REFERENCES lp_v2.funnels(id) ON DELETE CASCADE,
  funnel_step_id uuid NOT NULL REFERENCES lp_v2.funnel_steps(id) ON DELETE CASCADE,
  name text NOT NULL,
  status lp_v2.ab_status NOT NULL DEFAULT 'running',
  winner_variant_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ab_experiments_ws_step_idx ON lp_v2.ab_experiments (workspace_id, funnel_step_id);

-- 8. ab_variants
CREATE TABLE IF NOT EXISTS lp_v2.ab_variants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  experiment_id uuid NOT NULL REFERENCES lp_v2.ab_experiments(id) ON DELETE CASCADE,
  name text NOT NULL,
  weight integer NOT NULL DEFAULT 50 CHECK (weight >= 1 AND weight <= 1000),
  page_ast_json jsonb NOT NULL DEFAULT '{"version":1,"nodes":[]}'::jsonb,
  is_control boolean NOT NULL DEFAULT false,
  impressions_count integer NOT NULL DEFAULT 0,
  conversions_count integer NOT NULL DEFAULT 0,
  revenue_cents integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ab_variants_ws_exp_idx ON lp_v2.ab_variants (workspace_id, experiment_id);

-- 9. orders
CREATE TABLE IF NOT EXISTS lp_v2.orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  funnel_id uuid REFERENCES lp_v2.funnels(id) ON DELETE SET NULL,
  funnel_step_id uuid REFERENCES lp_v2.funnel_steps(id) ON DELETE SET NULL,
  ab_variant_id uuid REFERENCES lp_v2.ab_variants(id) ON DELETE SET NULL,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  opportunity_id uuid REFERENCES lp_v2.opportunities(id) ON DELETE SET NULL,
  parent_order_id uuid,
  coupon_id uuid REFERENCES lp_v2.coupons(id) ON DELETE SET NULL,
  order_kind lp_v2.order_kind NOT NULL DEFAULT 'initial',
  status lp_v2.order_status NOT NULL DEFAULT 'pending',
  subtotal_cents integer NOT NULL DEFAULT 0 CHECK (subtotal_cents >= 0),
  discount_cents integer NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  tax_cents integer NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  total_cents integer NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  currency text NOT NULL DEFAULT 'USD',
  stripe_customer_id text,
  stripe_payment_method_id text,
  stripe_payment_intent_id text,
  stripe_subscription_id text,
  stripe_last_event_id text,
  processed_event_ids_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  idempotency_key text,
  hidden_fields_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  refunded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_ws_created_idx ON lp_v2.orders (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_contact_idx ON lp_v2.orders (contact_id) WHERE contact_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS orders_pi_uniq ON lp_v2.orders (stripe_payment_intent_id) WHERE stripe_payment_intent_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS orders_ws_idem_uniq ON lp_v2.orders (workspace_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- 10. order_items
CREATE TABLE IF NOT EXISTS lp_v2.order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  order_id uuid NOT NULL REFERENCES lp_v2.orders(id) ON DELETE CASCADE,
  product_id uuid REFERENCES lp_v2.products(id) ON DELETE SET NULL,
  price_id uuid REFERENCES lp_v2.prices(id) ON DELETE SET NULL,
  item_role lp_v2.product_type NOT NULL DEFAULT 'main',
  description text NOT NULL,
  quantity integer NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  unit_amount_cents integer NOT NULL CHECK (unit_amount_cents >= 0),
  total_cents integer NOT NULL CHECK (total_cents >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_items_ws_order_idx ON lp_v2.order_items (workspace_id, order_id);

-- Grants strictly for leadpulse_app in lp_v2 ONLY
GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.stripe_accounts,
  lp_v2.products,
  lp_v2.prices,
  lp_v2.coupons,
  lp_v2.funnels,
  lp_v2.funnel_steps,
  lp_v2.ab_experiments,
  lp_v2.ab_variants,
  lp_v2.orders,
  lp_v2.order_items
TO leadpulse_app;

-- Keep Supabase API roles locked out of lp_v2
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.stripe_accounts, lp_v2.products, lp_v2.prices, lp_v2.coupons, lp_v2.funnels, lp_v2.funnel_steps, lp_v2.ab_experiments, lp_v2.ab_variants, lp_v2.orders, lp_v2.order_items FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.stripe_accounts, lp_v2.products, lp_v2.prices, lp_v2.coupons, lp_v2.funnels, lp_v2.funnel_steps, lp_v2.ab_experiments, lp_v2.ab_variants, lp_v2.orders, lp_v2.order_items FROM authenticated;
  END IF;
END
$$;

-- Enable & FORCE RLS + strict tenant isolation policies on all 10 Step 4 tables
DO $$
DECLARE
  tbl text;
  step4_tables text[] := ARRAY[
    'stripe_accounts',
    'products',
    'prices',
    'coupons',
    'funnels',
    'funnel_steps',
    'ab_experiments',
    'ab_variants',
    'orders',
    'order_items'
  ];
BEGIN
  FOREACH tbl IN ARRAY step4_tables LOOP
    EXECUTE format('ALTER TABLE lp_v2.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE lp_v2.%I FORCE ROW LEVEL SECURITY', tbl);

    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_select ON lp_v2.%I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_insert ON lp_v2.%I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_update ON lp_v2.%I', tbl, tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I_tenant_delete ON lp_v2.%I', tbl, tbl);

    EXECUTE format(
      'CREATE POLICY %I_tenant_select ON lp_v2.%I FOR SELECT TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))',
      tbl, tbl
    );
    EXECUTE format(
      'CREATE POLICY %I_tenant_insert ON lp_v2.%I FOR INSERT TO leadpulse_app WITH CHECK (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))',
      tbl, tbl
    );
    EXECUTE format(
      'CREATE POLICY %I_tenant_update ON lp_v2.%I FOR UPDATE TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id)) WITH CHECK (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))',
      tbl, tbl
    );
    EXECUTE format(
      'CREATE POLICY %I_tenant_delete ON lp_v2.%I FOR DELETE TO leadpulse_app USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id))',
      tbl, tbl
    );
  END LOOP;
END
$$;
