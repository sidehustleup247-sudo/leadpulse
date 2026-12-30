-- LeadPulse Step 5 of 18 (Phase 2C): Websites & Blog Builder, Visual JSON AST,
-- Immutable page_versions, Global Brand Boards, Global Sections, SEO, 301 Redirects & Custom Domains
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'page_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.page_status AS ENUM ('draft', 'published');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'blog_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.blog_status AS ENUM ('draft', 'scheduled', 'published');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'domain_provider' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.domain_provider AS ENUM ('manual', 'vercel', 'cloudflare');
  END IF;
END
$$;

-- 1. brand_boards (workspace-level global brand kit inherited dynamically by sites & pages)
CREATE TABLE IF NOT EXISTS lp_v2.brand_boards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL UNIQUE REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL DEFAULT 'Default Brand',
  primary_color text NOT NULL DEFAULT '#2563eb',
  secondary_color text NOT NULL DEFAULT '#0f172a',
  accent_color text NOT NULL DEFAULT '#7c3aed',
  background_color text NOT NULL DEFAULT '#f8fafc',
  surface_color text NOT NULL DEFAULT '#ffffff',
  text_color text NOT NULL DEFAULT '#0f172a',
  muted_color text NOT NULL DEFAULT '#475569',
  heading_font text NOT NULL DEFAULT 'Inter',
  body_font text NOT NULL DEFAULT 'Inter',
  logo_url text NOT NULL DEFAULT '',
  favicon_url text NOT NULL DEFAULT '',
  button_radius_px integer NOT NULL DEFAULT 10 CHECK (button_radius_px >= 0 AND button_radius_px <= 999),
  button_style text NOT NULL DEFAULT 'solid' CHECK (button_style IN ('solid', 'outline')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 2. global_sections (reusable header/footer/banner JSON AST blocks across pages)
CREATE TABLE IF NOT EXISTS lp_v2.global_sections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  section_type text NOT NULL DEFAULT 'custom' CHECK (section_type IN ('header', 'footer', 'banner', 'custom')),
  ast_json jsonb NOT NULL DEFAULT '{"version":1,"nodes":[]}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS global_sections_ws_idx ON lp_v2.global_sections (workspace_id, section_type) WHERE deleted_at IS NULL;

-- 3. sites
CREATE TABLE IF NOT EXISTS lp_v2.sites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  slug text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  status lp_v2.page_status NOT NULL DEFAULT 'draft',
  brand_board_id uuid REFERENCES lp_v2.brand_boards(id) ON DELETE SET NULL,
  default_header_section_id uuid REFERENCES lp_v2.global_sections(id) ON DELETE SET NULL,
  default_footer_section_id uuid REFERENCES lp_v2.global_sections(id) ON DELETE SET NULL,
  seo_title text NOT NULL DEFAULT '',
  seo_description text NOT NULL DEFAULT '',
  og_image_url text NOT NULL DEFAULT '',
  robots_txt text NOT NULL DEFAULT E'User-agent: *\nAllow: /\n',
  rss_enabled boolean NOT NULL DEFAULT true,
  sitemap_enabled boolean NOT NULL DEFAULT true,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS sites_active_slug_uniq ON lp_v2.sites (lower(slug)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS sites_ws_idx ON lp_v2.sites (workspace_id, created_at DESC) WHERE deleted_at IS NULL;

-- 4. pages
CREATE TABLE IF NOT EXISTS lp_v2.pages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  site_id uuid NOT NULL REFERENCES lp_v2.sites(id) ON DELETE CASCADE,
  slug text NOT NULL,
  title text NOT NULL,
  is_homepage boolean NOT NULL DEFAULT false,
  status lp_v2.page_status NOT NULL DEFAULT 'draft',
  draft_ast_json jsonb NOT NULL DEFAULT '{"version":1,"nodes":[]}'::jsonb,
  published_version_id uuid,
  seo_title text NOT NULL DEFAULT '',
  seo_description text NOT NULL DEFAULT '',
  canonical_url text NOT NULL DEFAULT '',
  og_image_url text NOT NULL DEFAULT '',
  noindex boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS pages_site_slug_uniq ON lp_v2.pages (site_id, lower(slug)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS pages_ws_site_idx ON lp_v2.pages (workspace_id, site_id) WHERE deleted_at IS NULL;

-- 5. page_versions (IMMUTABLE published snapshots for 1-click rollback)
CREATE TABLE IF NOT EXISTS lp_v2.page_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  page_id uuid NOT NULL REFERENCES lp_v2.pages(id) ON DELETE CASCADE,
  version_number integer NOT NULL CHECK (version_number >= 1),
  ast_snapshot_json jsonb NOT NULL DEFAULT '{"version":1,"nodes":[]}'::jsonb,
  brand_snapshot_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  seo_snapshot_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  change_note text NOT NULL DEFAULT '',
  published_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT page_versions_page_ver_uniq UNIQUE (page_id, version_number)
);
CREATE INDEX IF NOT EXISTS page_versions_ws_page_idx ON lp_v2.page_versions (workspace_id, page_id, version_number DESC);

-- Prevent mutation/deletion of published page_versions (same immutability discipline as activities)
CREATE OR REPLACE FUNCTION lp_v2.prevent_page_version_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = lp_v2, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'page_versions rows are immutable snapshots; publish a new version to roll back instead.';
END;
$$;

DROP TRIGGER IF EXISTS page_versions_immutable_trg ON lp_v2.page_versions;
CREATE TRIGGER page_versions_immutable_trg
BEFORE UPDATE OR DELETE ON lp_v2.page_versions
FOR EACH ROW EXECUTE FUNCTION lp_v2.prevent_page_version_mutation();

-- 6. blog_posts
CREATE TABLE IF NOT EXISTS lp_v2.blog_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  site_id uuid NOT NULL REFERENCES lp_v2.sites(id) ON DELETE CASCADE,
  slug text NOT NULL,
  title text NOT NULL,
  excerpt text NOT NULL DEFAULT '',
  content_ast_json jsonb NOT NULL DEFAULT '{"version":1,"nodes":[]}'::jsonb,
  cover_image_url text NOT NULL DEFAULT '',
  author_name text NOT NULL DEFAULT '',
  category text NOT NULL DEFAULT 'General',
  tags_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  status lp_v2.blog_status NOT NULL DEFAULT 'draft',
  scheduled_for timestamptz,
  published_at timestamptz,
  seo_title text NOT NULL DEFAULT '',
  seo_description text NOT NULL DEFAULT '',
  og_image_url text NOT NULL DEFAULT '',
  canonical_url text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS blog_posts_site_slug_uniq ON lp_v2.blog_posts (site_id, lower(slug)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS blog_posts_ws_site_status_idx ON lp_v2.blog_posts (workspace_id, site_id, status, published_at DESC) WHERE deleted_at IS NULL;

-- 7. url_redirects (301/302 redirect manager per site)
CREATE TABLE IF NOT EXISTS lp_v2.url_redirects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  site_id uuid NOT NULL REFERENCES lp_v2.sites(id) ON DELETE CASCADE,
  source_path text NOT NULL,
  target_url text NOT NULL,
  status_code integer NOT NULL DEFAULT 301 CHECK (status_code IN (301, 302)),
  hits_count integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS url_redirects_site_source_uniq ON lp_v2.url_redirects (site_id, lower(source_path));
CREATE INDEX IF NOT EXISTS url_redirects_ws_site_idx ON lp_v2.url_redirects (workspace_id, site_id);

-- 8. Upgrade existing custom_domains table (created in Step 1) for Site routing + Vercel/Cloudflare adapter metadata
ALTER TABLE lp_v2.custom_domains
  ADD COLUMN IF NOT EXISTS site_id uuid REFERENCES lp_v2.sites(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS provider lp_v2.domain_provider NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS provider_domain_id text,
  ADD COLUMN IF NOT EXISTS dns_records_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS last_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_error text;
CREATE INDEX IF NOT EXISTS custom_domains_site_idx ON lp_v2.custom_domains (site_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS custom_domains_lower_host_idx ON lp_v2.custom_domains (lower(hostname)) WHERE deleted_at IS NULL;

-- Grants strictly for leadpulse_app in lp_v2 ONLY (page_versions gets no UPDATE/DELETE!)
GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.brand_boards,
  lp_v2.global_sections,
  lp_v2.sites,
  lp_v2.pages,
  lp_v2.blog_posts,
  lp_v2.url_redirects
TO leadpulse_app;
GRANT SELECT, INSERT ON lp_v2.page_versions TO leadpulse_app;

-- Keep Supabase API roles locked out of lp_v2
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.brand_boards, lp_v2.global_sections, lp_v2.sites, lp_v2.pages, lp_v2.page_versions, lp_v2.blog_posts, lp_v2.url_redirects FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.brand_boards, lp_v2.global_sections, lp_v2.sites, lp_v2.pages, lp_v2.page_versions, lp_v2.blog_posts, lp_v2.url_redirects FROM authenticated;
  END IF;
END
$$;

-- Enable & FORCE RLS + strict tenant isolation policies on all 7 new Step 5 tables
DO $$
DECLARE
  tbl text;
  step5_rw_tables text[] := ARRAY[
    'brand_boards',
    'global_sections',
    'sites',
    'pages',
    'blog_posts',
    'url_redirects'
  ];
BEGIN
  FOREACH tbl IN ARRAY step5_rw_tables LOOP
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

  -- page_versions: append-only (SELECT + INSERT only!)
  ALTER TABLE lp_v2.page_versions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE lp_v2.page_versions FORCE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS page_versions_tenant_select ON lp_v2.page_versions;
  DROP POLICY IF EXISTS page_versions_tenant_insert ON lp_v2.page_versions;
  CREATE POLICY page_versions_tenant_select ON lp_v2.page_versions FOR SELECT TO leadpulse_app
    USING (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id));
  CREATE POLICY page_versions_tenant_insert ON lp_v2.page_versions FOR INSERT TO leadpulse_app
    WITH CHECK (workspace_id = lp_v2.lp_current_workspace_id() AND lp_v2.lp_is_workspace_member(workspace_id));
END
$$;
