-- LeadPulse Step 11 of 14: Multi-Product E-Commerce Storefront
-- Adds 8 tenant-isolated tables with strict FORCE RLS.

CREATE TABLE IF NOT EXISTS lp_v2.store_collections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  site_id uuid REFERENCES lp_v2.sites(id) ON DELETE SET NULL,
  name text NOT NULL,
  slug text NOT NULL,
  description text NOT NULL DEFAULT '',
  image_url text NOT NULL DEFAULT '',
  position integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT store_collections_ws_slug_uniq UNIQUE (workspace_id, slug)
);

CREATE TABLE IF NOT EXISTS lp_v2.store_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  site_id uuid REFERENCES lp_v2.sites(id) ON DELETE SET NULL,
  product_id uuid REFERENCES lp_v2.products(id) ON DELETE SET NULL,
  collection_id uuid REFERENCES lp_v2.store_collections(id) ON DELETE SET NULL,
  title text NOT NULL,
  slug text NOT NULL,
  sku text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  images_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  item_type text NOT NULL DEFAULT 'physical' CHECK (item_type IN ('physical', 'digital')),
  price_cents integer NOT NULL CHECK (price_cents >= 0),
  compare_at_price_cents integer CHECK (compare_at_price_cents IS NULL OR compare_at_price_cents >= 0),
  currency text NOT NULL DEFAULT 'USD',
  weight_grams integer NOT NULL DEFAULT 0 CHECK (weight_grams >= 0),
  taxable boolean NOT NULL DEFAULT true,
  requires_shipping boolean NOT NULL DEFAULT true,
  stock_qty integer NOT NULL DEFAULT 0 CHECK (stock_qty >= 0),
  track_inventory boolean NOT NULL DEFAULT true,
  digital_download_url text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'archived')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT store_items_ws_slug_uniq UNIQUE (workspace_id, slug)
);
CREATE INDEX IF NOT EXISTS store_items_ws_status_idx ON lp_v2.store_items (workspace_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS lp_v2.store_variants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  store_item_id uuid NOT NULL REFERENCES lp_v2.store_items(id) ON DELETE CASCADE,
  sku text NOT NULL DEFAULT '',
  title text NOT NULL,
  options_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  price_override_cents integer CHECK (price_override_cents IS NULL OR price_override_cents >= 0),
  stock_qty integer NOT NULL DEFAULT 0 CHECK (stock_qty >= 0),
  track_inventory boolean NOT NULL DEFAULT true,
  weight_grams_override integer CHECK (weight_grams_override IS NULL OR weight_grams_override >= 0),
  position integer NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS store_variants_item_idx ON lp_v2.store_variants (store_item_id, position);

CREATE TABLE IF NOT EXISTS lp_v2.carts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  site_id uuid REFERENCES lp_v2.sites(id) ON DELETE SET NULL,
  cart_token text NOT NULL UNIQUE,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  customer_email text NOT NULL DEFAULT '',
  customer_name text NOT NULL DEFAULT '',
  shipping_address_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  coupon_code text NOT NULL DEFAULT '',
  currency text NOT NULL DEFAULT 'USD',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'converted', 'abandoned', 'expired')),
  abandoned_at timestamptz,
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  converted_order_id uuid REFERENCES lp_v2.orders(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS carts_ws_status_activity_idx ON lp_v2.carts (workspace_id, status, last_activity_at);

CREATE TABLE IF NOT EXISTS lp_v2.cart_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  cart_id uuid NOT NULL REFERENCES lp_v2.carts(id) ON DELETE CASCADE,
  store_item_id uuid NOT NULL REFERENCES lp_v2.store_items(id) ON DELETE CASCADE,
  variant_id uuid REFERENCES lp_v2.store_variants(id) ON DELETE SET NULL,
  quantity integer NOT NULL DEFAULT 1 CHECK (quantity > 0 AND quantity <= 999),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cart_items_cart_idx ON lp_v2.cart_items (cart_id);

CREATE TABLE IF NOT EXISTS lp_v2.shipping_zones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  countries_json jsonb NOT NULL DEFAULT '["*"]'::jsonb,
  is_default boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lp_v2.shipping_rates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  zone_id uuid NOT NULL REFERENCES lp_v2.shipping_zones(id) ON DELETE CASCADE,
  name text NOT NULL,
  rate_type text NOT NULL DEFAULT 'flat' CHECK (rate_type IN ('flat', 'free_over', 'weight_based')),
  flat_amount_cents integer NOT NULL DEFAULT 0 CHECK (flat_amount_cents >= 0),
  free_over_cents integer CHECK (free_over_cents IS NULL OR free_over_cents >= 0),
  weight_brackets_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  per_kg_amount_cents integer NOT NULL DEFAULT 0 CHECK (per_kg_amount_cents >= 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS lp_v2.fulfillments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  order_id uuid NOT NULL REFERENCES lp_v2.orders(id) ON DELETE CASCADE,
  order_number text NOT NULL DEFAULT '',
  carrier text NOT NULL DEFAULT '',
  tracking_number text NOT NULL DEFAULT '',
  tracking_url text NOT NULL DEFAULT '',
  items_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'packed', 'shipped', 'delivered', 'cancelled')),
  notes text NOT NULL DEFAULT '',
  shipped_at timestamptz,
  delivered_at timestamptz,
  notified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fulfillments_ws_order_idx ON lp_v2.fulfillments (workspace_id, order_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.store_collections,
  lp_v2.store_items,
  lp_v2.store_variants,
  lp_v2.carts,
  lp_v2.cart_items,
  lp_v2.shipping_zones,
  lp_v2.shipping_rates,
  lp_v2.fulfillments
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON
      lp_v2.store_collections,
      lp_v2.store_items,
      lp_v2.store_variants,
      lp_v2.carts,
      lp_v2.cart_items,
      lp_v2.shipping_zones,
      lp_v2.shipping_rates,
      lp_v2.fulfillments
    FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON
      lp_v2.store_collections,
      lp_v2.store_items,
      lp_v2.store_variants,
      lp_v2.carts,
      lp_v2.cart_items,
      lp_v2.shipping_zones,
      lp_v2.shipping_rates,
      lp_v2.fulfillments
    FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  store_tables text[] := ARRAY[
    'store_collections',
    'store_items',
    'store_variants',
    'carts',
    'cart_items',
    'shipping_zones',
    'shipping_rates',
    'fulfillments'
  ];
BEGIN
  FOREACH tbl IN ARRAY store_tables LOOP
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
