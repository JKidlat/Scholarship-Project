-- =====================================================================
-- GHANA SCHOLARSHIP PORTAL — CANONICAL SCHEMA & SECURITY REBUILD
-- Migration: 013_canonical_schema_security_rebuild.sql
-- Purpose:
--   Stage A (Additive + Hardened Security):
--   1. Introduce canonical enums, taxonomy, settings, audit, intake, and cleanup tables.
--   2. Harden SECURITY DEFINER helpers & triggers (OWNER TO postgres, SET search_path = '').
--   3. Replace open table mutations on scholarships with RPC-only SECURITY DEFINER mutations.
--   4. Revoke broad 010 default privileges/grants and enforce least-privilege RLS + table GRANTs.
--   5. Drop all historical permissive storage.objects policies & lock scholarship-logos to service_role.
--   Note: Non-destructive backfill lives in 014_backfill_canonical_data.sql; legacy compat
--         removal is isolated in gated 015_cleanup_legacy_compat.sql.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. EXTENSIONS & ENUMS (IDEMPOTENT)
-- ---------------------------------------------------------------------
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'student_gender') THEN
    CREATE TYPE public.student_gender AS ENUM ('female', 'male', 'non_binary', 'prefer_not_to_say');
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'admin_role') THEN
    CREATE TYPE public.admin_role AS ENUM ('super_admin', 'admin', 'editor');
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
    WHERE t.typname = 'verification_status' AND e.enumlabel = 'rejected'
  ) THEN
    ALTER TYPE public.verification_status ADD VALUE 'rejected';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
    WHERE t.typname = 'import_status' AND e.enumlabel = 'completed_with_errors'
  ) THEN
    ALTER TYPE public.import_status ADD VALUE 'completed_with_errors';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
    WHERE t.typname = 'institution_category' AND e.enumlabel = 'foreign_university'
  ) THEN
    ALTER TYPE public.institution_category ADD VALUE 'foreign_university';
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- 2. DROP ALL HISTORICAL PUBLIC RLS POLICIES SO COLUMN/TYPE UPGRADES SUCCEED CLEANLY
-- ---------------------------------------------------------------------
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT schemaname, tablename, policyname
    FROM pg_policies
    WHERE schemaname = 'public'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON %I.%I', pol.policyname, pol.schemaname, pol.tablename);
  END LOOP;
END $$;

-- Remove legacy insecure triggers & functions from 007/008/009
DROP TRIGGER IF EXISTS on_admin_user_created ON auth.users;
DROP FUNCTION IF EXISTS public.handle_admin_user_signup() CASCADE;
DROP FUNCTION IF EXISTS public.delete_user_account() CASCADE;
DROP FUNCTION IF EXISTS public.is_admin() CASCADE;

-- ---------------------------------------------------------------------
-- 3. NEW REFERENCE, TAXONOMY, AUDIT, SETTINGS & OPS TABLES
-- ---------------------------------------------------------------------
ALTER TABLE public.fields_of_study
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS public.scholarship_categories (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name          TEXT NOT NULL UNIQUE,
  slug          TEXT NOT NULL UNIQUE,
  description   TEXT NULL,
  icon_name     TEXT NULL,
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.scholarship_tags (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL UNIQUE,
  slug       TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Pre-create import logs BEFORE adding scholarships.import_log_id FK
CREATE TABLE IF NOT EXISTS public.scholarship_import_logs (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  filename       TEXT NOT NULL,
  sheet_name     TEXT NULL,
  mode           TEXT NOT NULL DEFAULT 'atomic_strict' CHECK (mode IN ('atomic_strict', 'skip_invalid_rows')),
  total_rows     INTEGER NOT NULL DEFAULT 0,
  inserted_count INTEGER NOT NULL DEFAULT 0,
  updated_count  INTEGER NOT NULL DEFAULT 0,
  skipped_count  INTEGER NOT NULL DEFAULT 0,
  error_count    INTEGER NOT NULL DEFAULT 0,
  error_details  JSONB NOT NULL DEFAULT '[]'::jsonb,
  status         public.import_status NOT NULL DEFAULT 'pending',
  imported_by    UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at   TIMESTAMPTZ NULL
);
CREATE INDEX IF NOT EXISTS idx_import_logs_created ON public.scholarship_import_logs (created_at DESC);

CREATE TABLE IF NOT EXISTS public.scholarship_verification_records (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scholarship_id UUID NOT NULL REFERENCES public.scholarships(id) ON DELETE CASCADE,
  action_type    TEXT NOT NULL CHECK (action_type IN ('verification', 'status_change', 'publication')),
  previous_value TEXT NULL,
  new_value      TEXT NOT NULL,
  notes          TEXT NULL,
  performed_by   UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_verif_rec_sch_created ON public.scholarship_verification_records (scholarship_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.site_settings (
  key        TEXT PRIMARY KEY,
  value      JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_public  BOOLEAN NOT NULL DEFAULT FALSE,
  updated_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.contact_inquiries (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name       TEXT NOT NULL CHECK (char_length(name) BETWEEN 2 AND 120),
  email      TEXT NOT NULL CHECK (char_length(email) BETWEEN 5 AND 254),
  subject    TEXT NOT NULL CHECK (subject IN ('general','submit_scholarship','deadline_update','sponsor_partnership','technical_feedback')),
  message    TEXT NOT NULL CHECK (char_length(message) BETWEEN 10 AND 4000),
  status     TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'in_review', 'resolved', 'spam')),
  ip_hash    TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_contact_inquiries_status_created ON public.contact_inquiries (status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.storage_cleanup_queue (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id     TEXT NOT NULL CHECK (bucket_id IN ('scholarship-logos', 'avatars')),
  storage_path  TEXT NOT NULL,
  reason        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved', 'dead_letter')),
  retry_count   INTEGER NOT NULL DEFAULT 0,
  max_retries   INTEGER NOT NULL DEFAULT 5,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error    TEXT NULL,
  resolved_at   TIMESTAMPTZ NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_cleanup_pending ON public.storage_cleanup_queue (next_retry_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS public.rate_limit_buckets (
  bucket_key   TEXT PRIMARY KEY,
  hits         INTEGER NOT NULL DEFAULT 1,
  window_start TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------
-- 4. UPGRADE EXISTING CORE & JOIN TABLES NON-DESTRUCTIVELY
-- ---------------------------------------------------------------------
ALTER TABLE public.scholarship_providers
  ADD COLUMN IF NOT EXISTS slug TEXT,
  ADD COLUMN IF NOT EXISTS logo_storage_path TEXT,
  ADD COLUMN IF NOT EXISTS is_verified BOOLEAN NOT NULL DEFAULT FALSE;

-- Deduplicate provider slugs safely before creating unique indexes
UPDATE public.scholarship_providers
SET slug = regexp_replace(lower(trim(name)), '[^a-z0-9]+', '-', 'g') || '-' || substr(id::text, 1, 6)
WHERE slug IS NULL OR slug = '';

CREATE UNIQUE INDEX IF NOT EXISTS uq_providers_slug ON public.scholarship_providers (slug);
CREATE UNIQUE INDEX IF NOT EXISTS uq_providers_name_ci ON public.scholarship_providers (lower(trim(name)));

ALTER TABLE public.institutions
  ADD COLUMN IF NOT EXISTS slug TEXT,
  ADD COLUMN IF NOT EXISTS logo_storage_path TEXT;

UPDATE public.institutions
SET slug = regexp_replace(lower(trim(name)), '[^a-z0-9]+', '-', 'g') || '-' || substr(id::text, 1, 6)
WHERE slug IS NULL OR slug = '';

CREATE UNIQUE INDEX IF NOT EXISTS uq_institutions_slug ON public.institutions (slug);
CREATE UNIQUE INDEX IF NOT EXISTS uq_institutions_name_ci ON public.institutions (lower(trim(name)));
CREATE INDEX IF NOT EXISTS idx_institutions_category ON public.institutions (category);

-- Upgrade admin_users cleanly (supporting both fresh and pre-existing tables)
ALTER TABLE public.admin_users
  ADD COLUMN IF NOT EXISTS email TEXT,
  ADD COLUMN IF NOT EXISTS full_name TEXT,
  ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS assigned_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

DO $$
DECLARE
  v_col_type TEXT;
BEGIN
  SELECT udt_name INTO v_col_type
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'admin_users' AND column_name = 'role';

  IF v_col_type IS NOT NULL AND v_col_type <> 'admin_role' THEN
    ALTER TABLE public.admin_users ALTER COLUMN role DROP DEFAULT;
    ALTER TABLE public.admin_users
      ALTER COLUMN role TYPE public.admin_role
      USING (
        CASE lower(trim(role::text))
          WHEN 'super_admin' THEN 'super_admin'::public.admin_role
          WHEN 'admin' THEN 'admin'::public.admin_role
          ELSE 'editor'::public.admin_role
        END
      );
    ALTER TABLE public.admin_users ALTER COLUMN role SET DEFAULT 'editor'::public.admin_role;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_admin_users_active_role ON public.admin_users (user_id, role) WHERE is_active = TRUE;
CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_users_email_ci ON public.admin_users (lower(trim(email))) WHERE email IS NOT NULL AND email <> '';

-- Upgrade scholarships table non-destructively (keep compat columns until gated 015)
ALTER TABLE public.scholarships
  ADD COLUMN IF NOT EXISTS source_id TEXT,
  ADD COLUMN IF NOT EXISTS title TEXT,
  ADD COLUMN IF NOT EXISTS institution_category public.institution_category DEFAULT 'other',
  ADD COLUMN IF NOT EXISTS host_country TEXT NOT NULL DEFAULT 'Ghana',
  ADD COLUMN IF NOT EXISTS target_countries TEXT[] NOT NULL DEFAULT ARRAY['Ghana']::TEXT[],
  ADD COLUMN IF NOT EXISTS application_process TEXT[],
  ADD COLUMN IF NOT EXISTS deadline_text TEXT,
  ADD COLUMN IF NOT EXISTS logo_url TEXT,
  ADD COLUMN IF NOT EXISTS logo_storage_path TEXT,
  ADD COLUMN IF NOT EXISTS logo_alt_text TEXT,
  ADD COLUMN IF NOT EXISTS logo_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS evidence_strength TEXT,
  ADD COLUMN IF NOT EXISTS research_notes TEXT,
  ADD COLUMN IF NOT EXISTS import_log_id UUID NULL REFERENCES public.scholarship_import_logs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS created_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_by UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL;

-- Relax NOT NULL on legacy `name` if it exists so canonical RPCs only need `title`
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'scholarships' AND column_name = 'name' AND is_nullable = 'NO'
  ) THEN
    ALTER TABLE public.scholarships ALTER COLUMN name DROP NOT NULL;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_scholarships_source_id ON public.scholarships (source_id) WHERE source_id IS NOT NULL AND source_id <> '';
CREATE INDEX IF NOT EXISTS idx_scholarships_pub_created ON public.scholarships (is_published, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scholarships_pub_status_dl ON public.scholarships (is_published, application_status, application_deadline);
CREATE INDEX IF NOT EXISTS idx_scholarships_pub_scope ON public.scholarships (is_published, geographic_scope);
CREATE INDEX IF NOT EXISTS idx_scholarships_pub_funding ON public.scholarships (is_published, funding_type);
CREATE INDEX IF NOT EXISTS idx_scholarships_pub_gender ON public.scholarships (is_published, gender_eligibility);
CREATE INDEX IF NOT EXISTS idx_scholarships_pub_featured ON public.scholarships (is_published, is_featured) WHERE is_featured = TRUE;
CREATE INDEX IF NOT EXISTS idx_scholarships_provider_id ON public.scholarships (provider_id);
CREATE INDEX IF NOT EXISTS idx_scholarships_institution_id ON public.scholarships (institution_id);
CREATE INDEX IF NOT EXISTS idx_scholarships_target_countries ON public.scholarships USING GIN (target_countries);
CREATE INDEX IF NOT EXISTS idx_scholarships_title_trgm ON public.scholarships USING GIN (title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_scholarships_fts_v2 ON public.scholarships USING GIN (
  to_tsvector('english',
    COALESCE(title,'') || ' ' ||
    COALESCE(short_description,'') || ' ' ||
    COALESCE(full_description,'') || ' ' ||
    COALESCE(eligibility_requirements,'') || ' ' ||
    COALESCE(host_country,'')
  )
);

CREATE TABLE IF NOT EXISTS public.scholarship_category_assignments (
  scholarship_id UUID NOT NULL REFERENCES public.scholarships(id) ON DELETE CASCADE,
  category_id    UUID NOT NULL REFERENCES public.scholarship_categories(id) ON DELETE CASCADE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scholarship_id, category_id)
);
CREATE INDEX IF NOT EXISTS idx_cat_assign_category ON public.scholarship_category_assignments (category_id);

CREATE TABLE IF NOT EXISTS public.scholarship_tag_assignments (
  scholarship_id UUID NOT NULL REFERENCES public.scholarships(id) ON DELETE CASCADE,
  tag_id         UUID NOT NULL REFERENCES public.scholarship_tags(id) ON DELETE CASCADE,
  PRIMARY KEY (scholarship_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_tag_assign_tag ON public.scholarship_tag_assignments (tag_id);

CREATE INDEX IF NOT EXISTS idx_study_levels_level ON public.scholarship_study_levels (level);
CREATE INDEX IF NOT EXISTS idx_scholarship_fields_field ON public.scholarship_fields (field_id);

-- Upgrade student_profiles cleanly (including independent student_gender column)
ALTER TABLE public.student_profiles
  ADD COLUMN IF NOT EXISTS email TEXT,
  ADD COLUMN IF NOT EXISTS gpa TEXT,
  ADD COLUMN IF NOT EXISTS avatar_url TEXT,
  ADD COLUMN IF NOT EXISTS avatar_storage_path TEXT;

DO $$
DECLARE
  v_gender_type TEXT;
BEGIN
  SELECT udt_name INTO v_gender_type
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'student_profiles' AND column_name = 'gender';

  IF v_gender_type IS NULL THEN
    ALTER TABLE public.student_profiles ADD COLUMN gender public.student_gender NOT NULL DEFAULT 'prefer_not_to_say';
  ELSIF v_gender_type <> 'student_gender' THEN
    ALTER TABLE public.student_profiles ALTER COLUMN gender DROP DEFAULT;
    ALTER TABLE public.student_profiles
      ALTER COLUMN gender TYPE public.student_gender
      USING (
        CASE lower(trim(gender::text))
          WHEN 'female' THEN 'female'::public.student_gender
          WHEN 'women' THEN 'female'::public.student_gender
          WHEN 'male' THEN 'male'::public.student_gender
          WHEN 'men' THEN 'male'::public.student_gender
          WHEN 'non_binary' THEN 'non_binary'::public.student_gender
          ELSE 'prefer_not_to_say'::public.student_gender
        END
      );
    ALTER TABLE public.student_profiles ALTER COLUMN gender SET DEFAULT 'prefer_not_to_say'::public.student_gender;
    ALTER TABLE public.student_profiles ALTER COLUMN gender SET NOT NULL;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_student_grad_year') THEN
    ALTER TABLE public.student_profiles
      ADD CONSTRAINT chk_student_grad_year CHECK (graduation_year IS NULL OR (graduation_year BETWEEN 1990 AND 2050)) NOT VALID;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_student_profiles_created ON public.student_profiles (created_at DESC);

ALTER TABLE public.saved_scholarships
  ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_saved_user_created ON public.saved_scholarships (user_id, created_at DESC);

ALTER TABLE public.application_tracking
  ADD COLUMN IF NOT EXISTS reference_number TEXT,
  ADD COLUMN IF NOT EXISTS submission_date TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS interview_date TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS timeline JSONB NOT NULL DEFAULT '[]'::jsonb;
CREATE INDEX IF NOT EXISTS idx_app_tracking_user_updated ON public.application_tracking (user_id, updated_at DESC);

ALTER TABLE public.analytics_events
  ADD COLUMN IF NOT EXISTS session_hash TEXT,
  ADD COLUMN IF NOT EXISTS search_query TEXT;
CREATE INDEX IF NOT EXISTS idx_analytics_type_created ON public.analytics_events (event_type, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_email_sub_ci ON public.email_subscriptions (lower(trim(email)));

-- ---------------------------------------------------------------------
-- 5. HARDENED SECURITY DEFINER ROLE HELPERS, CONCURRENCY GUARD & TRIGGERS
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.has_admin_role(allowed_roles public.admin_role[])
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  caller_id UUID := auth.uid();
BEGIN
  IF caller_id IS NULL OR allowed_roles IS NULL THEN
    RETURN FALSE;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM public.admin_users au
    WHERE au.user_id = caller_id
      AND au.is_active = TRUE
      AND au.role = ANY(allowed_roles)
  );
END;
$$;
ALTER FUNCTION public.has_admin_role(public.admin_role[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.has_admin_role(public.admin_role[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.has_admin_role(public.admin_role[]) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.has_admin_role(ARRAY['super_admin', 'admin', 'editor']::public.admin_role[]);
$$;
ALTER FUNCTION public.is_admin() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.is_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.is_super_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.has_admin_role(ARRAY['super_admin']::public.admin_role[]);
$$;
ALTER FUNCTION public.is_super_admin() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.is_super_admin() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_super_admin() TO authenticated, service_role;

-- Concurrency-safe trigger protecting the last active super_admin
CREATE OR REPLACE FUNCTION public.guard_last_super_admin()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  remaining_count INTEGER;
BEGIN
  IF OLD.role = 'super_admin' AND OLD.is_active = TRUE THEN
    IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND (NEW.role <> 'super_admin' OR NEW.is_active = FALSE)) THEN
      PERFORM pg_advisory_xact_lock(hashtext('public.admin_users.super_admin_guard'));

      SELECT COUNT(*) INTO remaining_count
      FROM public.admin_users au
      WHERE au.role = 'super_admin'
        AND au.is_active = TRUE
        AND au.id <> OLD.id;

      IF remaining_count < 1 THEN
        RAISE EXCEPTION 'CANNOT_REMOVE_LAST_SUPER_ADMIN: At least one active super_admin is required.'
          USING ERRCODE = 'P0001';
      END IF;
    END IF;
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$;
ALTER FUNCTION public.guard_last_super_admin() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.guard_last_super_admin() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_guard_last_super_admin ON public.admin_users;
CREATE TRIGGER trg_guard_last_super_admin
  BEFORE UPDATE OR DELETE ON public.admin_users
  FOR EACH ROW EXECUTE FUNCTION public.guard_last_super_admin();

-- Timestamp updater
CREATE OR REPLACE FUNCTION public.update_updated_at_column()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.update_updated_at_column() OWNER TO postgres;

DROP TRIGGER IF EXISTS update_admin_users_updated_at ON public.admin_users;
CREATE TRIGGER update_admin_users_updated_at
  BEFORE UPDATE ON public.admin_users
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

DROP TRIGGER IF EXISTS update_categories_updated_at ON public.scholarship_categories;
CREATE TRIGGER update_categories_updated_at
  BEFORE UPDATE ON public.scholarship_categories
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- Automatically maintain student profile timestamps.
DROP TRIGGER IF EXISTS update_student_profiles_updated_at
  ON public.student_profiles;

CREATE TRIGGER update_student_profiles_updated_at
  BEFORE UPDATE ON public.student_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();
-- Auth -> student_profiles sync & verified email lock
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  raw_level TEXT := LOWER(TRIM(COALESCE(NEW.raw_user_meta_data->>'current_level', 'undergraduate')));
  safe_level public.study_level := 'undergraduate';
BEGIN
  IF raw_level = ANY(ARRAY['shs','diploma','vocational','undergraduate','postgraduate','masters','phd','postdoctoral','other']) THEN
    safe_level := raw_level::public.study_level;
  END IF;

  INSERT INTO public.student_profiles (user_id, email, full_name, current_level)
  VALUES (
    NEW.id,
    COALESCE(NEW.email, ''),
    COALESCE(NULLIF(TRIM(NEW.raw_user_meta_data->>'full_name'), ''), split_part(COALESCE(NEW.email, 'student'), '@', 1)),
    safe_level
  )
  ON CONFLICT (user_id) DO UPDATE SET
    email = EXCLUDED.email;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.handle_new_user() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.handle_auth_user_email_sync()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.email IS DISTINCT FROM OLD.email THEN
    UPDATE public.student_profiles SET email = COALESCE(NEW.email, ''), updated_at = NOW() WHERE user_id = NEW.id;
    UPDATE public.admin_users SET email = COALESCE(NEW.email, ''), updated_at = NOW() WHERE user_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.handle_auth_user_email_sync() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.handle_auth_user_email_sync() FROM PUBLIC;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

DROP TRIGGER IF EXISTS on_auth_user_email_updated ON auth.users;
CREATE TRIGGER on_auth_user_email_updated
  AFTER UPDATE OF email ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_auth_user_email_sync();

CREATE OR REPLACE FUNCTION public.enforce_student_profile_email_match()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  auth_email TEXT;
BEGIN
  SELECT email INTO auth_email FROM auth.users WHERE id = NEW.user_id;
  IF auth_email IS NOT NULL THEN
    NEW.email := auth_email;
  END IF;
  RETURN NEW;
END;
$$;
ALTER FUNCTION public.enforce_student_profile_email_match() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.enforce_student_profile_email_match() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_student_profile_email_lock ON public.student_profiles;
CREATE TRIGGER trg_student_profile_email_lock
  BEFORE INSERT OR UPDATE ON public.student_profiles
  FOR EACH ROW EXECUTE FUNCTION public.enforce_student_profile_email_match();

-- ---------------------------------------------------------------------
-- 6. TRANSACTIONAL SCHOLARSHIP MUTATION & QUERY RPCs (RPC-ONLY MUTATIONS)
-- ---------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.upsert_scholarship_full(p_payload JSONB)
RETURNS public.scholarships
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  caller_id UUID := auth.uid();
  caller_role public.admin_role;
  target_id UUID := NULLIF(p_payload->>'id', '')::UUID;
  existing_row public.scholarships%ROWTYPE;
  v_provider_id UUID := NULLIF(p_payload->>'provider_id', '')::UUID;
  v_institution_id UUID := NULLIF(p_payload->>'institution_id', '')::UUID;
  v_provider_name TEXT := NULLIF(TRIM(p_payload->>'provider_name'), '');
  v_inst_name TEXT := NULLIF(TRIM(p_payload->>'institution_name'), '');
  v_title TEXT := NULLIF(TRIM(p_payload->>'title'), '');
  v_slug TEXT := NULLIF(LOWER(TRIM(p_payload->>'slug')), '');
  v_app_url TEXT := NULLIF(TRIM(p_payload->>'application_url'), '');
  v_info_url TEXT := NULLIF(TRIM(p_payload->>'information_url'), '');
  v_source_url TEXT := NULLIF(TRIM(p_payload->>'official_source_url'), '');
  v_req_status public.application_status;
  v_req_published BOOLEAN;
  v_req_featured BOOLEAN;
  v_result public.scholarships%ROWTYPE;
BEGIN
  SELECT role INTO caller_role
  FROM public.admin_users
  WHERE user_id = caller_id AND is_active = TRUE;

  IF caller_role IS NULL THEN
    RAISE EXCEPTION 'FORBIDDEN: Active administrator role required.' USING ERRCODE = '42501';
  END IF;

  IF v_title IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Scholarship title is required.' USING ERRCODE = '22023';
  END IF;
  IF v_app_url IS NOT NULL AND v_app_url !~* '^https?://' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: application_url must use http or https.' USING ERRCODE = '22023';
  END IF;
  IF v_info_url IS NOT NULL AND v_info_url !~* '^https?://' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: information_url must use http or https.' USING ERRCODE = '22023';
  END IF;
  IF v_source_url IS NOT NULL AND v_source_url !~* '^https?://' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: official_source_url must use http or https.' USING ERRCODE = '22023';
  END IF;

  IF target_id IS NOT NULL THEN
    SELECT * INTO existing_row FROM public.scholarships WHERE id = target_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'NOT_FOUND: Scholarship not found.' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  v_req_status := COALESCE(
    NULLIF(p_payload->>'application_status', '')::public.application_status,
    existing_row.application_status,
    'unannounced'::public.application_status
  );
  v_req_published := CASE
    WHEN p_payload ? 'is_published' THEN COALESCE((p_payload->>'is_published')::BOOLEAN, FALSE)
    ELSE COALESCE(existing_row.is_published, FALSE)
  END;
  v_req_featured := CASE
    WHEN p_payload ? 'is_featured' THEN COALESCE((p_payload->>'is_featured')::BOOLEAN, FALSE)
    ELSE COALESCE(existing_row.is_featured, FALSE)
  END;

  -- Editors cannot publish/unpublish, feature/unfeature, or archive scholarships
  IF caller_role = 'editor' THEN
    IF target_id IS NULL THEN
      IF v_req_published = TRUE OR v_req_featured = TRUE OR v_req_status = 'archived' THEN
        RAISE EXCEPTION 'FORBIDDEN: Editors cannot publish, feature, or archive scholarships.' USING ERRCODE = '42501';
      END IF;
    ELSE
      IF v_req_published IS DISTINCT FROM existing_row.is_published
         OR v_req_featured IS DISTINCT FROM existing_row.is_featured
         OR (v_req_status = 'archived' AND existing_row.application_status <> 'archived') THEN
        RAISE EXCEPTION 'FORBIDDEN: Editors cannot change publication, featured, or archived state.' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  IF v_provider_id IS NULL AND v_provider_name IS NOT NULL THEN
    INSERT INTO public.scholarship_providers (name, slug)
    VALUES (
      v_provider_name,
      trim(both '-' FROM regexp_replace(lower(v_provider_name), '[^a-z0-9]+', '-', 'g')) || '-' || substr(gen_random_uuid()::TEXT, 1, 6)
    )
    ON CONFLICT ((lower(trim(name)))) DO UPDATE SET updated_at = NOW()
    RETURNING id INTO v_provider_id;
  END IF;

  IF v_institution_id IS NULL AND v_inst_name IS NOT NULL THEN
    INSERT INTO public.institutions (name, slug, category)
    VALUES (
      v_inst_name,
      trim(both '-' FROM regexp_replace(lower(v_inst_name), '[^a-z0-9]+', '-', 'g')) || '-' || substr(gen_random_uuid()::TEXT, 1, 6),
      COALESCE(NULLIF(p_payload->>'institution_category', '')::public.institution_category, 'public_university')
    )
    ON CONFLICT ((lower(trim(name)))) DO UPDATE SET updated_at = NOW()
    RETURNING id INTO v_institution_id;
  END IF;

  

  IF target_id IS NULL THEN

  -- Generate a slug only when creating a new scholarship.
  IF v_slug IS NULL THEN
    v_slug := COALESCE(
      NULLIF(
        trim(both '-' FROM regexp_replace(lower(v_title), '[^a-z0-9]+', '-', 'g')),
        ''
      ),
      'scholarship'
    ) || '-' || substr(gen_random_uuid()::TEXT, 1, 6);
  END IF;

  INSERT INTO public.scholarships (
      source_id, slug, title, short_description, full_description,
      geographic_scope, funding_type, application_status, gender_eligibility, verification_status,
      provider_id, institution_id, institution_specific, institution_category,
      public_school_specific, public_school_restriction_note, host_country, target_countries,
      eligibility_requirements, application_instructions, benefits, required_documents, application_process,
      application_open_date, application_deadline, deadline_type, deadline_text,
      application_url, information_url, official_source_url,
      logo_url, logo_storage_path, logo_alt_text, logo_updated_at,
      admin_notes, evidence_strength, research_notes,
      is_published, is_featured, last_verified_at, created_by, updated_by
    ) VALUES (
      NULLIF(TRIM(p_payload->>'source_id'), ''), v_slug, v_title,
      p_payload->>'short_description', p_payload->>'full_description',
      COALESCE(NULLIF(p_payload->>'geographic_scope', '')::public.geographic_scope, 'local'),
      COALESCE(NULLIF(p_payload->>'funding_type', '')::public.funding_type, 'other'),
      v_req_status,
      COALESCE(NULLIF(p_payload->>'gender_eligibility', '')::public.gender_eligibility, 'all'),
      COALESCE(NULLIF(p_payload->>'verification_status', '')::public.verification_status, 'needs_verification'),
      v_provider_id, v_institution_id,
      (v_institution_id IS NOT NULL OR COALESCE((p_payload->>'institution_specific')::BOOLEAN, FALSE)),
      COALESCE(NULLIF(p_payload->>'institution_category', '')::public.institution_category, 'other'),
      COALESCE((p_payload->>'public_school_specific')::BOOLEAN, FALSE),
      p_payload->>'public_school_restriction_note',
      COALESCE(NULLIF(TRIM(p_payload->>'host_country'), ''), 'Ghana'),
      CASE WHEN jsonb_typeof(p_payload->'target_countries') = 'array'
        THEN COALESCE(ARRAY(SELECT jsonb_array_elements_text(p_payload->'target_countries')), ARRAY['Ghana']::TEXT[])
        ELSE ARRAY['Ghana']::TEXT[]
      END,
      p_payload->>'eligibility_requirements', p_payload->>'application_instructions',
      CASE WHEN jsonb_typeof(p_payload->'benefits') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(p_payload->'benefits')) ELSE NULL END,
      CASE WHEN jsonb_typeof(p_payload->'required_documents') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(p_payload->'required_documents')) ELSE NULL END,
      CASE WHEN jsonb_typeof(p_payload->'application_process') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(p_payload->'application_process')) ELSE NULL END,
      NULLIF(p_payload->>'application_open_date', '')::DATE,
      NULLIF(p_payload->>'application_deadline', '')::DATE,
      COALESCE(NULLIF(p_payload->>'deadline_type', '')::public.deadline_type, 'unannounced'),
      p_payload->>'deadline_text', v_app_url, v_info_url, v_source_url,
      CASE WHEN NULLIF(TRIM(p_payload->>'logo_storage_path'), '') LIKE 'logos/%' THEN NULLIF(TRIM(p_payload->>'logo_url'), '') ELSE NULL END,
      CASE WHEN NULLIF(TRIM(p_payload->>'logo_storage_path'), '') LIKE 'logos/%' THEN NULLIF(TRIM(p_payload->>'logo_storage_path'), '') ELSE NULL END,
      p_payload->>'logo_alt_text',
      CASE WHEN NULLIF(TRIM(p_payload->>'logo_storage_path'), '') LIKE 'logos/%' THEN NOW() ELSE NULL END,
      p_payload->>'admin_notes',
      p_payload->>'evidence_strength', p_payload->>'research_notes',
      v_req_published, v_req_featured,
      CASE WHEN p_payload->>'verification_status' = 'verified' THEN NOW() ELSE NULL END,
      caller_id, caller_id
    ) RETURNING * INTO v_result;
  ELSE
    UPDATE public.scholarships SET
      title = v_title,
      slug = COALESCE(v_slug, existing_row.slug),
      short_description = CASE WHEN p_payload ? 'short_description' THEN p_payload->>'short_description' ELSE existing_row.short_description END,
      full_description = CASE WHEN p_payload ? 'full_description' THEN p_payload->>'full_description' ELSE existing_row.full_description END,
      geographic_scope = COALESCE(NULLIF(p_payload->>'geographic_scope', '')::public.geographic_scope, existing_row.geographic_scope),
      funding_type = COALESCE(NULLIF(p_payload->>'funding_type', '')::public.funding_type, existing_row.funding_type),
      application_status = v_req_status,
      gender_eligibility = COALESCE(NULLIF(p_payload->>'gender_eligibility', '')::public.gender_eligibility, existing_row.gender_eligibility),
      verification_status = COALESCE(NULLIF(p_payload->>'verification_status', '')::public.verification_status, existing_row.verification_status),
      provider_id = CASE WHEN p_payload ? 'provider_id' OR p_payload ? 'provider_name' THEN v_provider_id ELSE existing_row.provider_id END,
      institution_id = CASE WHEN p_payload ? 'institution_id' OR p_payload ? 'institution_name' THEN v_institution_id ELSE existing_row.institution_id END,
      institution_specific = CASE
        WHEN p_payload ? 'institution_specific' THEN COALESCE((p_payload->>'institution_specific')::BOOLEAN, FALSE)
        WHEN p_payload ? 'institution_id' OR p_payload ? 'institution_name' THEN (v_institution_id IS NOT NULL)
        ELSE existing_row.institution_specific
      END,
      institution_category = COALESCE(NULLIF(p_payload->>'institution_category', '')::public.institution_category, existing_row.institution_category),
      public_school_specific = CASE WHEN p_payload ? 'public_school_specific' THEN COALESCE((p_payload->>'public_school_specific')::BOOLEAN, FALSE) ELSE existing_row.public_school_specific END,
      public_school_restriction_note = CASE WHEN p_payload ? 'public_school_restriction_note' THEN p_payload->>'public_school_restriction_note' ELSE existing_row.public_school_restriction_note END,
      host_country = COALESCE(NULLIF(TRIM(p_payload->>'host_country'), ''), existing_row.host_country),
      target_countries = CASE WHEN jsonb_typeof(p_payload->'target_countries') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(p_payload->'target_countries')) ELSE existing_row.target_countries END,
      eligibility_requirements = CASE WHEN p_payload ? 'eligibility_requirements' THEN p_payload->>'eligibility_requirements' ELSE existing_row.eligibility_requirements END,
      application_instructions = CASE WHEN p_payload ? 'application_instructions' THEN p_payload->>'application_instructions' ELSE existing_row.application_instructions END,
      benefits = CASE WHEN jsonb_typeof(p_payload->'benefits') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(p_payload->'benefits')) ELSE existing_row.benefits END,
      required_documents = CASE WHEN jsonb_typeof(p_payload->'required_documents') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(p_payload->'required_documents')) ELSE existing_row.required_documents END,
      application_process = CASE WHEN jsonb_typeof(p_payload->'application_process') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(p_payload->'application_process')) ELSE existing_row.application_process END,
      application_open_date = CASE WHEN p_payload ? 'application_open_date' THEN NULLIF(p_payload->>'application_open_date', '')::DATE ELSE existing_row.application_open_date END,
      application_deadline = CASE WHEN p_payload ? 'application_deadline' THEN NULLIF(p_payload->>'application_deadline', '')::DATE ELSE existing_row.application_deadline END,
      deadline_type = COALESCE(NULLIF(p_payload->>'deadline_type', '')::public.deadline_type, existing_row.deadline_type),
      deadline_text = CASE WHEN p_payload ? 'deadline_text' THEN p_payload->>'deadline_text' ELSE existing_row.deadline_text END,
      application_url = CASE WHEN p_payload ? 'application_url' THEN v_app_url ELSE existing_row.application_url END,
      information_url = CASE WHEN p_payload ? 'information_url' THEN v_info_url ELSE existing_row.information_url END,
      official_source_url = CASE WHEN p_payload ? 'official_source_url' THEN v_source_url ELSE existing_row.official_source_url END,
      admin_notes = CASE WHEN p_payload ? 'admin_notes' THEN p_payload->>'admin_notes' ELSE existing_row.admin_notes END,
      evidence_strength = CASE WHEN p_payload ? 'evidence_strength' THEN p_payload->>'evidence_strength' ELSE existing_row.evidence_strength END,
      research_notes = CASE WHEN p_payload ? 'research_notes' THEN p_payload->>'research_notes' ELSE existing_row.research_notes END,
      is_published = v_req_published,
      is_featured = v_req_featured,
      last_verified_at = CASE WHEN p_payload->>'verification_status' = 'verified' AND existing_row.verification_status <> 'verified' THEN NOW() ELSE existing_row.last_verified_at END,
      updated_by = caller_id,
      updated_at = NOW()
    WHERE id = target_id
    RETURNING * INTO v_result;
  END IF;

  IF jsonb_typeof(p_payload->'study_levels') = 'array' THEN
    DELETE FROM public.scholarship_study_levels WHERE scholarship_id = v_result.id;
    INSERT INTO public.scholarship_study_levels (scholarship_id, level)
    SELECT v_result.id, lvl::public.study_level
    FROM jsonb_array_elements_text(p_payload->'study_levels') AS lvl
    ON CONFLICT DO NOTHING;
  END IF;

  IF jsonb_typeof(p_payload->'field_ids') = 'array' THEN
    DELETE FROM public.scholarship_fields WHERE scholarship_id = v_result.id;
    INSERT INTO public.scholarship_fields (scholarship_id, field_id)
    SELECT v_result.id, fid::UUID
    FROM jsonb_array_elements_text(p_payload->'field_ids') AS fid
    ON CONFLICT DO NOTHING;
  END IF;

  IF jsonb_typeof(p_payload->'category_ids') = 'array' THEN
    DELETE FROM public.scholarship_category_assignments WHERE scholarship_id = v_result.id;
    INSERT INTO public.scholarship_category_assignments (scholarship_id, category_id)
    SELECT v_result.id, cid::UUID
    FROM jsonb_array_elements_text(p_payload->'category_ids') AS cid
    ON CONFLICT DO NOTHING;
  END IF;

  IF jsonb_typeof(p_payload->'tag_ids') = 'array' THEN
    DELETE FROM public.scholarship_tag_assignments WHERE scholarship_id = v_result.id;
    INSERT INTO public.scholarship_tag_assignments (scholarship_id, tag_id)
    SELECT v_result.id, tid::UUID
    FROM jsonb_array_elements_text(p_payload->'tag_ids') AS tid
    ON CONFLICT DO NOTHING;
  END IF;

  IF target_id IS NOT NULL AND v_req_status IS DISTINCT FROM existing_row.application_status THEN
    INSERT INTO public.scholarship_verification_records (scholarship_id, action_type, previous_value, new_value, notes, performed_by)
    VALUES (v_result.id, 'status_change', existing_row.application_status::TEXT, v_req_status::TEXT, p_payload->>'status_reason', caller_id);
  END IF;

  RETURN v_result;
END;
$$;
ALTER FUNCTION public.upsert_scholarship_full(JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.upsert_scholarship_full(JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.upsert_scholarship_full(JSONB) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_scholarship_publication(p_scholarship_id UUID, p_is_published BOOLEAN, p_is_featured BOOLEAN DEFAULT NULL)
RETURNS public.scholarships
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  caller_id UUID := auth.uid();
  prev_pub BOOLEAN;
  v_row public.scholarships%ROWTYPE;
BEGIN
  IF NOT public.has_admin_role(ARRAY['super_admin', 'admin']::public.admin_role[]) THEN
    RAISE EXCEPTION 'FORBIDDEN: Only admin or super_admin may publish or feature scholarships.' USING ERRCODE = '42501';
  END IF;

  SELECT is_published INTO prev_pub FROM public.scholarships WHERE id = p_scholarship_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.scholarships SET
    is_published = COALESCE(p_is_published, is_published),
    is_featured = COALESCE(p_is_featured, is_featured),
    updated_by = caller_id,
    updated_at = NOW()
  WHERE id = p_scholarship_id
  RETURNING * INTO v_row;

  IF prev_pub IS DISTINCT FROM v_row.is_published THEN
    INSERT INTO public.scholarship_verification_records (scholarship_id, action_type, previous_value, new_value, performed_by)
    VALUES (p_scholarship_id, 'publication', prev_pub::TEXT, v_row.is_published::TEXT, caller_id);
  END IF;
  RETURN v_row;
END;
$$;
ALTER FUNCTION public.set_scholarship_publication(UUID, BOOLEAN, BOOLEAN) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.set_scholarship_publication(UUID, BOOLEAN, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_scholarship_publication(UUID, BOOLEAN, BOOLEAN) TO authenticated;

CREATE OR REPLACE FUNCTION public.set_scholarship_verification(p_scholarship_id UUID, p_status public.verification_status, p_notes TEXT DEFAULT NULL)
RETURNS public.scholarships
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  caller_id UUID := auth.uid();
  prev_ver public.verification_status;
  v_row public.scholarships%ROWTYPE;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'FORBIDDEN: Active administrator role required.' USING ERRCODE = '42501';
  END IF;

  SELECT verification_status INTO prev_ver FROM public.scholarships WHERE id = p_scholarship_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  UPDATE public.scholarships SET
    verification_status = p_status,
    last_verified_at = CASE WHEN p_status = 'verified' THEN NOW() ELSE last_verified_at END,
    updated_by = caller_id,
    updated_at = NOW()
  WHERE id = p_scholarship_id
  RETURNING * INTO v_row;

  INSERT INTO public.scholarship_verification_records (scholarship_id, action_type, previous_value, new_value, notes, performed_by)
  VALUES (p_scholarship_id, 'verification', prev_ver::TEXT, p_status::TEXT, p_notes, caller_id);
  RETURN v_row;
END;
$$;
ALTER FUNCTION public.set_scholarship_verification(UUID, public.verification_status, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.set_scholarship_verification(UUID, public.verification_status, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.set_scholarship_verification(UUID, public.verification_status, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_scholarship_cascade(p_scholarship_id UUID)
RETURNS TABLE(deleted_id UUID, orphaned_logo_path TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_logo_path TEXT;
BEGIN
  IF NOT public.has_admin_role(ARRAY['super_admin', 'admin']::public.admin_role[]) THEN
    RAISE EXCEPTION 'FORBIDDEN: Only admin or super_admin may delete scholarships.' USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.scholarships WHERE id = p_scholarship_id
  RETURNING id, logo_storage_path INTO deleted_id, v_logo_path;

  IF deleted_id IS NULL THEN
    RAISE EXCEPTION 'NOT_FOUND: Scholarship does not exist.' USING ERRCODE = 'P0002';
  END IF;

  IF v_logo_path IS NOT NULL AND v_logo_path <> '' THEN
    INSERT INTO public.storage_cleanup_queue (bucket_id, storage_path, reason)
    VALUES ('scholarship-logos', v_logo_path, 'scholarship_deleted');
  END IF;

  orphaned_logo_path := v_logo_path;
  RETURN NEXT;
END;
$$;
ALTER FUNCTION public.delete_scholarship_cascade(UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.delete_scholarship_cascade(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.delete_scholarship_cascade(UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.import_scholarships_batch(
  p_log_id UUID,
  p_rows JSONB,
  p_imported_by UUID,
  p_mode TEXT DEFAULT 'atomic_strict'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row JSONB;
  v_idx INTEGER := 0;
  v_inserted INTEGER := 0;
  v_updated INTEGER := 0;
  v_skipped INTEGER := 0;
  v_errors JSONB := '[]'::jsonb;
  v_title TEXT;
  v_provider TEXT;
  v_url TEXT;
  v_slug TEXT;
  v_source_id TEXT;
  v_provider_id UUID;
  v_inst_id UUID;
  v_sch_id UUID;
  v_existing_id UUID;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.has_admin_role(ARRAY['super_admin', 'admin']::public.admin_role[]) THEN
    RAISE EXCEPTION 'FORBIDDEN: admin or super_admin required.' USING ERRCODE = '42501';
  END IF;

  FOR v_row IN SELECT * FROM jsonb_array_elements(p_rows)
  LOOP
    v_idx := v_idx + 1;
    BEGIN
      v_title := NULLIF(TRIM(v_row->>'title'), '');
      v_provider := NULLIF(TRIM(v_row->>'provider'), '');
      v_url := NULLIF(TRIM(v_row->>'application_url'), '');
      v_source_id := NULLIF(TRIM(v_row->>'source_id'), '');
      v_slug := NULLIF(LOWER(TRIM(v_row->>'slug')), '');

      IF v_title IS NULL OR v_provider IS NULL OR v_url IS NULL OR v_url !~* '^https?://' THEN
        RAISE EXCEPTION 'Row % invalid: title, provider, and http/https application_url are required.', v_idx;
      END IF;

      INSERT INTO public.scholarship_providers (name, slug)
      VALUES (
        v_provider,
        trim(both '-' FROM regexp_replace(lower(v_provider), '[^a-z0-9]+', '-', 'g')) || '-' || substr(gen_random_uuid()::TEXT, 1, 6)
      )
      ON CONFLICT ((lower(trim(name)))) DO UPDATE SET updated_at = NOW()
      RETURNING id INTO v_provider_id;

      v_inst_id := NULL;
      IF NULLIF(TRIM(v_row->>'institution'), '') IS NOT NULL THEN
        INSERT INTO public.institutions (name, slug, category)
        VALUES (
          TRIM(v_row->>'institution'),
          trim(both '-' FROM regexp_replace(lower(TRIM(v_row->>'institution')), '[^a-z0-9]+', '-', 'g')) || '-' || substr(gen_random_uuid()::TEXT, 1, 6),
          COALESCE(NULLIF(v_row->>'institution_category', '')::public.institution_category, 'public_university')
        )
        ON CONFLICT ((lower(trim(name)))) DO UPDATE SET updated_at = NOW()
        RETURNING id INTO v_inst_id;
      END IF;

      IF v_slug IS NULL THEN
        v_slug := COALESCE(NULLIF(trim(both '-' FROM regexp_replace(lower(v_title), '[^a-z0-9]+', '-', 'g')), ''), 'scholarship')
          || '-' || substr(gen_random_uuid()::TEXT, 1, 6);
      END IF;

      SELECT id INTO v_existing_id FROM public.scholarships
      WHERE (v_source_id IS NOT NULL AND source_id = v_source_id)
         OR slug = v_slug
         OR (lower(trim(title)) = lower(v_title) AND provider_id = v_provider_id)
      LIMIT 1;

      IF v_existing_id IS NOT NULL THEN
        v_skipped := v_skipped + 1;
        CONTINUE;
      END IF;

      INSERT INTO public.scholarships (
        source_id, slug, title, short_description, full_description,
        geographic_scope, funding_type, application_status, gender_eligibility, verification_status,
        provider_id, institution_id, institution_specific, host_country, target_countries,
        eligibility_requirements, benefits, required_documents, application_deadline, deadline_text,
        application_url, information_url, official_source_url, is_published, import_log_id, created_by, updated_by
      ) VALUES (
        v_source_id, v_slug, v_title,
        COALESCE(NULLIF(TRIM(v_row->>'short_description'), ''), left(COALESCE(v_row->>'full_description', v_row->>'description', ''), 160)),
        COALESCE(v_row->>'full_description', v_row->>'description'),
        COALESCE(NULLIF(COALESCE(v_row->>'geographic_scope', v_row->>'scope'), '')::public.geographic_scope, 'local'),
        COALESCE(NULLIF(v_row->>'funding_type', '')::public.funding_type, 'other'),
        COALESCE(NULLIF(COALESCE(v_row->>'application_status', v_row->>'status'), '')::public.application_status, 'open'),
        COALESCE(NULLIF(v_row->>'gender_eligibility', '')::public.gender_eligibility, 'all'),
        CASE
          WHEN v_row ? 'verification_status' AND NULLIF(v_row->>'verification_status', '') IS NOT NULL
            THEN (v_row->>'verification_status')::public.verification_status
          WHEN COALESCE((v_row->>'is_verified')::BOOLEAN, FALSE)
            THEN 'verified'::public.verification_status
          ELSE 'needs_verification'::public.verification_status
        END,
        v_provider_id, v_inst_id, (v_inst_id IS NOT NULL),
        COALESCE(NULLIF(TRIM(v_row->>'host_country'), ''), 'Ghana'),
        CASE WHEN jsonb_typeof(v_row->'target_countries') = 'array'
          THEN ARRAY(SELECT jsonb_array_elements_text(v_row->'target_countries'))
          ELSE ARRAY['Ghana']::TEXT[]
        END,
        v_row->>'eligibility_requirements',
        CASE WHEN jsonb_typeof(v_row->'benefits') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(v_row->'benefits')) ELSE NULL END,
        CASE WHEN jsonb_typeof(v_row->'required_documents') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(v_row->'required_documents')) ELSE NULL END,
        NULLIF(COALESCE(v_row->>'application_deadline', v_row->>'deadline'), '')::DATE,
        v_row->>'deadline_text',
        v_url,
        NULLIF(TRIM(v_row->>'information_url'), ''),
        NULLIF(TRIM(v_row->>'official_source_url'), ''),
        COALESCE((v_row->>'is_published')::BOOLEAN, FALSE),
        p_log_id, p_imported_by, p_imported_by
      ) RETURNING id INTO v_sch_id;

      IF jsonb_typeof(v_row->'study_levels') = 'array' THEN
        INSERT INTO public.scholarship_study_levels (scholarship_id, level)
        SELECT v_sch_id, lvl::public.study_level
        FROM jsonb_array_elements_text(v_row->'study_levels') AS lvl
        ON CONFLICT DO NOTHING;
      END IF;

      v_inserted := v_inserted + 1;
    EXCEPTION WHEN OTHERS THEN
      IF p_mode = 'atomic_strict' THEN
        RAISE EXCEPTION 'IMPORT_ROW_%_FAILED: %', v_idx, SQLERRM USING ERRCODE = 'P0001';
      ELSE
        v_errors := v_errors || jsonb_build_object(
          'rowNumber', v_idx,
          'message', SQLERRM,
          'title', COALESCE(v_row->>'title', '')
        );
      END IF;
    END;
  END LOOP;

  UPDATE public.scholarship_import_logs SET
    inserted_count = v_inserted,
    updated_count  = v_updated,
    skipped_count  = v_skipped,
    error_count    = jsonb_array_length(v_errors),
    error_details  = v_errors,
    status         = CASE WHEN jsonb_array_length(v_errors) > 0 THEN 'completed_with_errors'::public.import_status ELSE 'completed'::public.import_status END,
    completed_at   = NOW()
  WHERE id = p_log_id;

  RETURN jsonb_build_object(
    'logId', p_log_id,
    'inserted', v_inserted,
    'updated', v_updated,
    'skipped', v_skipped,
    'errors', v_errors
  );
END;
$$;
ALTER FUNCTION public.import_scholarships_batch(UUID, JSONB, UUID, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.import_scholarships_batch(UUID, JSONB, UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.import_scholarships_batch(UUID, JSONB, UUID, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.merge_duplicate_scholarship(p_duplicate_id UUID, p_canonical_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_dup public.scholarships%ROWTYPE;
  v_rec RECORD;
  v_canon_trk public.application_tracking%ROWTYPE;
  v_rank_dup INTEGER;
  v_rank_canon INTEGER;
  v_merged_timeline JSONB;
  v_merged_status public.tracking_status;
BEGIN
  IF NOT public.has_admin_role(ARRAY['super_admin', 'admin']::public.admin_role[]) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_duplicate_id = p_canonical_id THEN
    RAISE EXCEPTION 'Duplicate and canonical IDs must differ.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_dup FROM public.scholarships WHERE id = p_duplicate_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Duplicate record not found.' USING ERRCODE = 'P0002'; END IF;
  PERFORM 1 FROM public.scholarships WHERE id = p_canonical_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Canonical record not found.' USING ERRCODE = 'P0002'; END IF;

  UPDATE public.saved_scholarships canon SET created_at = LEAST(canon.created_at, dup.created_at)
  FROM public.saved_scholarships dup
  WHERE canon.user_id = dup.user_id AND canon.scholarship_id = p_canonical_id AND dup.scholarship_id = p_duplicate_id;

  DELETE FROM public.saved_scholarships dup
  WHERE dup.scholarship_id = p_duplicate_id
    AND EXISTS (SELECT 1 FROM public.saved_scholarships c WHERE c.user_id = dup.user_id AND c.scholarship_id = p_canonical_id);

  UPDATE public.saved_scholarships SET scholarship_id = p_canonical_id WHERE scholarship_id = p_duplicate_id;

  FOR v_rec IN
    SELECT * FROM public.application_tracking WHERE scholarship_id = p_duplicate_id
  LOOP
    SELECT * INTO v_canon_trk FROM public.application_tracking
    WHERE user_id = v_rec.user_id AND scholarship_id = p_canonical_id FOR UPDATE;

    IF NOT FOUND THEN
      UPDATE public.application_tracking SET scholarship_id = p_canonical_id WHERE id = v_rec.id;
    ELSE
      v_rank_dup := array_position(ARRAY['withdrawn','saved','preparing','started','submitted','under_review','shortlisted','interview','unsuccessful','awarded']::public.tracking_status[], v_rec.status);
      v_rank_canon := array_position(ARRAY['withdrawn','saved','preparing','started','submitted','under_review','shortlisted','interview','unsuccessful','awarded']::public.tracking_status[], v_canon_trk.status);
      v_merged_status := CASE WHEN COALESCE(v_rank_dup,0) > COALESCE(v_rank_canon,0) THEN v_rec.status ELSE v_canon_trk.status END;

      SELECT jsonb_agg(elem ORDER BY (elem->>'date') DESC NULLS LAST) INTO v_merged_timeline
      FROM (
        SELECT DISTINCT elem FROM (
          SELECT jsonb_array_elements(v_canon_trk.timeline) AS elem
          UNION ALL
          SELECT jsonb_array_elements(v_rec.timeline) AS elem
        ) t
      ) dedup;

      UPDATE public.application_tracking SET
        status = v_merged_status,
        reference_number = COALESCE(NULLIF(v_canon_trk.reference_number,''), NULLIF(v_rec.reference_number,'')),
        submission_date = LEAST(v_canon_trk.submission_date, v_rec.submission_date),
        interview_date = COALESCE(v_canon_trk.interview_date, v_rec.interview_date),
        notes = NULLIF(TRIM(BOTH E'\n' FROM COALESCE(v_canon_trk.notes,'') || CASE WHEN NULLIF(v_rec.notes,'') IS NOT NULL AND v_rec.notes IS DISTINCT FROM v_canon_trk.notes THEN E'\n[Merged]: ' || v_rec.notes ELSE '' END), ''),
        timeline = COALESCE(v_merged_timeline, '[]'::jsonb),
        updated_at = NOW()
      WHERE id = v_canon_trk.id;

      DELETE FROM public.application_tracking WHERE id = v_rec.id;
    END IF;
  END LOOP;

  UPDATE public.analytics_events SET scholarship_id = p_canonical_id WHERE scholarship_id = p_duplicate_id;
  UPDATE public.scholarship_verification_records SET scholarship_id = p_canonical_id WHERE scholarship_id = p_duplicate_id;
  INSERT INTO public.scholarship_study_levels SELECT p_canonical_id, level FROM public.scholarship_study_levels WHERE scholarship_id = p_duplicate_id ON CONFLICT DO NOTHING;
  INSERT INTO public.scholarship_fields SELECT p_canonical_id, field_id FROM public.scholarship_fields WHERE scholarship_id = p_duplicate_id ON CONFLICT DO NOTHING;
  
INSERT INTO public.scholarship_category_assignments
SELECT p_canonical_id, category_id
FROM public.scholarship_category_assignments
WHERE scholarship_id = p_duplicate_id
ON CONFLICT DO NOTHING;

-- Preserve scholarship tags.
INSERT INTO public.scholarship_tag_assignments (
  scholarship_id,
  tag_id
)
SELECT
  p_canonical_id,
  tag_id
FROM public.scholarship_tag_assignments
WHERE scholarship_id = p_duplicate_id
ON CONFLICT (scholarship_id, tag_id) DO NOTHING;

-- Preserve destination countries.
INSERT INTO public.scholarship_destinations (
  scholarship_id,
  country_id
)
SELECT
  p_canonical_id,
  country_id
FROM public.scholarship_destinations
WHERE scholarship_id = p_duplicate_id
ON CONFLICT (scholarship_id, country_id) DO NOTHING;

-- Preserve eligible nationalities.
INSERT INTO public.scholarship_nationalities (
  scholarship_id,
  country_id
)
SELECT
  p_canonical_id,
  country_id
FROM public.scholarship_nationalities
WHERE scholarship_id = p_duplicate_id
ON CONFLICT (scholarship_id, country_id) DO NOTHING;

-- Delete the duplicate only after transferring its relationships.
DELETE FROM public.scholarships WHERE id = p_duplicate_id;

  IF v_dup.logo_storage_path IS NOT NULL AND v_dup.logo_storage_path <> '' THEN
    INSERT INTO public.storage_cleanup_queue (bucket_id, storage_path, reason)
    VALUES ('scholarship-logos', v_dup.logo_storage_path, 'duplicate_scholarship_merged');
  END IF;

  RETURN jsonb_build_object('mergedDuplicateId', p_duplicate_id, 'canonicalId', p_canonical_id);
END;
$$;
ALTER FUNCTION public.merge_duplicate_scholarship(UUID, UUID) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.merge_duplicate_scholarship(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.merge_duplicate_scholarship(UUID, UUID) TO authenticated;

CREATE OR REPLACE FUNCTION public.queue_orphan_avatar_cleanup(p_storage_path TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  caller_id UUID := auth.uid();
BEGIN
  IF caller_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHENTICATED' USING ERRCODE = '28000';
  END IF;
  IF p_storage_path IS NULL OR split_part(p_storage_path, '/', 1) <> caller_id::TEXT THEN
    RAISE EXCEPTION 'FORBIDDEN: Can only queue own avatar path.' USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.storage_cleanup_queue (bucket_id, storage_path, reason)
  VALUES ('avatars', p_storage_path, 'student_avatar_replace_cleanup_fallback');
END;
$$;
ALTER FUNCTION public.queue_orphan_avatar_cleanup(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.queue_orphan_avatar_cleanup(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.queue_orphan_avatar_cleanup(TEXT) TO authenticated;

-- Public & Admin Read RPCs (search, stats, analytics)
CREATE OR REPLACE FUNCTION public.search_scholarships(p_filters JSONB DEFAULT '{}'::jsonb)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_q TEXT := NULLIF(TRIM(p_filters->>'q'), '');
  v_scope TEXT := NULLIF(TRIM(p_filters->>'scope'), '');
  v_status TEXT := NULLIF(TRIM(p_filters->>'status'), '');
  v_funding TEXT := NULLIF(TRIM(p_filters->>'funding_type'), '');
  v_level TEXT := NULLIF(TRIM(p_filters->>'study_level'), '');
  v_field_slug TEXT := NULLIF(TRIM(p_filters->>'field_slug'), '');
  v_category_slug TEXT := NULLIF(TRIM(p_filters->>'category_slug'), '');
  v_gender TEXT := NULLIF(TRIM(p_filters->>'gender'), '');
  v_destination TEXT := NULLIF(TRIM(p_filters->>'destination'), '');
  v_inst_id UUID := NULLIF(TRIM(p_filters->>'institution_id'), '')::UUID;
  v_inst_cat TEXT := NULLIF(TRIM(p_filters->>'institution_category'), '');
  v_public_school BOOLEAN := CASE WHEN p_filters ? 'public_school_specific' THEN (p_filters->>'public_school_specific')::BOOLEAN ELSE NULL END;
  v_featured BOOLEAN := CASE WHEN p_filters ? 'featured' THEN (p_filters->>'featured')::BOOLEAN ELSE NULL END;
  v_include_unpub BOOLEAN := COALESCE((p_filters->>'include_unpublished')::BOOLEAN, FALSE) AND public.is_admin();
  v_limit INTEGER := LEAST(GREATEST(COALESCE((p_filters->>'limit')::INTEGER, 100), 1), 250);
  v_offset INTEGER := GREATEST(COALESCE((p_filters->>'offset')::INTEGER, 0), 0);
  v_sort TEXT := COALESCE(NULLIF(TRIM(p_filters->>'sort'), ''), 'deadline');
  v_items JSONB := '[]'::jsonb;
  v_total INTEGER := 0;
BEGIN
  WITH filtered AS (
    SELECT s.*
    FROM public.scholarships s
    LEFT JOIN public.scholarship_providers sp ON sp.id = s.provider_id
    LEFT JOIN public.institutions inst ON inst.id = s.institution_id
    WHERE (v_include_unpub OR s.is_published = TRUE)
      AND (v_scope IS NULL OR v_scope = 'all' OR s.geographic_scope::TEXT = v_scope OR (v_scope IN ('local','international') AND s.geographic_scope = 'both'))
      AND (
        (v_status IS NULL OR v_status = 'all' OR s.application_status::TEXT = v_status)
        AND (
          COALESCE(jsonb_typeof(p_filters->'statuses'), '') <> 'array'
          OR jsonb_array_length(p_filters->'statuses') = 0
          OR s.application_status::TEXT = ANY(ARRAY(SELECT jsonb_array_elements_text(p_filters->'statuses')))
        )
      )
      AND (
        (v_funding IS NULL OR v_funding = 'all' OR s.funding_type::TEXT = v_funding)
        AND (
          COALESCE(jsonb_typeof(p_filters->'funding_types'), '') <> 'array'
          OR jsonb_array_length(p_filters->'funding_types') = 0
          OR s.funding_type::TEXT = ANY(ARRAY(SELECT jsonb_array_elements_text(p_filters->'funding_types')))
        )
      )
      AND (v_gender IS NULL OR v_gender = 'all' OR s.gender_eligibility::TEXT = v_gender)
      AND (v_inst_id IS NULL OR s.institution_id = v_inst_id)
      AND (
        v_inst_cat IS NULL OR v_inst_cat = 'all'
        OR (v_inst_cat = 'institution_specific' AND s.institution_specific = TRUE)
        OR COALESCE(inst.category, s.institution_category)::TEXT = v_inst_cat
      )
      AND (v_public_school IS NULL OR s.public_school_specific = v_public_school)
      AND (v_featured IS NULL OR s.is_featured = v_featured)
      AND (v_destination IS NULL OR LOWER(s.host_country) = LOWER(v_destination) OR EXISTS (
        SELECT 1 FROM unnest(s.target_countries) tc WHERE LOWER(tc) = LOWER(v_destination)
      ))
      AND (
        (v_level IS NULL OR v_level = 'all' OR EXISTS (
          SELECT 1 FROM public.scholarship_study_levels ssl WHERE ssl.scholarship_id = s.id AND ssl.level::TEXT = v_level
        ))
        AND (
          COALESCE(jsonb_typeof(p_filters->'study_levels'), '') <> 'array'
          OR jsonb_array_length(p_filters->'study_levels') = 0
          OR EXISTS (
            SELECT 1 FROM public.scholarship_study_levels ssl
            WHERE ssl.scholarship_id = s.id
              AND ssl.level::TEXT = ANY(ARRAY(SELECT jsonb_array_elements_text(p_filters->'study_levels')))
          )
        )
      )
      AND (v_field_slug IS NULL OR EXISTS (
        SELECT 1 FROM public.scholarship_fields sf
        JOIN public.fields_of_study fos ON fos.id = sf.field_id
        WHERE sf.scholarship_id = s.id AND fos.slug = v_field_slug
      ))
      AND (v_category_slug IS NULL OR EXISTS (
        SELECT 1 FROM public.scholarship_category_assignments sca
        JOIN public.scholarship_categories sc ON sc.id = sca.category_id
        WHERE sca.scholarship_id = s.id AND sc.slug = v_category_slug
      ))
      AND (
        v_q IS NULL OR
        s.title ILIKE '%' || v_q || '%' OR
        COALESCE(s.short_description, '') ILIKE '%' || v_q || '%' OR
        COALESCE(sp.name, '') ILIKE '%' || v_q || '%' OR
        COALESCE(inst.name, '') ILIKE '%' || v_q || '%' OR
        COALESCE(s.host_country, '') ILIKE '%' || v_q || '%'
      )
  ),
  counted AS (
    SELECT COUNT(*)::INTEGER AS cnt FROM filtered
  ),
  ordered AS (
    SELECT f.*
    FROM filtered f
    ORDER BY
      CASE WHEN v_sort = 'newest' THEN NULL ELSE CASE WHEN f.application_status = 'open' THEN 0 WHEN f.application_status = 'rolling' THEN 1 ELSE 2 END END ASC NULLS LAST,
      CASE WHEN v_sort = 'deadline' THEN f.application_deadline END ASC NULLS LAST,
      CASE WHEN v_sort = 'title' THEN f.title END ASC NULLS LAST,
      f.created_at DESC
    LIMIT v_limit OFFSET v_offset
  ),
  hydrated AS (
    SELECT jsonb_build_object(
      'id', o.id,
      'source_id', o.source_id,
      'slug', o.slug,
      'title', o.title,
      'short_description', o.short_description,
      'full_description', o.full_description,
      'geographic_scope', o.geographic_scope,
      'funding_type', o.funding_type,
      'application_status', o.application_status,
      'gender_eligibility', o.gender_eligibility,
      'verification_status', o.verification_status,
      'provider_id', o.provider_id,
      'institution_id', o.institution_id,
      'institution_specific', o.institution_specific,
      'institution_category', o.institution_category,
      'public_school_specific', o.public_school_specific,
      'public_school_restriction_note', o.public_school_restriction_note,
      'host_country', o.host_country,
      'target_countries', o.target_countries,
      'eligibility_requirements', o.eligibility_requirements,
      'application_instructions', o.application_instructions,
      'benefits', o.benefits,
      'required_documents', o.required_documents,
      'application_process', o.application_process,
      'application_open_date', o.application_open_date,
      'application_deadline', o.application_deadline,
      'deadline_type', o.deadline_type,
      'deadline_text', o.deadline_text,
      'application_url', o.application_url,
      'information_url', o.information_url,
      'official_source_url', o.official_source_url,
      'logo_url', o.logo_url,
      'logo_storage_path', o.logo_storage_path,
      'logo_alt_text', o.logo_alt_text,
      'logo_updated_at', o.logo_updated_at,
      'last_verified_at', o.last_verified_at,
      'is_published', o.is_published,
      'is_featured', o.is_featured,
      'created_at', o.created_at,
      'updated_at', o.updated_at,
      'provider', (
        SELECT jsonb_build_object('id', p.id, 'name', p.name, 'slug', p.slug, 'website', p.website, 'logo_url', p.logo_url)
        FROM public.scholarship_providers p WHERE p.id = o.provider_id
      ),
      'institution', (
        SELECT jsonb_build_object('id', i.id, 'name', i.name, 'slug', i.slug, 'category', i.category, 'logo_url', i.logo_url)
        FROM public.institutions i WHERE i.id = o.institution_id
      ),
      'study_levels', COALESCE((
        SELECT jsonb_agg(ssl.level::TEXT ORDER BY ssl.level::TEXT)
        FROM public.scholarship_study_levels ssl WHERE ssl.scholarship_id = o.id
      ), '[]'::jsonb),
      'fields', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('id', fos.id, 'name', fos.name, 'slug', fos.slug) ORDER BY fos.name)
        FROM public.scholarship_fields sf JOIN public.fields_of_study fos ON fos.id = sf.field_id
        WHERE sf.scholarship_id = o.id
      ), '[]'::jsonb),
      'categories', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('id', sc.id, 'name', sc.name, 'slug', sc.slug) ORDER BY sc.display_order)
        FROM public.scholarship_category_assignments sca JOIN public.scholarship_categories sc ON sc.id = sca.category_id
        WHERE sca.scholarship_id = o.id
      ), '[]'::jsonb),
      'tags', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('id', st.id, 'name', st.name, 'slug', st.slug) ORDER BY st.name)
        FROM public.scholarship_tag_assignments sta JOIN public.scholarship_tags st ON st.id = sta.tag_id
        WHERE sta.scholarship_id = o.id
      ), '[]'::jsonb)
    ) AS item
    FROM ordered o
  )
  SELECT
    (SELECT cnt FROM counted),
    COALESCE((SELECT jsonb_agg(h.item) FROM hydrated h), '[]'::jsonb)
  INTO v_total, v_items;

  RETURN jsonb_build_object('total', v_total, 'items', v_items);
END;
$$;
ALTER FUNCTION public.search_scholarships(JSONB) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.search_scholarships(JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.search_scholarships(JSONB) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_public_portal_stats()
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'total', COUNT(*) FILTER (WHERE is_published = TRUE)::INTEGER,
    'open', COUNT(*) FILTER (WHERE is_published = TRUE AND application_status = 'open')::INTEGER,
    'local', COUNT(*) FILTER (WHERE is_published = TRUE AND geographic_scope IN ('local', 'both'))::INTEGER,
    'international', COUNT(*) FILTER (WHERE is_published = TRUE AND geographic_scope IN ('international', 'both'))::INTEGER,
    'verified', COUNT(*) FILTER (WHERE is_published = TRUE AND verification_status = 'verified')::INTEGER
  )
  FROM public.scholarships;
$$;
ALTER FUNCTION public.get_public_portal_stats() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_public_portal_stats() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_portal_stats() TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_admin_analytics_summary(p_period TEXT DEFAULT 'all')
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_since TIMESTAMPTZ := CASE p_period
    WHEN '7d' THEN NOW() - INTERVAL '7 days'
    WHEN '30d' THEN NOW() - INTERVAL '30 days'
    WHEN '90d' THEN NOW() - INTERVAL '90 days'
    WHEN '12m' THEN NOW() - INTERVAL '12 months'
    ELSE '-infinity'::TIMESTAMPTZ
  END;
  v_res JSONB;
BEGIN
  IF NOT public.has_admin_role(ARRAY['super_admin', 'admin']::public.admin_role[]) THEN
    RAISE EXCEPTION 'FORBIDDEN: Only admin or super_admin may view analytics.' USING ERRCODE = '42501';
  END IF;

  SELECT jsonb_build_object(
    'totalScholarships', (SELECT COUNT(*)::INTEGER FROM public.scholarships),
    'localCount', (SELECT COUNT(*)::INTEGER FROM public.scholarships WHERE geographic_scope IN ('local', 'both')),
    'internationalCount', (SELECT COUNT(*)::INTEGER FROM public.scholarships WHERE geographic_scope IN ('international', 'both')),
    'openCount', (SELECT COUNT(*)::INTEGER FROM public.scholarships WHERE application_status = 'open'),
    'closedCount', (SELECT COUNT(*)::INTEGER FROM public.scholarships WHERE application_status = 'closed'),
    'rollingCount', (SELECT COUNT(*)::INTEGER FROM public.scholarships WHERE application_status = 'rolling'),
    'archivedCount', (SELECT COUNT(*)::INTEGER FROM public.scholarships WHERE application_status = 'archived'),
    'unpublishedCount', (SELECT COUNT(*)::INTEGER FROM public.scholarships WHERE is_published = FALSE),
    'unverifiedCount', (SELECT COUNT(*)::INTEGER FROM public.scholarships WHERE verification_status <> 'verified'),
    'viewsCount', (SELECT COUNT(*)::INTEGER FROM public.analytics_events WHERE event_type = 'view' AND created_at >= v_since),
    'savesCount', (SELECT COUNT(*)::INTEGER FROM public.analytics_events WHERE event_type = 'save' AND created_at >= v_since),
    'applyClicks', (SELECT COUNT(*)::INTEGER FROM public.analytics_events WHERE event_type = 'apply_click' AND created_at >= v_since),
    'statusCounts', COALESCE((
      SELECT jsonb_object_agg(st, cnt) FROM (
        SELECT application_status::TEXT AS st, COUNT(*)::INTEGER AS cnt
        FROM public.scholarships GROUP BY application_status
      ) t
    ), '{}'::jsonb),
    'levelCounts', COALESCE((
      SELECT jsonb_object_agg(lvl, cnt) FROM (
        SELECT level::TEXT AS lvl, COUNT(*)::INTEGER AS cnt
        FROM public.scholarship_study_levels GROUP BY level
      ) t
    ), '{}'::jsonb),
    'fundingCounts', COALESCE((
      SELECT jsonb_object_agg(ft, cnt) FROM (
        SELECT funding_type::TEXT AS ft, COUNT(*)::INTEGER AS cnt
        FROM public.scholarships GROUP BY funding_type
      ) t
    ), '{}'::jsonb),
    'institutionCounts', COALESCE((
      SELECT jsonb_object_agg(inst_name, cnt) FROM (
        SELECT COALESCE(i.name, 'General / National') AS inst_name, COUNT(*)::INTEGER AS cnt
        FROM public.scholarships s LEFT JOIN public.institutions i ON i.id = s.institution_id
        GROUP BY 1 ORDER BY cnt DESC LIMIT 12
      ) t
    ), '{}'::jsonb),
    'providerCounts', COALESCE((
      SELECT jsonb_object_agg(prov_name, cnt) FROM (
        SELECT COALESCE(p.name, 'Unassigned') AS prov_name, COUNT(*)::INTEGER AS cnt
        FROM public.scholarships s LEFT JOIN public.scholarship_providers p ON p.id = s.provider_id
        GROUP BY 1 ORDER BY cnt DESC LIMIT 12
      ) t
    ), '{}'::jsonb),
    'topSearchTerms', COALESCE((
      SELECT jsonb_agg(jsonb_build_array(term, cnt)) FROM (
        SELECT LOWER(TRIM(COALESCE(search_query, metadata->>'query'))) AS term, COUNT(*)::INTEGER AS cnt
        FROM public.analytics_events
        WHERE event_type = 'search' AND created_at >= v_since
          AND NULLIF(TRIM(COALESCE(search_query, metadata->>'query')), '') IS NOT NULL
        GROUP BY 1 ORDER BY cnt DESC LIMIT 10
      ) t
    ), '[]'::jsonb)
  ) INTO v_res;

  RETURN v_res;
END;
$$;
ALTER FUNCTION public.get_admin_analytics_summary(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_admin_analytics_summary(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_admin_analytics_summary(TEXT) TO authenticated;

-- ---------------------------------------------------------------------
-- 7. REVOKE OVERLY BROAD LEGACY GRANTS & APPLY MINIMAL EXPLICIT GRANTS
-- ---------------------------------------------------------------------
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE SELECT ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON ROUTINES FROM anon, authenticated;

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, anon, authenticated;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

-- Explicit minimal table privileges: ZERO client INSERT/UPDATE/DELETE on scholarships & join tables!
GRANT SELECT ON public.scholarships, public.scholarship_study_levels, public.scholarship_fields,
  public.scholarship_category_assignments, public.scholarship_tag_assignments,
  public.scholarship_destinations, public.scholarship_nationalities,
  public.countries, public.site_settings TO anon, authenticated;

GRANT SELECT ON public.scholarship_providers, public.institutions,
  public.fields_of_study, public.scholarship_categories, public.scholarship_tags TO anon, authenticated;
GRANT INSERT, UPDATE, DELETE ON public.scholarship_providers, public.institutions,
  public.fields_of_study, public.scholarship_categories, public.scholarship_tags, public.site_settings TO authenticated;

-- Students can read their own profiles and update approved profile fields only.
GRANT SELECT ON public.student_profiles TO authenticated;

GRANT UPDATE (
  full_name,
  nationality,
  country_of_residence,
  current_level,
  institution,
  field_of_study,
  gpa,
  gender,
  preferred_destination,
  graduation_year,
  avatar_url,
  avatar_storage_path
) ON public.student_profiles TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.saved_scholarships TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.application_tracking TO authenticated;
GRANT SELECT ON public.admin_users, public.scholarship_verification_records, public.scholarship_import_logs,
  public.analytics_events, public.storage_cleanup_queue TO authenticated;
GRANT SELECT, UPDATE ON public.email_subscriptions, public.contact_inquiries TO authenticated;

GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;

GRANT EXECUTE ON FUNCTION public.has_admin_role(public.admin_role[]) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_admin() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_super_admin() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.upsert_scholarship_full(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_scholarship_publication(UUID, BOOLEAN, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_scholarship_verification(UUID, public.verification_status, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.delete_scholarship_cascade(UUID) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.import_scholarships_batch(UUID, JSONB, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.merge_duplicate_scholarship(UUID, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION public.queue_orphan_avatar_cleanup(TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.search_scholarships(JSONB) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_portal_stats() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_analytics_summary(TEXT) TO authenticated;

-- ---------------------------------------------------------------------
-- 8. ROW LEVEL SECURITY POLICIES (EVERY TABLE IN SCHEMA PUBLIC)
-- ---------------------------------------------------------------------
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'countries','fields_of_study','scholarship_categories','scholarship_tags',
    'scholarship_providers','institutions','admin_users','scholarship_import_logs',
    'scholarships','scholarship_study_levels','scholarship_fields',
    'scholarship_category_assignments','scholarship_tag_assignments',
    'scholarship_destinations','scholarship_nationalities','student_profiles',
    'saved_scholarships','application_tracking','scholarship_verification_records',
    'analytics_events','site_settings','email_subscriptions','contact_inquiries',
    'storage_cleanup_queue','rate_limit_buckets'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- Scholarships & child joins: SELECT-only via RLS; writes restricted to RPCs
CREATE POLICY "scholarships_select" ON public.scholarships FOR SELECT
  USING (is_published = TRUE OR public.is_admin());
CREATE POLICY "study_levels_select" ON public.scholarship_study_levels FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.scholarships s WHERE s.id = scholarship_id AND (s.is_published = TRUE OR public.is_admin())));
CREATE POLICY "fields_join_select" ON public.scholarship_fields FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.scholarships s WHERE s.id = scholarship_id AND (s.is_published = TRUE OR public.is_admin())));
CREATE POLICY "cat_assign_select" ON public.scholarship_category_assignments FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.scholarships s WHERE s.id = scholarship_id AND (s.is_published = TRUE OR public.is_admin())));
CREATE POLICY "tag_assign_select" ON public.scholarship_tag_assignments FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.scholarships s WHERE s.id = scholarship_id AND (s.is_published = TRUE OR public.is_admin())));
CREATE POLICY "dest_select" ON public.scholarship_destinations FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.scholarships s WHERE s.id = scholarship_id AND (s.is_published = TRUE OR public.is_admin())));
CREATE POLICY "nat_select" ON public.scholarship_nationalities FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.scholarships s WHERE s.id = scholarship_id AND (s.is_published = TRUE OR public.is_admin())));

-- Reference & taxonomy tables
CREATE POLICY "countries_select" ON public.countries FOR SELECT USING (TRUE);
CREATE POLICY "providers_select" ON public.scholarship_providers FOR SELECT USING (TRUE);
CREATE POLICY "providers_admin_write" ON public.scholarship_providers FOR ALL TO authenticated
  USING (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]))
  WITH CHECK (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]));
CREATE POLICY "institutions_select" ON public.institutions FOR SELECT USING (TRUE);
CREATE POLICY "institutions_admin_write" ON public.institutions FOR ALL TO authenticated
  USING (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]))
  WITH CHECK (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]));
CREATE POLICY "fields_select" ON public.fields_of_study FOR SELECT USING (TRUE);
CREATE POLICY "fields_admin_write" ON public.fields_of_study FOR ALL TO authenticated
  USING (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]))
  WITH CHECK (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]));
CREATE POLICY "categories_select" ON public.scholarship_categories FOR SELECT USING (TRUE);
CREATE POLICY "categories_admin_write" ON public.scholarship_categories FOR ALL TO authenticated
  USING (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]))
  WITH CHECK (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]));
CREATE POLICY "tags_select" ON public.scholarship_tags FOR SELECT USING (TRUE);
CREATE POLICY "tags_admin_write" ON public.scholarship_tags FOR ALL TO authenticated
  USING (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]))
  WITH CHECK (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]));

-- Student profiles, saved scholarships, application tracking
CREATE POLICY "profiles_select_own_or_admin" ON public.student_profiles FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]));

CREATE POLICY "profiles_update_own" ON public.student_profiles FOR UPDATE TO authenticated
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

CREATE POLICY "saved_own" ON public.saved_scholarships FOR ALL TO authenticated
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
CREATE POLICY "tracking_own" ON public.application_tracking FOR ALL TO authenticated
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

-- Admin roster, audit, imports, analytics, cleanup, settings, intake
CREATE POLICY "admin_users_read" ON public.admin_users FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR public.is_super_admin());
CREATE POLICY "verif_records_read" ON public.scholarship_verification_records FOR SELECT TO authenticated
  USING (public.is_admin());
CREATE POLICY "import_logs_read" ON public.scholarship_import_logs FOR SELECT TO authenticated
  USING (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]));
CREATE POLICY "analytics_read" ON public.analytics_events FOR SELECT TO authenticated
  USING (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]));
CREATE POLICY "cleanup_queue_read" ON public.storage_cleanup_queue FOR SELECT TO authenticated
  USING (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]));

CREATE POLICY "settings_select" ON public.site_settings FOR SELECT
  USING (is_public = TRUE OR public.is_admin());
CREATE POLICY "settings_super_admin_write" ON public.site_settings FOR ALL TO authenticated
  USING (public.is_super_admin()) WITH CHECK (public.is_super_admin());

CREATE POLICY "subscriptions_read" ON public.email_subscriptions FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR lower(email) = lower(auth.jwt()->>'email') OR public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]));
CREATE POLICY "subscriptions_update_own" ON public.email_subscriptions FOR UPDATE TO authenticated
  USING (user_id = auth.uid() OR lower(email) = lower(auth.jwt()->>'email'))
  WITH CHECK (user_id = auth.uid() OR lower(email) = lower(auth.jwt()->>'email'));

CREATE POLICY "contact_admin_read" ON public.contact_inquiries FOR SELECT TO authenticated
  USING (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]));
CREATE POLICY "contact_admin_update" ON public.contact_inquiries FOR UPDATE TO authenticated
  USING (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]))
  WITH CHECK (public.has_admin_role(ARRAY['super_admin','admin']::public.admin_role[]));

-- ---------------------------------------------------------------------
-- 9. STORAGE BUCKET HARDENING & OBJECT POLICY LOCKDOWN
-- ---------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'storage' AND table_name = 'buckets') THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    VALUES
      ('scholarship-logos', 'scholarship-logos', true, 5242880, ARRAY['image/png', 'image/jpeg', 'image/webp']),
      ('avatars', 'avatars', true, 5242880, ARRAY['image/png', 'image/jpeg', 'image/webp'])
    ON CONFLICT (id) DO UPDATE SET
      public = EXCLUDED.public,
      file_size_limit = EXCLUDED.file_size_limit,
      allowed_mime_types = EXCLUDED.allowed_mime_types;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'storage' AND table_name = 'objects') THEN
    DROP POLICY IF EXISTS "Public Access: View scholarship logos" ON storage.objects;
    DROP POLICY IF EXISTS "Admin Access: Upload scholarship logos" ON storage.objects;
    DROP POLICY IF EXISTS "Admin Access: Update scholarship logos" ON storage.objects;
    DROP POLICY IF EXISTS "Admin Access: Delete scholarship logos" ON storage.objects;
    DROP POLICY IF EXISTS "Direct Upload: scholarship logos" ON storage.objects;
    DROP POLICY IF EXISTS "Direct Update: scholarship logos" ON storage.objects;
    DROP POLICY IF EXISTS "Direct Delete: scholarship logos" ON storage.objects;
    DROP POLICY IF EXISTS "Public Access: View avatars" ON storage.objects;
    DROP POLICY IF EXISTS "User Access: Upload own avatar" ON storage.objects;
    DROP POLICY IF EXISTS "User Access: Update own avatar" ON storage.objects;
    DROP POLICY IF EXISTS "User Access: Delete own avatar" ON storage.objects;
    DROP POLICY IF EXISTS "Public Read: scholarship-logos" ON storage.objects;
    DROP POLICY IF EXISTS "Public Read: avatars" ON storage.objects;
    DROP POLICY IF EXISTS "Owner Insert: avatars" ON storage.objects;
    DROP POLICY IF EXISTS "Owner Update: avatars" ON storage.objects;
    DROP POLICY IF EXISTS "Owner Delete: avatars" ON storage.objects;

    REVOKE ALL ON storage.objects FROM anon, authenticated;
    GRANT SELECT ON storage.objects TO anon, authenticated;
    GRANT INSERT, UPDATE, DELETE ON storage.objects TO authenticated;

    CREATE POLICY "Public Read: scholarship-logos"
      ON storage.objects FOR SELECT
      USING (bucket_id = 'scholarship-logos');

    CREATE POLICY "Public Read: avatars"
      ON storage.objects FOR SELECT
      USING (bucket_id = 'avatars');

    CREATE POLICY "Owner Insert: avatars"
      ON storage.objects FOR INSERT TO authenticated
      WITH CHECK (bucket_id = 'avatars' AND (storage.foldername(name))[1] = auth.uid()::text);

    CREATE POLICY "Owner Update: avatars"
      ON storage.objects FOR UPDATE TO authenticated
      USING (bucket_id = 'avatars' AND (storage.foldername(name))[1] = auth.uid()::text);

    CREATE POLICY "Owner Delete: avatars"
      ON storage.objects FOR DELETE TO authenticated
      USING (bucket_id = 'avatars' AND (storage.foldername(name))[1] = auth.uid()::text);
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- 10. SUPABASE REALTIME PUBLICATION
-- ---------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.scholarships;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
    BEGIN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.site_settings;
    EXCEPTION WHEN duplicate_object THEN NULL;
    END;
  END IF;
END $$;
