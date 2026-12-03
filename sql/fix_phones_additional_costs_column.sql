-- Ensures the phones table has the additional_costs column.
--
-- Why: the canonical phones schema (sql/phase_3_imei_inventory_and_purchases.sql)
-- defines additional_costs, but that file uses CREATE TABLE IF NOT EXISTS and runs
-- AFTER COMPLETE_SUPABASE_SETUP.sql, whose earlier phones definition omits the column.
-- So the IF NOT EXISTS create is a no-op and the column was never added when building
-- from nothing. The only script that added it (FIX_RLS_DATA_ACCESS.sql) is a superseded
-- one-off that is not in MIGRATION_ORDER.txt. record_phone_purchase() inserts into
-- additional_costs, so every phone purchase failed on a from-scratch database.
--
-- Safe to re-run: IF NOT EXISTS leaves an existing column untouched.
ALTER TABLE public.phones
  ADD COLUMN IF NOT EXISTS additional_costs NUMERIC(15,2) NOT NULL DEFAULT 0;
