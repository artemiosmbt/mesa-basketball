-- Sheet/booking mismatches (src/lib/sheet-mismatch.ts): a row deleted from
-- the schedule sheet never cancels or refunds anyone (owner's rule,
-- 2026-12-17); the owner gets one text per booking instead. One row here per
-- booking already texted about, removed once it's fixed (so it texts again
-- only if the same mismatch comes back).
CREATE TABLE IF NOT EXISTS sheet_mismatch_alerts (
  alert_key text PRIMARY KEY,
  alerted_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE sheet_mismatch_alerts ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sheet_mismatch_alerts TO service_role;
