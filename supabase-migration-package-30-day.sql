-- Packages bought from 2026-12-13 on last 30 days from purchase instead of a
-- calendar month (see src/lib/package-window.ts).
--
-- Existing packages are NOT touched: their new columns stay NULL, which the
-- code reads as "calendar month in month_year", exactly as before.

ALTER TABLE monthly_packages ADD COLUMN IF NOT EXISTS starts_on date;
ALTER TABLE monthly_packages ADD COLUMN IF NOT EXISTS expires_on date;

-- The old rule allowed one package per client per calendar month. A 30-day
-- package can be followed by another as soon as it's used up, even in the
-- same month, so that index goes. Two checkouts at once for the same client
-- are still blocked: only one unpaid checkout per email can exist.
DROP INDEX IF EXISTS monthly_packages_active_pending_unique;
CREATE UNIQUE INDEX IF NOT EXISTS monthly_packages_one_pending_checkout
ON monthly_packages (lower(email))
WHERE status = 'pending_payment';
