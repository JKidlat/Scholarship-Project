-- =====================================================================
-- GHANA SCHOLARSHIP PORTAL — GATED POST-CUTOVER LEGACY COMPATIBILITY CLEANUP
-- Migration: 015_cleanup_legacy_compat.sql
--
-- WARNING / APPROVAL GATE:
--   DO NOT EXECUTE THIS SCRIPT AUTOMATICALLY ON LIVE PRODUCTION.
--   Run ONLY after:
--     1. Migrations 013 & 014 are live and verified;
--     2. 4-way data reconciliation is approved by Lead Administrator;
--     3. Firebase Hosting production cutover has passed observation period;
--     4. Legacy Express backend & compatibility queries are decommissioned;
--     5. Explicit approval is granted to remove legacy columns/tables.
-- =====================================================================

-- 1. Verify canonical backfill is intact before removing legacy compatibility artifacts
DO $$
DECLARE
  v_missing_titles INTEGER;
BEGIN
  SELECT COUNT(*) INTO v_missing_titles FROM public.scholarships WHERE title IS NULL OR TRIM(title) = '';
  IF v_missing_titles > 0 THEN
    RAISE EXCEPTION 'ABORT_CLEANUP: % scholarships missing canonical title. Verify 014 backfill before cleanup.', v_missing_titles;
  END IF;
END $$;

-- 2. Remove legacy compatibility sync trigger & function from 009
DROP TRIGGER IF EXISTS trigger_sync_scholarship_compat ON public.scholarships;
DROP FUNCTION IF EXISTS public.sync_scholarship_compat_columns() CASCADE;

-- 3. Drop legacy full-text index referencing `name` (013 already created idx_scholarships_fts_v2)
DROP INDEX IF EXISTS public.idx_scholarships_fts;

-- 4. Remove deprecated alias columns on public.scholarships
ALTER TABLE public.scholarships
  DROP COLUMN IF EXISTS name,
  DROP COLUMN IF EXISTS status,
  DROP COLUMN IF EXISTS scope,
  DROP COLUMN IF EXISTS deadline,
  DROP COLUMN IF EXISTS is_verified,
  DROP COLUMN IF EXISTS institution_category_restriction;

-- 5. Remove deprecated alias columns on analytics_events & saved_scholarships
ALTER TABLE public.analytics_events
  DROP COLUMN IF EXISTS session_id,
  DROP COLUMN IF EXISTS query;

ALTER TABLE public.saved_scholarships
  DROP COLUMN IF EXISTS saved_at;

-- 6. Remove superseded legacy audit & import tables (already archived into unified tables in 014)
DROP TABLE IF EXISTS public.import_errors CASCADE;
DROP TABLE IF EXISTS public.import_batches CASCADE;
DROP TABLE IF EXISTS public.verification_history CASCADE;
DROP TABLE IF EXISTS public.scholarship_status_history CASCADE;
