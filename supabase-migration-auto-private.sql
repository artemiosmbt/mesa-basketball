-- Auto-opened privates (src/lib/auto-private.ts): when a group has no
-- sign-ups 24 hours before it starts, a private opens at the same time and
-- is added to the Private Slots sheet. One row here per auto-opened private:
-- the primary key makes sure only one request ever writes its sheet row, and
-- written_at lets the site tell "the sheet hasn't caught up yet" from "the
-- owner removed the row" (then it's never offered or added again).
CREATE TABLE IF NOT EXISTS auto_private_slots (
  slot_key text PRIMARY KEY,
  slot_date text NOT NULL,
  start_time text NOT NULL,
  end_time text NOT NULL,
  location text NOT NULL,
  trainer text NOT NULL,
  state text NOT NULL CHECK (state IN ('writing', 'written', 'failed')),
  claim_token uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  written_at timestamptz,
  sheet_row integer,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE auto_private_slots ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.auto_private_slots TO service_role;
