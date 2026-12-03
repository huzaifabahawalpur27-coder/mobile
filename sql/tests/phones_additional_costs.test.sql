-- Check: phones.additional_costs exists after a from-scratch build, so
-- record_phone_purchase() can store a phone's extra costs.
-- Run by scripts/db_test.sh against a database built by scripts/db_build.sh.
\set ON_ERROR_STOP on
DO $$
BEGIN
  ASSERT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'phones' AND column_name = 'additional_costs'
  ), 'phones.additional_costs column exists';
END $$;
