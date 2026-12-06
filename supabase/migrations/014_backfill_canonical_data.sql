-- =====================================================================
-- GHANA SCHOLARSHIP PORTAL — NON-DESTRUCTIVE CANONICAL BACKFILL
-- Migration: 014_backfill_canonical_data.sql
-- Purpose:
--   Stage A Backfill Only (100% Non-Destructive & Idempotent):
--   1. Coalesce legacy compatibility columns into canonical scholarship columns.
--   2. Remap legacy tracking_status values ('tracking' -> 'saved', 'applied' -> 'submitted', 'rejected' -> 'unsuccessful').
--   3. Backfill student_profiles.email from auth.users, student_gender, saved_scholarships.created_at, and analytics columns.
--   4. Copy historical verification_history / scholarship_status_history into scholarship_verification_records.
--   5. Copy historical import_batches / import_errors into scholarship_import_logs.
--   6. Seed default curated scholarship_categories and public site_settings if absent.
--   7. Run non-destructive verification assertions.
-- =====================================================================

-- 1. Coalesce scholarship compatibility columns safely into canonical fields
UPDATE public.scholarships
SET
  title = COALESCE(NULLIF(TRIM(title), ''), NULLIF(TRIM(name), ''), slug),
  application_status = COALESCE(
    application_status,
    NULLIF(TRIM(status), '')::public.application_status,
    'unannounced'::public.application_status
  ),
  geographic_scope = COALESCE(
    geographic_scope,
    NULLIF(TRIM(scope), '')::public.geographic_scope,
    'local'::public.geographic_scope
  ),
  application_deadline = COALESCE(application_deadline, deadline),
  verification_status = CASE
    WHEN is_verified = TRUE AND (verification_status IS NULL OR verification_status = 'needs_verification')
      THEN 'verified'::public.verification_status
    ELSE COALESCE(verification_status, 'needs_verification'::public.verification_status)
  END,
  institution_category = CASE
  WHEN institution_category IS NULL
    OR institution_category = 'other'::public.institution_category
  THEN COALESCE(
    institution_category_restriction,
    institution_category,
    'other'::public.institution_category
  )
  ELSE institution_category
END
WHERE title IS NULL
   OR TRIM(title) = ''
   OR application_status IS NULL
   OR geographic_scope IS NULL
   OR (is_verified = TRUE AND verification_status = 'needs_verification')
   OR (application_deadline IS NULL AND deadline IS NOT NULL)
   OR (
  institution_category_restriction IS NOT NULL
  AND (
    institution_category IS NULL
    OR institution_category = 'other'::public.institution_category
  )
  AND institution_category IS DISTINCT FROM institution_category_restriction
);

-- 2. Remap legacy tracking_status enum values safely without dropping enum labels yet
UPDATE public.application_tracking
SET status = CASE status::TEXT
  WHEN 'tracking' THEN 'saved'::public.tracking_status
  WHEN 'applied'  THEN 'submitted'::public.tracking_status
  WHEN 'rejected' THEN 'unsuccessful'::public.tracking_status
  ELSE status
END
WHERE status::TEXT IN ('tracking', 'applied', 'rejected');

-- 3. Backfill student_profiles email from authoritative auth.users + saved_scholarships + analytics
UPDATE public.student_profiles sp
SET
  email = COALESCE(au.email, sp.email, ''),
  gender = COALESCE(sp.gender, 'prefer_not_to_say'::public.student_gender)
FROM auth.users au
WHERE sp.user_id = au.id
  AND (
    sp.email IS NULL
    OR sp.email = ''
    OR sp.email IS DISTINCT FROM au.email
    OR sp.gender IS NULL
  );

UPDATE public.admin_users adu
SET
  email = COALESCE(au.email, adu.email, ''),
  full_name = COALESCE(NULLIF(TRIM(adu.full_name), ''), NULLIF(TRIM(au.raw_user_meta_data->>'full_name'), ''), split_part(COALESCE(au.email, 'admin'), '@', 1))
FROM auth.users au
WHERE adu.user_id = au.id
  AND (adu.email IS NULL OR adu.email = '' OR adu.full_name IS NULL OR adu.full_name = '');

UPDATE public.saved_scholarships
SET created_at = saved_at
WHERE saved_at IS NOT NULL
  AND created_at IS DISTINCT FROM saved_at;

UPDATE public.analytics_events
SET
  session_hash = COALESCE(session_hash, session_id),
  search_query = COALESCE(search_query, query)
WHERE (session_hash IS NULL AND session_id IS NOT NULL)
   OR (search_query IS NULL AND query IS NOT NULL);

-- 4. Archive historical verification_history & scholarship_status_history idempotently
INSERT INTO public.scholarship_verification_records (id, scholarship_id, action_type, previous_value, new_value, notes, performed_by, created_at)
SELECT
  vh.id,
  vh.scholarship_id,
  'verification',
  vh.previous_status::TEXT,
  vh.new_status::TEXT,
  vh.notes,
  vh.verified_by,
  COALESCE(vh.created_at, NOW())
FROM public.verification_history vh
WHERE NOT EXISTS (
  SELECT 1 FROM public.scholarship_verification_records r WHERE r.id = vh.id
);

INSERT INTO public.scholarship_verification_records (id, scholarship_id, action_type, previous_value, new_value, notes, performed_by, created_at)
SELECT
  sh.id,
  sh.scholarship_id,
  'status_change',
  sh.previous_status::TEXT,
  sh.new_status::TEXT,
  sh.reason,
  sh.changed_by,
  COALESCE(sh.created_at, NOW())
FROM public.scholarship_status_history sh
WHERE NOT EXISTS (
  SELECT 1 FROM public.scholarship_verification_records r WHERE r.id = sh.id
);

-- 5. Archive historical import_batches + import_errors into scholarship_import_logs idempotently
INSERT INTO public.scholarship_import_logs (id, filename, total_rows, inserted_count, skipped_count, error_count, error_details, status, imported_by, created_at, completed_at)
SELECT
  ib.id,
  ib.filename,
  ib.total_rows,
  ib.imported,
  ib.skipped,
  ib.errors,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object('rowNumber', ie.row_number, 'field', ie.field, 'message', ie.error_message) ORDER BY ie.row_number)
    FROM public.import_errors ie WHERE ie.batch_id = ib.id
  ), '[]'::jsonb),
  ib.status,
  ib.created_by,
  COALESCE(ib.created_at, NOW()),
  ib.completed_at
FROM public.import_batches ib
WHERE NOT EXISTS (
  SELECT 1 FROM public.scholarship_import_logs l WHERE l.id = ib.id
);

-- 6. Seed default curated scholarship_categories & public site_settings
INSERT INTO public.scholarship_categories (name, slug, description, icon_name, display_order) VALUES
  ('Undergraduate Scholarships', 'undergraduate', 'Tuition and maintenance awards for Ghanaian undergraduate students.', 'GraduationCap', 1),
  ('Postgraduate & Masters', 'postgraduate', 'Masters and postgraduate scholarships in Ghana and abroad.', 'BookOpen', 2),
  ('PhD & Research Fellowships', 'phd', 'Doctoral, research, and academic fellowships.', 'Microscope', 3),
  ('Women in STEM & Leadership', 'women', 'Scholarships dedicated to empowering Ghanaian women and girls.', 'Award', 4),
  ('Government & Public Sector', 'government', 'GETFund, Scholarship Secretariat, GNPC, and bilingual public awards.', 'Landmark', 5),
  ('International Study Abroad', 'study-abroad', 'Fully funded and partial overseas study schemes for Ghanaians.', 'Globe', 6),
  ('SHS, TVET & Vocational', 'shs-vocational', 'Senior High School, diploma, and technical/vocational awards.', 'Wrench', 7)
ON CONFLICT (slug) DO NOTHING;

INSERT INTO public.site_settings (key, value, is_public) VALUES
  ('portal_identity', '{"siteName":"Ghana Scholarship Portal","tagline":"Verified Scholarships & Financial Aid for Ghanaian Students","contactEmail":"support@ghanascholarshipportal.org"}'::jsonb, TRUE),
  ('feature_flags', '{"realtimeEnabled":true,"publicIntakeEnabled":true,"turnstileEnabled":false}'::jsonb, TRUE),
  ('import_defaults', '{"defaultMode":"atomic_strict","requireVerifiedUrls":true}'::jsonb, FALSE)
ON CONFLICT (key) DO NOTHING;

-- 7. Verification Gate Assertions
DO $$
DECLARE
  v_null_titles INTEGER;
  v_null_slugs INTEGER;
  v_bad_tracking INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_null_titles FROM public.scholarships WHERE title IS NULL OR TRIM(title) = '';
  SELECT COUNT(*) INTO v_null_slugs FROM public.scholarships WHERE slug IS NULL OR TRIM(slug) = '';
  SELECT COUNT(*) INTO v_bad_tracking FROM public.application_tracking WHERE status::TEXT IN ('tracking', 'applied', 'rejected');

  IF v_null_titles > 0 THEN
    RAISE EXCEPTION 'BACKFILL_ASSERTION_FAILED: % scholarship rows still have empty title.', v_null_titles;
  END IF;
  IF v_null_slugs > 0 THEN
    RAISE EXCEPTION 'BACKFILL_ASSERTION_FAILED: % scholarship rows have empty slug.', v_null_slugs;
  END IF;
  IF v_bad_tracking > 0 THEN
    RAISE EXCEPTION 'BACKFILL_ASSERTION_FAILED: % tracking rows still use deprecated status values.', v_bad_tracking;
  END IF;
END $$;
