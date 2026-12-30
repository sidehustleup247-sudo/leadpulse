-- LeadPulse Step 14 of 18 (Phase 7A): Courses, Digital Products (LMS), Protected Video Streaming,
-- Decoupled Offers (Stripe Checkout Entitlements), Member Portal (/portal) & Completion Certificates
-- Strictly scoped inside schema `lp_v2` (existing Supabase `public` tables for leadpulse-app are untouched).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'lms_product_type' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.lms_product_type AS ENUM ('course', 'coaching', 'audio_series', 'digital_download');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'lms_lesson_type' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.lms_lesson_type AS ENUM ('video', 'audio', 'text', 'pdf', 'quiz', 'homework');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'lms_drip_mode' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.lms_drip_mode AS ENUM ('immediate', 'days_after_enroll', 'specific_date', 'prereq_quiz');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'lms_offer_billing' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.lms_offer_billing AS ENUM ('one_time', 'subscription', 'payment_plan');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.typname = 'lms_enrollment_status' AND n.nspname = 'lp_v2') THEN
    CREATE TYPE lp_v2.lms_enrollment_status AS ENUM ('active', 'paused', 'revoked', 'expired');
  END IF;
END
$$;

-- 1. lms_products
CREATE TABLE IF NOT EXISTS lp_v2.lms_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  slug text NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  product_type lp_v2.lms_product_type NOT NULL DEFAULT 'course',
  thumbnail_url text NOT NULL DEFAULT '',
  is_published boolean NOT NULL DEFAULT false,
  created_by_user_id uuid REFERENCES lp_v2.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT lms_products_ws_slug_uniq UNIQUE (workspace_id, slug)
);
CREATE INDEX IF NOT EXISTS lms_products_ws_idx ON lp_v2.lms_products (workspace_id, created_at DESC) WHERE deleted_at IS NULL;

-- 2. lms_modules
CREATE TABLE IF NOT EXISTS lp_v2.lms_modules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES lp_v2.lms_products(id) ON DELETE CASCADE,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  position integer NOT NULL DEFAULT 0,
  drip_mode lp_v2.lms_drip_mode NOT NULL DEFAULT 'immediate',
  drip_days integer NOT NULL DEFAULT 0,
  drip_at timestamptz,
  prereq_quiz_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lms_modules_prod_idx ON lp_v2.lms_modules (workspace_id, product_id, position);

-- 3. lms_lessons (strictly stores protected provider IDs — never public raw MP4 URLs!)
CREATE TABLE IF NOT EXISTS lp_v2.lms_lessons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES lp_v2.lms_products(id) ON DELETE CASCADE,
  module_id uuid NOT NULL REFERENCES lp_v2.lms_modules(id) ON DELETE CASCADE,
  title text NOT NULL,
  lesson_type lp_v2.lms_lesson_type NOT NULL DEFAULT 'video',
  position integer NOT NULL DEFAULT 0,
  content_text text NOT NULL DEFAULT '',
  audio_url text NOT NULL DEFAULT '',
  attachment_object_key text,
  attachment_filename text,
  video_provider text CHECK (video_provider IS NULL OR video_provider IN ('mux', 'cloudflare_stream', 'bunny_stream')),
  video_asset_id text,
  video_playback_id text,
  video_duration_sec integer NOT NULL DEFAULT 0,
  video_upload_status text NOT NULL DEFAULT 'none',
  drip_mode lp_v2.lms_drip_mode NOT NULL DEFAULT 'immediate',
  drip_days integer NOT NULL DEFAULT 0,
  drip_at timestamptz,
  prereq_quiz_id uuid,
  homework_prompt text NOT NULL DEFAULT '',
  is_preview boolean NOT NULL DEFAULT false,
  comments_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lms_lessons_mod_idx ON lp_v2.lms_lessons (workspace_id, module_id, position);

-- 4. lms_quizzes
CREATE TABLE IF NOT EXISTS lp_v2.lms_quizzes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  product_id uuid NOT NULL REFERENCES lp_v2.lms_products(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL UNIQUE REFERENCES lp_v2.lms_lessons(id) ON DELETE CASCADE,
  title text NOT NULL,
  pass_percent integer NOT NULL DEFAULT 70 CHECK (pass_percent >= 0 AND pass_percent <= 100),
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  questions_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 5. lms_offers (decoupled from Products so one Offer bundles multiple Courses + Step 4 Stripe Checkout!)
CREATE TABLE IF NOT EXISTS lp_v2.lms_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  slug text NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  billing_type lp_v2.lms_offer_billing NOT NULL DEFAULT 'one_time',
  price_cents integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  currency text NOT NULL DEFAULT 'USD',
  billing_interval text CHECK (billing_interval IS NULL OR billing_interval IN ('month', 'year')),
  installment_count integer NOT NULL DEFAULT 1 CHECK (installment_count >= 1),
  coupon_code text,
  step4_product_id uuid REFERENCES lp_v2.products(id) ON DELETE SET NULL,
  step4_price_id uuid REFERENCES lp_v2.prices(id) ON DELETE SET NULL,
  is_published boolean NOT NULL DEFAULT true,
  cross_sell_headline text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT lms_offers_ws_slug_uniq UNIQUE (workspace_id, slug)
);
CREATE INDEX IF NOT EXISTS lms_offers_ws_idx ON lp_v2.lms_offers (workspace_id) WHERE deleted_at IS NULL;

-- 6. offer_products (many-to-many bundle join)
CREATE TABLE IF NOT EXISTS lp_v2.offer_products (
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  offer_id uuid NOT NULL REFERENCES lp_v2.lms_offers(id) ON DELETE CASCADE,
  lms_product_id uuid NOT NULL REFERENCES lp_v2.lms_products(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (offer_id, lms_product_id)
);

-- 7. enrollments (webhook-driven entitlements: grant on payment_succeeded, revoke/pause on cancel/refund/chargeback)
CREATE TABLE IF NOT EXISTS lp_v2.enrollments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  contact_id uuid REFERENCES lp_v2.contacts(id) ON DELETE SET NULL,
  offer_id uuid REFERENCES lp_v2.lms_offers(id) ON DELETE SET NULL,
  lms_product_id uuid NOT NULL REFERENCES lp_v2.lms_products(id) ON DELETE CASCADE,
  order_id uuid REFERENCES lp_v2.orders(id) ON DELETE SET NULL,
  stripe_subscription_id text,
  status lp_v2.lms_enrollment_status NOT NULL DEFAULT 'active',
  status_reason text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT 'manual',
  enrolled_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  completed_at timestamptz,
  revoked_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT enrollments_ws_user_prod_uniq UNIQUE (workspace_id, user_id, lms_product_id)
);
CREATE INDEX IF NOT EXISTS enrollments_ws_user_idx ON lp_v2.enrollments (workspace_id, user_id, status);
CREATE INDEX IF NOT EXISTS enrollments_order_idx ON lp_v2.enrollments (order_id) WHERE order_id IS NOT NULL;

-- 8. lesson_progress
CREATE TABLE IF NOT EXISTS lp_v2.lesson_progress (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  enrollment_id uuid NOT NULL REFERENCES lp_v2.enrollments(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  lesson_id uuid NOT NULL REFERENCES lp_v2.lms_lessons(id) ON DELETE CASCADE,
  completed boolean NOT NULL DEFAULT false,
  watched_sec integer NOT NULL DEFAULT 0,
  completed_at timestamptz,
  quiz_score_percent integer,
  quiz_passed boolean NOT NULL DEFAULT false,
  quiz_attempts_count integer NOT NULL DEFAULT 0,
  quiz_answers_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  homework_text text NOT NULL DEFAULT '',
  homework_submitted_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lesson_progress_enr_lesson_uniq UNIQUE (enrollment_id, lesson_id)
);
CREATE INDEX IF NOT EXISTS lesson_progress_ws_enr_idx ON lp_v2.lesson_progress (workspace_id, enrollment_id);

-- 9. certificates (PDF completion certificates + public verify code)
CREATE TABLE IF NOT EXISTS lp_v2.certificates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES lp_v2.workspaces(id) ON DELETE CASCADE,
  enrollment_id uuid NOT NULL UNIQUE REFERENCES lp_v2.enrollments(id) ON DELETE CASCADE,
  lms_product_id uuid NOT NULL REFERENCES lp_v2.lms_products(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES lp_v2.users(id) ON DELETE CASCADE,
  recipient_name text NOT NULL,
  recipient_email text NOT NULL,
  course_title text NOT NULL,
  verification_code text NOT NULL UNIQUE,
  pdf_sha256 text NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS certificates_ws_idx ON lp_v2.certificates (workspace_id, user_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  lp_v2.lms_products,
  lp_v2.lms_modules,
  lp_v2.lms_lessons,
  lp_v2.lms_quizzes,
  lp_v2.lms_offers,
  lp_v2.offer_products,
  lp_v2.enrollments,
  lp_v2.lesson_progress,
  lp_v2.certificates
TO leadpulse_app;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON lp_v2.lms_products, lp_v2.lms_modules, lp_v2.lms_lessons, lp_v2.lms_quizzes, lp_v2.lms_offers, lp_v2.offer_products, lp_v2.enrollments, lp_v2.lesson_progress, lp_v2.certificates FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON lp_v2.lms_products, lp_v2.lms_modules, lp_v2.lms_lessons, lp_v2.lms_quizzes, lp_v2.lms_offers, lp_v2.offer_products, lp_v2.enrollments, lp_v2.lesson_progress, lp_v2.certificates FROM authenticated;
  END IF;
END
$$;

DO $$
DECLARE
  tbl text;
  step14_tables text[] := ARRAY[
    'lms_products',
    'lms_modules',
    'lms_lessons',
    'lms_quizzes',
    'lms_offers',
    'offer_products',
    'enrollments',
    'lesson_progress',
    'certificates'
  ];
BEGIN
  FOREACH tbl IN ARRAY step14_tables LOOP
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
