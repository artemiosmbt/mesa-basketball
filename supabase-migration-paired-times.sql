-- Paired times (src/lib/paired-times.ts): a group and a private at the same
-- date, time, trainer and location — whichever is booked first takes the time.
--
-- paired_time_claims is the lock that makes that rule hold when two people
-- book the two sides at the same moment. A booking for one side inserts (or
-- refreshes) the row for its pair first; the primary key means only one side
-- can hold it. The other side may take it over only once the holder has no
-- active booking left and its claim is more than 2 minutes old (the time
-- between claiming and the booking row being written). Nothing ever needs to
-- release it: a claim with no bookings behind it simply stops counting.
CREATE TABLE IF NOT EXISTS paired_time_claims (
  pair_key text PRIMARY KEY,
  side text NOT NULL CHECK (side IN ('group', 'private')),
  claim_token uuid NOT NULL,
  claimed_at timestamptz NOT NULL DEFAULT now()
);

-- One text to the owner per clash (both sides booked after a sheet edit).
-- The row is removed once the clash is gone, so a later clash texts again.
CREATE TABLE IF NOT EXISTS paired_time_clash_alerts (
  pair_key text PRIMARY KEY,
  alerted_at timestamptz NOT NULL DEFAULT now()
);

-- Same as every table here: only the API routes (service role) read or write these.
ALTER TABLE paired_time_claims ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.paired_time_claims TO service_role;
ALTER TABLE paired_time_clash_alerts ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.paired_time_clash_alerts TO service_role;
