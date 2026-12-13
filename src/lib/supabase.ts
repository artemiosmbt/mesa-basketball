import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { sendAdminSMS } from "@/lib/sms";
import { REFERRAL_PROGRAM_ENABLED, REFERRAL_CREDIT_REDEMPTION_ENABLED } from "@/lib/feature-flags";
import { trainerNamesMatch } from "@/lib/trainers";
import { normalizeSessionLabelForComparison as normLabel, mergeAthleteAfterBooking, defaultGroupsForGradeGender, canonicalGroupForLabel } from "@/lib/group-matching";
import { regGroupKey } from "@/lib/weekly-schedule-matching";
import { athleteMatchesName, normalizedAthleteName, type Athlete, type CanonicalGroupId } from "@/lib/athletes";
import { fetchAllRows } from "@/lib/fetch-all";
import { packageFirstDay, packageLastDay, packageHasEnded, packagesCoveringDate, packagePeriodLabel, formatYmdLong, rollingWindowFromPurchase, sessionDateYmd } from "@/lib/package-window";

let _supabase: SupabaseClient | null = null;

function getSupabase(): SupabaseClient {
  if (!_supabase) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) throw new Error("Supabase not configured");
    _supabase = createClient(url, key, { auth: { persistSession: false } });
  }
  return _supabase;
}

export interface Registration {
  id: string;
  created_at: string;
  parent_name: string;
  email: string;
  phone: string;
  kids: string;
  type: string;
  session_details: string;
  total_participants: number;
  booked_date: string | null;
  booked_start_time: string | null;
  booked_end_time: string | null;
  booked_location: string | null;
  booked_group: string | null;
  booked_trainer: string | null;
  status: string;
  manage_token: string;
  referral_code: string | null;
  is_free: boolean;
  used_referral_credit?: boolean;
  session_price: number | null;
  is_full_camp: boolean;
  sms_consent?: boolean;
  admin_change_at?: string | null;
  is_paid?: boolean;
  is_late_cancel?: boolean;
  cancel_fee_settled?: boolean;
  camp_day_late_fee?: number;
  camp_day_refund_issued?: number;
  camp_drop_in_rate?: number | null;
  applied_account_credit?: number;
  booking_batch_id?: string | null;
  stripe_checkout_session_id?: string | null;
  stripe_payment_intent_id?: string | null;
  stripe_customer_id?: string | null;
  stripe_refund_id?: string | null;
  package_id?: string | null;
  is_bulk_discounted?: boolean;
  full_session_price?: number | null;
}

export async function addRegistration(data: {
  parentName: string;
  email: string;
  phone: string;
  kids: string;
  type: string;
  sessionDetails: string;
  totalParticipants: number;
  bookedDate?: string;
  bookedStartTime?: string;
  bookedEndTime?: string;
  bookedLocation?: string;
  bookedGroup?: string;
  bookedTrainer?: string;
  usedReferralCredit?: boolean;
  isFree?: boolean;
  sessionPrice?: number;
  // The undiscounted price this session would cost with no volume discount —
  // see supabase-migration-full-session-price.sql. Only meaningful for
  // weekly sessions; carried forward on a same-batch reschedule so a later
  // cancellation's tier true-up (computeBulkWeeklySettlement) never has to
  // guess it.
  fullSessionPrice?: number;
  // Set when a reschedule needs real money to move before the new booking is
  // confirmed (see the Stripe reschedule topup flow) — mirrors the same
  // pending_payment/bookingBatchId pattern addRegistrationWithRewards uses.
  status?: string;
  bookingBatchId?: string;
  // Carried forward on a reschedule that stays within the same volume-discount
  // batch (same weekly group headcount) — see is_bulk_discounted migration
  // comment. Only ever true for `type: "weekly"`.
  isBulkDiscounted?: boolean;
  // Set when a reschedule DIDN'T need a fresh Stripe charge (same price, or
  // a refund of the difference) — carries the old booking's payment identity
  // forward so a later cancellation/reschedule of the new booking still
  // knows it was paid via Stripe and can refund it correctly.
  stripePaymentIntentId?: string;
  stripeCustomerId?: string;
  // Set when part (or all) of this booking's price was covered by account
  // credit rather than a fresh Stripe charge — e.g. a late reschedule's 50%
  // fee applied straight to the new session. A later cancellation/reschedule
  // of this row needs this to know how much to give back vs. how much (if
  // any) to actually refund through Stripe.
  appliedAccountCredit?: number;
  // Set when this rescheduled session is still covered by the same monthly
  // package that covered the old one (same month, still private) — $0,
  // no Stripe charge, just moving which date the package's slot applies to.
  packageId?: string;
}): Promise<{ manageToken: string }> {
  const supabase = getSupabase();
  const { data: row, error } = await supabase
    .from("registrations")
    .insert({
      parent_name: data.parentName,
      email: data.email,
      phone: data.phone,
      kids: data.kids,
      type: data.type,
      session_details: data.sessionDetails,
      total_participants: data.totalParticipants,
      booked_date: data.bookedDate || null,
      booked_start_time: data.bookedStartTime || null,
      booked_end_time: data.bookedEndTime || null,
      booked_location: data.bookedLocation || null,
      booked_group: data.bookedGroup || null,
      booked_trainer: data.bookedTrainer || null,
      ...(data.usedReferralCredit ? { used_referral_credit: true } : {}),
      ...(data.isFree ? { is_free: true } : {}),
      ...(data.sessionPrice != null ? { session_price: data.sessionPrice } : {}),
      ...(data.fullSessionPrice != null ? { full_session_price: data.fullSessionPrice } : {}),
      ...(data.status ? { status: data.status } : {}),
      ...(data.bookingBatchId ? { booking_batch_id: data.bookingBatchId } : {}),
      ...(data.isBulkDiscounted ? { is_bulk_discounted: true } : {}),
      ...(data.stripePaymentIntentId ? { stripe_payment_intent_id: data.stripePaymentIntentId } : {}),
      ...(data.stripeCustomerId ? { stripe_customer_id: data.stripeCustomerId } : {}),
      ...(data.appliedAccountCredit ? { applied_account_credit: data.appliedAccountCredit } : {}),
      ...(data.packageId ? { package_id: data.packageId } : {}),
    })
    .select("manage_token")
    .single();
  if (error) throw error;
  return { manageToken: row.manage_token };
}

export async function getBookedSlots(): Promise<
  { date: string; startTime: string; endTime: string; location: string; trainer: string }[]
> {
  const supabase = getSupabase();
  const { data, error } = await fetchAllRows(() => supabase
    .from("registrations")
    .select("booked_date, booked_start_time, booked_end_time, booked_location, booked_trainer")
    .not("booked_date", "is", null)
    .eq("status", "confirmed")
    .in("type", ["private", "group-private"]));

  if (error) throw error;
  return (data || []).map((r) => ({
    date: r.booked_date,
    startTime: r.booked_start_time,
    endTime: r.booked_end_time,
    location: r.booked_location,
    trainer: r.booked_trainer || "Artemios Gavalas",
  }));
}

/**
 * Finds any still-confirmed registrations/package tied to a payment intent —
 * used to react to a refund or dispute created OUTSIDE the app (e.g. an
 * admin refunding directly in the Stripe Dashboard, or a client-initiated
 * chargeback), which the webhook otherwise has no way to connect back to a
 * booking. Read-only lookups for an alert, not a mutation — deciding
 * whether to also cancel/free the slot is left to a human, since the
 * context behind an out-of-band refund varies (see call site).
 */
export async function findConfirmedByPaymentIntent(paymentIntentId: string): Promise<{
  registrations: Pick<Registration, "id" | "parent_name" | "email" | "session_details" | "manage_token">[];
  package: Pick<MonthlyPackage, "id" | "parent_name" | "email" | "package_type" | "month_year" | "starts_on" | "expires_on"> | null;
}> {
  const supabase = getSupabase();
  const [{ data: regs }, { data: pkg }] = await Promise.all([
    supabase
      .from("registrations")
      .select("id, parent_name, email, session_details, manage_token")
      .eq("stripe_payment_intent_id", paymentIntentId)
      .eq("status", "confirmed"),
    supabase
      .from("monthly_packages")
      .select("id, parent_name, email, package_type, month_year, starts_on, expires_on")
      .eq("stripe_payment_intent_id", paymentIntentId)
      .eq("status", "active")
      .maybeSingle(),
  ]);
  return { registrations: regs || [], package: pkg || null };
}

export async function getRegistrationByToken(
  token: string
): Promise<Registration | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("registrations")
    .select("*")
    .eq("manage_token", token)
    .single();
  if (error) return null;
  return data as Registration;
}

export async function getRegistrationsByEmail(
  email: string
): Promise<Registration[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("registrations")
    .select("*")
    .ilike("email", email.trim())
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data || []) as Registration[];
}

// Returns true only if this call actually updated a row — same reasoning as
// cancelRegistration: a WHERE-clause update matching zero rows (e.g. the
// booking was cancelled a moment ago) isn't a Supabase error, so callers
// must check the real row count before proceeding (granting credit,
// sending notifications) as if the edit actually took effect.
// claimToken: pass the admin_action_claim_token this caller already holds
// (see admin/add-player's and admin/reschedule's claim-then-release lock) to
// require the row's claim still matches it. Omit it for the client's own
// edit-players call — that path never claims anything itself, but requiring
// the claim column to be NULL when it's omitted is exactly what closes the
// gap this comment is about: without this, the claim lock only ever
// protected admin-vs-admin races (updateRegistrationPlayers itself never
// checked it), so a client independently editing players via their own
// manage-booking link while an admin's add-player action was mid-flight
// could silently land in between the admin's claim and its write, and
// whichever write landed second would silently discard the other's edit
// with no error to either side.
export async function updateRegistrationPlayers(
  token: string,
  kids: string,
  totalParticipants: number,
  sessionPrice: number | null,
  claimToken?: string
): Promise<boolean> {
  const supabase = getSupabase();
  const update: Record<string, unknown> = { kids, total_participants: totalParticipants };
  if (sessionPrice !== null) update.session_price = sessionPrice;
  let query = supabase
    .from("registrations")
    .update(update)
    .eq("manage_token", token)
    .eq("status", "confirmed");
  query = claimToken ? query.eq("admin_action_claim_token", claimToken) : query.is("admin_action_claim_token", null);
  const { data, error } = await query.select("id");
  return !error && !!data && data.length > 0;
}

/**
 * Re-prices the surviving sibling rows in a bulk-discounted weekly batch after
 * one of them leaves (cancelled, or rescheduled out) drops the batch below the
 * 4- or 8-session discount threshold — see computeBulkWeeklySettlement in
 * booking-finalize.ts, the only caller. Each row is still gated on
 * `status = 'confirmed'` so a sibling that itself got cancelled/rescheduled in
 * the moment between that settlement's read and this write is left untouched
 * rather than silently resurrecting its price.
 */
export async function updateRegistrationsPricing(
  updates: { id: string; sessionPrice: number; isBulkDiscounted: boolean }[]
): Promise<void> {
  if (updates.length === 0) return;
  const supabase = getSupabase();
  await Promise.all(
    updates.map((u) =>
      supabase
        .from("registrations")
        .update({ session_price: u.sessionPrice, is_bulk_discounted: u.isBulkDiscounted })
        .eq("id", u.id)
        .eq("status", "confirmed")
    )
  );
}

/**
 * Claims every currently-confirmed row sharing a bulk-discount batch, as a
 * mutual-exclusion gate before computeBulkWeeklySettlement reads siblings
 * and (via updateRegistrationsPricing) writes their trued-up prices — see
 * supabase-migration-bulk-batch-claim-lock.sql for why. A single UPDATE
 * gated on `bulk_batch_claim_token IS NULL` means at most one concurrent
 * caller can ever win it: if another request already holds the batch, this
 * claims zero rows. `targetRowId` (the specific session actually being
 * cancelled/rescheduled) must be among what got claimed — if it's missing
 * (already claimed by someone else, or no longer confirmed), whatever WAS
 * claimed here is released immediately rather than left stuck locked, and
 * this returns null so the caller knows to back off instead of proceeding
 * on a partial/stale batch view.
 */
export async function claimBulkBatch(bookingBatchId: string, targetRowId: string): Promise<string | null> {
  const supabase = getSupabase();
  const claimToken = crypto.randomUUID();
  const { data, error } = await supabase
    .from("registrations")
    .update({ bulk_batch_claim_token: claimToken })
    .eq("booking_batch_id", bookingBatchId)
    .eq("status", "confirmed")
    .is("bulk_batch_claim_token", null)
    .select("id");
  const claimedIds = !error && data ? data.map((r) => r.id as string) : [];
  if (claimedIds.includes(targetRowId)) return claimToken;
  if (claimedIds.length > 0) {
    await supabase.from("registrations").update({ bulk_batch_claim_token: null })
      .eq("booking_batch_id", bookingBatchId).eq("bulk_batch_claim_token", claimToken);
  }
  return null;
}

/** Releases a claim acquired by claimBulkBatch — always call in a finally. */
export async function releaseBulkBatch(bookingBatchId: string, claimToken: string): Promise<void> {
  const supabase = getSupabase();
  await supabase.from("registrations").update({ bulk_batch_claim_token: null })
    .eq("booking_batch_id", bookingBatchId).eq("bulk_batch_claim_token", claimToken);
}

/**
 * Returns true only if THIS call actually flipped the row — a WHERE-clause
 * update matching zero rows (e.g. someone/something already cancelled it a
 * moment ago) is not a Supabase error, so callers MUST check the returned
 * row count, not just the absence of an error, or a double-cancel (double
 * click, retry, race with another request) will silently re-run the full
 * refund flow a second time.
 */
export async function cancelRegistration(token: string, isLateCancel = false, campDayLateFee = 0): Promise<boolean> {
  const supabase = getSupabase();
  // applied_account_credit is zeroed here because the caller is responsible for
  // refunding that amount back to the account_credits balance right after this
  // call succeeds — zeroing it prevents the same credit being refunded twice if
  // this row is later swept up by a bulk cancellation (e.g. the full-camp fallback).
  const { data, error } = await supabase
    .from("registrations")
    .update({ status: "cancelled", is_late_cancel: isLateCancel, camp_day_late_fee: campDayLateFee, applied_account_credit: 0 })
    .eq("manage_token", token)
    .eq("status", "confirmed")
    .select("id");
  return !error && !!data && data.length > 0;
}

/** Record a completed Stripe refund on the row it was issued for (bookkeeping only). */
export async function recordStripeRefund(token: string, refundId: string): Promise<void> {
  const supabase = getSupabase();
  await supabase
    .from("registrations")
    .update({ stripe_refund_id: refundId })
    .eq("manage_token", token);
}

// Stamps how much was actually refunded/credited when THIS camp day was
// cancelled, so a later cancellation of another day in the same camp group
// can sum this across already-cancelled days and refund only the
// INCREMENTAL difference from here forward — never re-computing from the
// original full-camp price and re-refunding ground already covered.
export async function recordCampDayRefund(token: string, amount: number): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase
    .from("registrations")
    .update({ camp_day_refund_issued: Math.round(amount * 100) / 100 })
    .eq("manage_token", token);
  // If this silently fails (e.g. the migration adding this column was never
  // run), every later cancellation in the same camp group loses track of
  // what's already been refunded and the over-refund bug this exists to
  // prevent comes right back — loud enough to actually notice, not just a
  // swallowed error.
  if (error) console.error(`Failed to record camp-day refund for token ${token} — over-refund protection may be broken. Verify the camp_day_refund_issued column exists.`, error);
}

/** Get every day-row sharing a referral_code for a full camp group, ordered by date. */
// referral_code alone isn't a unique purchase ID — it's the client's own permanent
// referral code, so it's identical across every full-camp purchase they've ever made.
// booked_group (the camp's own name) disambiguates which specific camp purchase this is.
// A camp booking's days are the rows created by the same checkout
// (booking_batch_id). The referral code is per parent, not per booking, so
// matching on it alone merged a parent's separate bookings for different
// age groups of the same camp (same booked_group). The referral-code match
// is only the fallback for old rows written before batch ids existed.
export async function getCampGroupByReferralCode(referralCode: string, bookedGroup: string | null, bookingBatchId?: string | null): Promise<Registration[]> {
  const supabase = getSupabase();
  let query = supabase
    .from("registrations")
    .select("*")
    .eq("type", "camp")
    .eq("is_full_camp", true);
  if (bookingBatchId) query = query.eq("booking_batch_id", bookingBatchId);
  else query = query.eq("referral_code", referralCode);
  query = bookedGroup ? query.eq("booked_group", bookedGroup) : query.is("booked_group", null);
  const { data, error } = await query.order("booked_date", { ascending: true });
  if (error || !data) return [];
  return data as Registration[];
}

/**
 * Cancel all confirmed camp days sharing the same referral_code AND camp
 * (full camp cancellation). Returns true only if this call actually flipped
 * at least one row — see cancelRegistration's doc comment for why callers
 * must check row count, not just the absence of an error, before running
 * refund logic.
 */
export async function cancelFullCampByReferralCode(referralCode: string, bookedGroup: string | null, bookingBatchId?: string | null): Promise<boolean> {
  const supabase = getSupabase();
  let query = supabase
    .from("registrations")
    .update({ status: "cancelled" })
    .eq(bookingBatchId ? "booking_batch_id" : "referral_code", bookingBatchId || referralCode)
    .eq("type", "camp")
    .eq("is_full_camp", true)
    .eq("status", "confirmed");
  query = bookedGroup ? query.eq("booked_group", bookedGroup) : query.is("booked_group", null);
  const { data, error } = await query.select("id");
  return !error && !!data && data.length > 0;
}

// --- Rewards & Referral Helpers ---

/** Get referral credits for an email */
export async function getReferralCredits(email: string): Promise<number> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("referral_credits")
    .select("credits")
    .eq("email", email)
    .single();
  if (error || !data) return 0;
  return data.credits || 0;
}

/**
 * Add 1 referral credit to an email (upsert). Optimistic compare-and-swap
 * with a few retries, same reasoning as addAccountCredit — this gets called
 * from many concurrent-prone money-moving paths (new referral bookings,
 * cancellations refunding a used credit, admin actions), and a plain
 * read-then-write here could let two credits land near-simultaneously both
 * read the same starting value and both write back the same +1 result,
 * silently losing one of them.
 */
/**
 * Awards a referral bonus to `referrerEmail` for successfully referring
 * `referredEmail`, but only once ever for that specific pair. A
 * unique-violation on the insert means this exact pair was already awarded —
 * a double-submitted booking, a retried request, or two near-simultaneous
 * registrations racing the same brand-new client — so the credit is skipped
 * rather than doubled. Every call site that awards a referral bonus should
 * go through this instead of calling addReferralCredit directly.
 */
export async function awardReferralCreditOnce(referrerEmail: string, referredEmail: string): Promise<void> {
  const supabase = getSupabase();
  const normalizedReferrer = referrerEmail.toLowerCase().trim();
  const normalizedReferred = referredEmail.toLowerCase().trim();
  const { error } = await supabase
    .from("referral_credit_awards")
    .insert({ referrer_email: normalizedReferrer, referred_email: normalizedReferred });
  if (error) {
    // Unique violation (code 23505) means this pair was already awarded —
    // anything else is an unexpected failure, logged but not re-thrown since
    // this must never block an already-paid, already-confirmed booking.
    if (error.code !== "23505") {
      console.error(`awardReferralCreditOnce: insert failed (referrer=${normalizedReferrer}, referred=${normalizedReferred}):`, error);
    }
    return;
  }
  await addReferralCredit(normalizedReferrer);
}

export async function addReferralCredit(email: string): Promise<void> {
  const supabase = getSupabase();

  for (let attempt = 0; attempt < 5; attempt++) {
    const { data } = await supabase
      .from("referral_credits")
      .select("credits, total_referrals")
      .eq("email", email)
      .single();

    if (data) {
      const currentCredits = data.credits || 0;
      const currentTotal = data.total_referrals || 0;
      const { data: updated, error } = await supabase
        .from("referral_credits")
        .update({
          credits: currentCredits + 1,
          total_referrals: currentTotal + 1,
          updated_at: new Date().toISOString(),
        })
        .eq("email", email)
        .eq("credits", currentCredits)
        .select("email");
      if (!error && updated && updated.length > 0) return;
      // Someone else updated it between our read and write — retry with a fresh read.
      continue;
    }
    const { error } = await supabase
      .from("referral_credits")
      .insert({ email, credits: 1, total_referrals: 1 });
    if (!error) return;
    // Insert failed (likely a unique violation — someone else just created
    // the row) — retry, which will now find it via the select above.
  }
  console.error(`addReferralCredit: gave up after retries (email=${email}) — concurrent writes kept colliding`);
}

/**
 * Use 1 referral credit (half-off session). Same optimistic
 * compare-and-swap as addReferralCredit/deductAccountCredit — two
 * concurrent bookings for the same email could otherwise both read the same
 * starting count and both successfully decrement, letting two sessions get
 * the discount off of what should have only covered one.
 */
// Returns whether a credit was actually decremented — callers MUST check
// this before treating a session as referral-credit-covered. This is
// internally race-safe on its own (compare-and-swap, won't double-decrement
// a shared balance), but a caller that ignores the return value can still
// confirm a free/discounted booking on the LOSING side of a double-submit
// race (retry, double-click, two tabs) with exactly one credit available:
// both requests read credits > 0 from a separate earlier check, only one
// CAS update actually succeeds, and without checking this return value the
// other request would still confirm its booking as covered even though no
// credit was ever taken for it.
export async function decrementReferralCredit(email: string): Promise<boolean> {
  // Earning new credits is paused (REFERRAL_PROGRAM_ENABLED), but spending an
  // already-earned balance is controlled separately — see
  // REFERRAL_CREDIT_REDEMPTION_ENABLED's own doc comment.
  if (!REFERRAL_CREDIT_REDEMPTION_ENABLED) return false;

  const supabase = getSupabase();

  for (let attempt = 0; attempt < 5; attempt++) {
    const { data } = await supabase
      .from("referral_credits")
      .select("credits")
      .eq("email", email)
      .single();
    if (!data || (data.credits || 0) <= 0) return false;

    const currentCredits = data.credits;
    const { data: updated, error } = await supabase
      .from("referral_credits")
      .update({ credits: currentCredits - 1, updated_at: new Date().toISOString() })
      .eq("email", email)
      .eq("credits", currentCredits)
      .select("email");
    if (!error && updated && updated.length > 0) return true;
    // Someone else updated it concurrently — retry with a fresh read rather
    // than decrement against a count that's no longer accurate.
  }
  console.error(`decrementReferralCredit: gave up after retries (email=${email}) — concurrent writes kept colliding`);
  return false;
}

// --- Account Credit Helpers (dollar-value credit, e.g. from a partial camp
// cancellation, applied toward a future booking of any type) ---

/** Get account credit balance (dollars) for an email */
export async function getAccountCreditBalance(email: string): Promise<number> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("account_credits")
    .select("balance")
    .eq("email", email)
    .single();
  if (error || !data) return 0;
  return data.balance || 0;
}

/**
 * Add dollars to an email's account credit balance (upsert). Uses an
 * optimistic compare-and-swap (update only succeeds if the balance is still
 * what we just read) with a few retries instead of a plain read-then-write,
 * so two concurrent credits to the same email (e.g. two refunds landing at
 * once) can't silently clobber each other and lose one side's credit.
 */
export async function addAccountCredit(email: string, amount: number): Promise<void> {
  if (amount <= 0) return;
  const supabase = getSupabase();

  for (let attempt = 0; attempt < 5; attempt++) {
    const { data } = await supabase
      .from("account_credits")
      .select("balance")
      .eq("email", email)
      .single();

    if (!data) {
      // No row yet — insert wins the race outright, or fails with a unique
      // violation if another request just created it; either way, retry.
      const { error } = await supabase
        .from("account_credits")
        .insert({ email, balance: amount });
      if (!error) return;
      continue;
    }

    const currentBalance = data.balance || 0;
    const { data: updated, error } = await supabase
      .from("account_credits")
      .update({ balance: currentBalance + amount, updated_at: new Date().toISOString() })
      .eq("email", email)
      .eq("balance", currentBalance)
      .select("balance");
    if (!error && updated && updated.length > 0) return;
    // Someone else updated the balance between our read and write — retry with a fresh read.
  }
  console.error(`addAccountCredit: gave up after retries (email=${email}, amount=${amount}) — concurrent writes kept colliding`);
}

/**
 * Deduct dollars from an email's account credit balance. Returns false if
 * balance is insufficient. Same optimistic compare-and-swap as
 * addAccountCredit — a plain read-then-write here would let two concurrent
 * bookings both read the same balance and both apply a discount that only
 * one of them should have gotten.
 */
export async function deductAccountCredit(email: string, amount: number): Promise<boolean> {
  if (amount <= 0) return true;
  const supabase = getSupabase();

  for (let attempt = 0; attempt < 5; attempt++) {
    const { data } = await supabase
      .from("account_credits")
      .select("balance")
      .eq("email", email)
      .single();
    if (!data || (data.balance || 0) < amount) return false;

    const { data: updated, error } = await supabase
      .from("account_credits")
      .update({ balance: data.balance - amount, updated_at: new Date().toISOString() })
      .eq("email", email)
      .eq("balance", data.balance)
      .select("balance");
    if (!error && updated && updated.length > 0) return true;
    // Someone else updated the balance concurrently — retry with a fresh read
    // rather than deduct against a balance that's no longer accurate.
  }
  // Gave up after retries — safer to reject the credit than risk deducting
  // against a stale balance.
  return false;
}

/**
 * Set an email's account credit balance to an exact absolute value (admin
 * override), rather than applying a relative delta. Same optimistic
 * compare-and-swap loop as addAccountCredit/deductAccountCredit — computing
 * a delta from a client-displayed balance and applying that instead would
 * silently land on the wrong number if the true balance changed (e.g. an
 * unrelated cancellation credited this email) between page load and submit.
 */
export async function setAccountCreditBalance(email: string, newBalance: number): Promise<void> {
  const supabase = getSupabase();

  for (let attempt = 0; attempt < 5; attempt++) {
    const { data } = await supabase
      .from("account_credits")
      .select("balance")
      .eq("email", email)
      .single();

    if (!data) {
      const { error } = await supabase
        .from("account_credits")
        .insert({ email, balance: newBalance });
      if (!error) return;
      continue;
    }

    const { data: updated, error } = await supabase
      .from("account_credits")
      .update({ balance: newBalance, updated_at: new Date().toISOString() })
      .eq("email", email)
      .eq("balance", data.balance)
      .select("balance");
    if (!error && updated && updated.length > 0) return;
    // Someone else updated the balance between our read and write — retry with a fresh read.
  }
  console.error(`setAccountCreditBalance: gave up after retries (email=${email}, newBalance=${newBalance}) — concurrent writes kept colliding`);
}

/**
 * Records a late cancellation/reschedule fee event for the admin payments
 * page's recent-activity feed — purely informational, nothing else in the
 * app reads this. Best-effort: a logging failure must never block the
 * actual cancel/reschedule it's describing, which has already happened by
 * the time this runs.
 */
export async function logLateFeeEvent(event: {
  registrationId?: string;
  parentName: string;
  email?: string | null;
  kids?: string | null;
  sessionType?: string | null;
  sessionDetails?: string | null;
  bookedDate?: string | null;
  bookedStartTime?: string | null;
  // player_removed: one athlete taken off a booking that stays live (a
  // sibling still comes) inside the late window; kids = who was removed.
  action: "cancel" | "reschedule" | "player_removed";
  initiatedBy: "client" | "admin";
  amountKept?: number;
  amountRefunded?: number;
  amountCredited?: number;
  amountApplied?: number;
  amountChargedExtra?: number;
  newSessionDetails?: string;
}): Promise<string | null> {
  try {
    const supabase = getSupabase();
    const { data, error } = await supabase.from("late_fee_events").insert({
      registration_id: event.registrationId,
      parent_name: event.parentName,
      email: event.email || null,
      kids: event.kids || null,
      session_type: event.sessionType || null,
      session_details: event.sessionDetails || null,
      booked_date: event.bookedDate || null,
      booked_start_time: event.bookedStartTime || null,
      action: event.action,
      initiated_by: event.initiatedBy,
      amount_kept: event.amountKept || 0,
      amount_refunded: event.amountRefunded || 0,
      amount_credited: event.amountCredited || 0,
      amount_applied: event.amountApplied || 0,
      amount_charged_extra: event.amountChargedExtra || 0,
      new_session_details: event.newSessionDetails || null,
    }).select("id").single();
    if (error) throw error;
    return data?.id ?? null;
  } catch (err) {
    console.error("Failed to log late fee event:", err);
    return null;
  }
}

/**
 * Records a real, additional off-session Stripe charge that topped up an
 * existing registration (admin "Add Player", or a late reschedule's charged
 * remainder) — see registration_topup_charges migration for why this table
 * exists: without it, a second real charge on the same booking is
 * invisible to every revenue/payroll report. Fire-and-forget, same style as
 * logLateFeeEvent — a logging failure here shouldn't block the response
 * that already told the client their card was charged.
 */
export async function logRegistrationTopupCharge(event: {
  registrationId: string;
  stripePaymentIntentId: string;
  priceDelta: number;
  serviceFee: number;
  source: "add_player" | "reschedule_topup" | "admin_charge";
}): Promise<void> {
  try {
    const supabase = getSupabase();
    const { error } = await supabase.from("registration_topup_charges").insert({
      registration_id: event.registrationId,
      stripe_payment_intent_id: event.stripePaymentIntentId,
      price_delta: event.priceDelta,
      service_fee: event.serviceFee,
      source: event.source,
    });
    if (error) throw error;
  } catch (err) {
    console.error("Failed to log registration topup charge:", err);
  }
}

/** Check if email OR phone has any previous registrations (fraud-resistant new client check) */
export async function isNewClient(email: string, phone: string): Promise<boolean> {
  const supabase = getSupabase();
  const normalizedPhone = phone.replace(/\D/g, "").slice(-10); // last 10 digits
  const normalizedEmail = email.toLowerCase().trim();

  // Check existing_clients table (pre-launch clients added manually)
  const { data: existingRows } = await supabase
    .from("existing_clients")
    .select("phone");

  if (existingRows) {
    for (const row of existingRows) {
      const stored = (row.phone || "").replace(/\D/g, "").slice(-10);
      if (stored && stored === normalizedPhone) return false;
    }
  }

  // Check by email in registrations — only rows that represent a REAL past
  // booking count (confirmed at some point, later cancelled, or a no-show).
  // pending_payment/payment_abandoned rows are created the instant someone
  // starts a Stripe Checkout, before any payment happens — a closed tab or a
  // declined card must not permanently disqualify that email from the
  // first-time discount or a referral-code redemption.
  const REAL_STATUSES = ["confirmed", "cancelled", "no_show"];
  const { count: emailCount } = await supabase
    .from("registrations")
    .select("*", { count: "exact", head: true })
    .eq("email", normalizedEmail)
    .in("status", REAL_STATUSES);

  if ((emailCount || 0) > 0) return false;

  // Also fetch recent registrations to check phone (stored in various formats)
  const { data: phoneRows } = await supabase
    .from("registrations")
    .select("phone")
    .in("status", REAL_STATUSES)
    .limit(500);

  if (phoneRows) {
    for (const row of phoneRows) {
      const stored = (row.phone || "").replace(/\D/g, "").slice(-10);
      if (stored && stored === normalizedPhone) return false;
    }
  }

  return true;
}

/** Look up the email of the family that owns a referral code (checks profiles first, then registrations) */
export async function findReferrerByCode(code: string): Promise<string | null> {
  const supabase = getSupabase();
  const upper = code.toUpperCase();
  const { data: profile } = await supabase
    .from("profiles")
    .select("email")
    .eq("referral_code", upper)
    .maybeSingle();
  if (profile?.email) return profile.email;
  const { data, error } = await supabase
    .from("registrations")
    .select("email")
    .eq("referral_code", upper)
    .limit(1)
    .single();
  if (error || !data) return null;
  return data.email;
}

/** Look up the name and email of the family that owns a referral code (checks profiles first, then registrations) */
export async function findReferrerInfoByCode(code: string): Promise<{ email: string; name: string } | null> {
  // Referral program is paused — no new credits should be earned off a code
  // right now, regardless of whether the code itself is still valid.
  if (!REFERRAL_PROGRAM_ENABLED) return null;

  const supabase = getSupabase();
  const upper = code.toUpperCase();
  const { data: profile } = await supabase
    .from("profiles")
    .select("email, parent_name")
    .eq("referral_code", upper)
    .maybeSingle();
  if (profile?.email) return { email: profile.email, name: profile.parent_name || "" };
  const { data, error } = await supabase
    .from("registrations")
    .select("email, parent_name")
    .eq("referral_code", upper)
    .limit(1)
    .single();
  if (error || !data) return null;
  return { email: data.email, name: data.parent_name };
}

/** Generate a referral code from parent name: LASTNAME-MESA */
export function generateReferralCode(parentName: string): string {
  const parts = parentName.trim().split(/\s+/);
  const lastName = parts[parts.length - 1].toUpperCase().replace(/[^A-Z]/g, "");
  return `${lastName}-MESA`;
}

/** Get the saved athlete roster for a profile, by email — used to offer a
 * "pick a saved athlete instead of retyping" option wherever the caller has
 * already verified the email server-side (e.g. via a booking manage token),
 * never from a client-supplied email directly. Empty array if no profile. */
export async function getSavedAthletesByEmail(email: string): Promise<Athlete[]> {
  const supabase = getSupabase();
  const { data } = await supabase
    .from("profiles")
    .select("kids")
    .eq("email", email.toLowerCase().trim())
    .maybeSingle();
  return Array.isArray(data?.kids) ? data.kids : [];
}

/** Get the referral code stored in a user's profile, if any */
export async function getProfileReferralCode(email: string): Promise<string | null> {
  const supabase = getSupabase();
  const { data } = await supabase
    .from("profiles")
    .select("referral_code")
    .eq("email", email)
    .maybeSingle();
  return data?.referral_code || null;
}

/** Check if a referral code is already taken by a different email */
export async function isReferralCodeTaken(code: string, excludeEmail: string): Promise<boolean> {
  const supabase = getSupabase();
  const upper = code.toUpperCase();
  // Check profiles table
  const { data: profileMatch } = await supabase
    .from("profiles")
    .select("email")
    .eq("referral_code", upper)
    .neq("email", excludeEmail)
    .maybeSingle();
  if (profileMatch) return true;
  // Fall back to registrations (legacy codes not yet in profiles)
  const { data: regMatch } = await supabase
    .from("registrations")
    .select("email")
    .eq("referral_code", upper)
    .neq("email", excludeEmail)
    .limit(1)
    .maybeSingle();
  return !!regMatch;
}

/**
 * Generate a unique referral code for a family.
 * Priority: profile-stored code → registrations-stored code → generate from profile name → generate from parentName arg.
 * The name used for generation is always the profile's stored name (not the booking form name),
 * so booking on behalf of someone else never changes your own code.
 */
export async function generateUniqueReferralCode(parentName: string, email: string): Promise<string> {
  const supabase = getSupabase();

  // 1. Check profiles table first (source of truth)
  const profileCode = await getProfileReferralCode(email);
  if (profileCode) return profileCode;

  // 2. Fall back to registrations for accounts that existed before profiles had referral_code
  const { data: existing } = await supabase
    .from("registrations")
    .select("referral_code")
    .eq("email", email)
    .not("referral_code", "is", null)
    .limit(1)
    .maybeSingle();

  if (existing?.referral_code) return existing.referral_code;

  // 3. Generate from the profile's stored name (not the booking form name)
  const { data: profile } = await supabase
    .from("profiles")
    .select("parent_name")
    .eq("email", email)
    .maybeSingle();

  const nameToUse = profile?.parent_name || parentName;
  const base = generateReferralCode(nameToUse);
  let code = base;
  let suffix = 2;

  while (true) {
    const taken = await isReferralCodeTaken(code, email);
    if (!taken) return code;
    code = `${base}${suffix}`;
    suffix++;
  }
}

/**
 * Like generateUniqueReferralCode, but also persists the result — for
 * display contexts (e.g. "Your referral code" on My Bookings) that used to
 * call the bare, unchecked generateReferralCode() just to show SOMETHING.
 * That bare call skipped the uniqueness check entirely, so two families
 * sharing a last name could both be shown the identical "SMITH-MESA" —
 * sharing it either silently fails (if nobody's code is actually stored) or
 * worse, credits the wrong family (if the OTHER Smith already legitimately
 * has that exact code on file). Persisting here means the code shown is
 * always the same one findReferrerInfoByCode will actually resolve.
 */
export async function getOrCreatePersistedReferralCode(userId: string, email: string, fallbackName: string): Promise<string> {
  const code = await generateUniqueReferralCode(fallbackName, email);
  const supabase = getSupabase();
  // Partial upsert — only sets these three columns; an existing profile
  // row's other fields (kids, phone, etc.) are left untouched. Best-effort:
  // still return the freshly-generated code for display even if the
  // persist fails, rather than failing the whole My Bookings request.
  try {
    await supabase.from("profiles").upsert({ id: userId, email, referral_code: code });
  } catch (err) {
    console.error(`Failed to persist auto-generated referral code for ${email}:`, err);
  }
  return code;
}

/** Insert a registration with referral_code and is_free columns */
export async function addRegistrationWithRewards(data: {
  parentName: string;
  email: string;
  phone: string;
  kids: string;
  type: string;
  sessionDetails: string;
  totalParticipants: number;
  bookedDate?: string;
  bookedStartTime?: string;
  bookedEndTime?: string;
  bookedLocation?: string;
  bookedGroup?: string;
  bookedTrainer?: string;
  referralCode: string;
  isFree: boolean;
  usedReferralCredit?: boolean;
  smsConsent?: boolean;
  sessionPrice?: number;
  isFullCamp?: boolean;
  campDropInRate?: number;
  appliedAccountCredit?: number;
  // Stripe checkout support. When omitted, status keeps the DB default
  // ("confirmed") — only the new pay-via-Stripe path passes these.
  status?: string;
  bookingBatchId?: string;
  // Set when this session's price was covered by an active monthly package
  // rather than a Stripe charge — the specific package row, so cancel/
  // reschedule/no-show handling can tell a package-covered session apart
  // from one that just happened to be free/credit-covered for another
  // reason, and know which package's session count it affects.
  packageId?: string;
  // Set when this weekly session was priced as part of a bulk/volume
  // discount (4+/8+ sessions of the same group booked together) — anchors
  // the later forfeiture-vs-50%-fee policy decision to what was TRUE at
  // booking time, not whatever the group's live rate happens to be later.
  isBulkDiscounted?: boolean;
  // The undiscounted price this session would cost with no volume discount —
  // see supabase-migration-full-session-price.sql and computeBulkWeeklySettlement.
  fullSessionPrice?: number;
}): Promise<{ id: string; manageToken: string }> {
  const supabase = getSupabase();
  const { data: row, error } = await supabase
    .from("registrations")
    .insert({
      parent_name: data.parentName,
      email: data.email.toLowerCase().trim(),
      phone: data.phone,
      kids: data.kids,
      type: data.type,
      session_details: data.sessionDetails,
      total_participants: data.totalParticipants,
      booked_date: data.bookedDate || null,
      booked_start_time: data.bookedStartTime || null,
      booked_end_time: data.bookedEndTime || null,
      booked_location: data.bookedLocation || null,
      booked_group: data.bookedGroup || null,
      booked_trainer: data.bookedTrainer || null,
      referral_code: data.referralCode,
      is_free: data.isFree,
      used_referral_credit: data.usedReferralCredit ?? false,
      sms_consent: data.smsConsent ?? false,
      session_price: data.sessionPrice ?? null,
      is_full_camp: data.isFullCamp ?? false,
      camp_drop_in_rate: data.campDropInRate ?? null,
      applied_account_credit: data.appliedAccountCredit ?? 0,
      is_bulk_discounted: data.isBulkDiscounted ?? false,
      ...(data.fullSessionPrice != null ? { full_session_price: data.fullSessionPrice } : {}),
      ...(data.status ? { status: data.status } : {}),
      ...(data.bookingBatchId ? { booking_batch_id: data.bookingBatchId } : {}),
      ...(data.packageId ? { package_id: data.packageId } : {}),
    })
    .select("id, manage_token")
    .single();
  if (error) throw error;
  return { id: row.id, manageToken: row.manage_token };
}

// --- Stripe checkout batch helpers ---
// A "batch" is every registrations row created together from one Stripe
// Checkout Session (one private booking today; a multi-session weekly
// booking or multi-day camp once those are wired up too). All rows in a
// batch share `booking_batch_id` and, once paid, the same
// `stripe_payment_intent_id`.

/** Stamp the Checkout Session id onto every row in a batch, right after creating it. */
export async function attachStripeCheckoutSession(bookingBatchId: string, checkoutSessionId: string): Promise<void> {
  const supabase = getSupabase();
  await supabase
    .from("registrations")
    .update({ stripe_checkout_session_id: checkoutSessionId })
    .eq("booking_batch_id", bookingBatchId);
}

/**
 * Re-links a single row to a different booking_batch_id — used only when a
 * rescheduled-into-a-topup-charge weekly session needs to rejoin its true
 * bulk-discount sibling batch after payment confirms. The row is created
 * with its OWN fresh batch id for Stripe payment-batch tracking (see
 * attachStripeCheckoutSession/finalizePaidBookingBatch, both keyed off
 * booking_batch_id with no status filter on the checkout-session stamp — one
 * shared id must never be reused between an in-flight payment batch and an
 * already-settled discount batch, or paying for this row would stamp the
 * checkout session id onto its unrelated already-confirmed siblings too).
 * Only called once that payment has actually succeeded.
 */
export async function relinkBookingBatch(token: string, newBatchId: string): Promise<void> {
  const supabase = getSupabase();
  await supabase.from("registrations").update({ booking_batch_id: newBatchId }).eq("manage_token", token);
}

/**
 * Records how much account credit was really applied to a row AFTER the fact.
 * Only used by the reschedule-topup path, where the amount isn't known at
 * row-creation time: the credit doesn't exist until the old booking is
 * settled, which can't happen until the client's Stripe Checkout is paid.
 * Every other writer sets applied_account_credit at insert time, right after
 * deducting it — the invariant this preserves is that the column always means
 * "dollars actually removed from account_credits for this row", never a
 * projection of what might be deducted later.
 */
export async function setAppliedAccountCredit(token: string, amount: number): Promise<void> {
  const supabase = getSupabase();
  const { error } = await supabase
    .from("registrations")
    .update({ applied_account_credit: amount })
    .eq("manage_token", token);
  if (error) throw new Error(error.message);
}

export async function getRegistrationsByBatchId(bookingBatchId: string): Promise<Registration[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("registrations")
    .select("*")
    .eq("booking_batch_id", bookingBatchId);
  if (error || !data) return [];
  return data as Registration[];
}

/**
 * Webhook calls this once payment succeeds: flips the whole batch from
 * pending_payment to confirmed and records the PaymentIntent (needed later
 * for refunds) and Customer id. Idempotent — if the batch is already
 * confirmed (a duplicate webhook delivery), this is a harmless no-op update.
 */
export async function finalizePaidBookingBatch(
  bookingBatchId: string,
  stripePaymentIntentId: string,
  stripeCustomerId: string | null
): Promise<Registration[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("registrations")
    .update({
      status: "confirmed",
      stripe_payment_intent_id: stripePaymentIntentId,
      ...(stripeCustomerId ? { stripe_customer_id: stripeCustomerId } : {}),
    })
    .eq("booking_batch_id", bookingBatchId)
    .eq("status", "pending_payment")
    .select("*");
  if (error || !data) return [];
  return data as Registration[];
}

/** Webhook calls this when a Checkout Session expires unused. */
export async function abandonPendingBookingBatch(bookingBatchId: string): Promise<Registration[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("registrations")
    .update({ status: "payment_abandoned" })
    .eq("booking_batch_id", bookingBatchId)
    .eq("status", "pending_payment")
    .select("*");
  if (error || !data) return [];
  return data as Registration[];
}

/**
 * Safety net for the cron sweep: batch ids still pending_payment older than
 * the cutoff, in case a checkout.session.expired webhook delivery was
 * missed. Distinct batch ids only — a batch can have multiple rows once
 * weekly/camp bookings go through Stripe too.
 */
/**
 * Batches still pending_payment past the cutoff, along with the Stripe
 * Checkout Session id each one is tied to — the cron uses this id to ask
 * Stripe directly whether the session actually completed before assuming
 * it's abandoned (a missed/delayed webhook must not cause a real payment
 * to get marked "no charge" a couple hours later).
 */
// The Stripe session behind a still-unpaid checkout, from the reference we
// put in its cancel_url: a booking batch id, or "pkg:<id>" for a monthly
// package. Used by api/checkout/release when a client backs out of Stripe.
const CHECKOUT_REF_ID = /^[0-9a-f-]{20,64}$/i;
export async function findPendingCheckoutSessionId(ref: string): Promise<string | null> {
  const supabase = getSupabase();
  const isPackage = ref.startsWith("pkg:");
  const id = isPackage ? ref.slice(4) : ref;
  if (!CHECKOUT_REF_ID.test(id)) return null;
  if (isPackage) {
    const { data } = await supabase.from("monthly_packages").select("stripe_checkout_session_id").eq("id", id).eq("status", "pending_payment").maybeSingle();
    return (data?.stripe_checkout_session_id as string | null) ?? null;
  }
  const { data } = await supabase
    .from("registrations")
    .select("stripe_checkout_session_id")
    .eq("booking_batch_id", id)
    .eq("status", "pending_payment")
    .not("stripe_checkout_session_id", "is", null)
    .limit(1);
  return (data?.[0]?.stripe_checkout_session_id as string | null) ?? null;
}

// Stripe sessions behind this client's own still-unpaid bookings from the
// last hour (Stripe checkouts live 30 minutes). Matched on email AND phone,
// both of which a new booking must give, so someone typing another family's
// email alone can't end their checkout.
// Stripe sessions behind unpaid bookings whose 3-minute hold has run out
// (see PENDING_PAYMENT_GRACE_MS), from the last 35 minutes: anything older
// is already past Stripe's own 30-minute expiry.
export async function getStalePendingCheckoutSessionIds(): Promise<string[]> {
  const supabase = getSupabase();
  const now = Date.now();
  const { data, error } = await supabase
    .from("registrations")
    .select("stripe_checkout_session_id")
    .eq("status", "pending_payment")
    .not("stripe_checkout_session_id", "is", null)
    .lt("created_at", new Date(now - PENDING_PAYMENT_GRACE_MS).toISOString())
    .gte("created_at", new Date(now - 35 * 60 * 1000).toISOString());
  if (error || !data) return [];
  return Array.from(new Set(data.map((r) => r.stripe_checkout_session_id as string)));
}

export async function getOwnPendingCheckoutSessionIds(email: string, phone: string): Promise<string[]> {
  const supabase = getSupabase();
  const digits = (v: string) => v.replace(/\D/g, "").slice(-10);
  const want = digits(phone);
  if (!email || want.length < 10) return [];
  const cutoff = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { data, error } = await supabase
    .from("registrations")
    .select("phone, stripe_checkout_session_id")
    .eq("email", email.trim().toLowerCase())
    .eq("status", "pending_payment")
    .not("stripe_checkout_session_id", "is", null)
    .gte("created_at", cutoff);
  if (error || !data) return [];
  return Array.from(new Set(data.filter((r) => digits((r.phone as string) || "") === want).map((r) => r.stripe_checkout_session_id as string)));
}

export async function getStalePendingBatches(olderThanMs: number): Promise<{ bookingBatchId: string; checkoutSessionId: string | null }[]> {
  const supabase = getSupabase();
  const cutoff = new Date(Date.now() - olderThanMs).toISOString();
  const { data, error } = await supabase
    .from("registrations")
    .select("booking_batch_id, stripe_checkout_session_id")
    .eq("status", "pending_payment")
    .not("booking_batch_id", "is", null)
    .lt("created_at", cutoff);
  if (error || !data) return [];
  const seen = new Map<string, string | null>();
  for (const row of data) {
    const batchId = row.booking_batch_id as string;
    if (!seen.has(batchId)) seen.set(batchId, row.stripe_checkout_session_id ?? null);
  }
  return Array.from(seen.entries()).map(([bookingBatchId, checkoutSessionId]) => ({ bookingBatchId, checkoutSessionId }));
}

// --- Monthly Package Helpers ---

export interface MonthlyPackage {
  id: string;
  created_at: string;
  email: string;
  parent_name: string;
  phone: string;
  package_type: number;
  // Calendar-month packages: the month they cover. 30-day packages: the
  // month they were bought in (informational only — coverage follows
  // starts_on/expires_on; see src/lib/package-window.ts).
  month_year: string;
  // Both null on calendar-month packages (everything bought before
  // 2026-12-13); set on 30-day packages: purchase date and last usable day.
  starts_on?: string | null;
  expires_on?: string | null;
  sessions_used: number;
  reminder_sent: boolean;
  status: string;
  stripe_checkout_session_id?: string | null;
  stripe_payment_intent_id?: string | null;
  stripe_customer_id?: string | null;
  total_price?: number | null;
  applied_account_credit?: number | null;
  sms_consent: boolean;
  // 'artemios' | 'other' — which trainer tier this package was purchased
  // for and can be redeemed against. Nullable only for rows enrolled before
  // this column existed; the backfill migration sets those to 'artemios'
  // (the only tier that existed at the time), so treat a null here the
  // same way in any code that reads it.
  trainer_tier?: string | null;
}

// Inserted as 'pending_payment' — the client is redirected to Stripe
// Checkout right after this, and the package only becomes usable
// (getActivePackage filters on status 'active') once the webhook confirms
// payment via finalizePaidPackage below. total_price is stamped at
// enrollment time from the CURRENT packagePrice() so a later rate change
// can never alter what a cancellation refunds — refunds must always match
// what was actually charged, not the live rate at cancel time. Every new
// package is a 30-day one; its window is stamped again from the actual
// payment moment in finalizePaidPackage.
export async function enrollInPackage(data: {
  email: string;
  parentName: string;
  phone: string;
  packageType: number;
  totalPrice: number;
  trainerTier: string;
  appliedAccountCredit?: number;
}): Promise<{ id: string }> {
  const supabase = getSupabase();
  const { data: row, error } = await supabase
    .from("monthly_packages")
    .insert({
      email: data.email.toLowerCase().trim(),
      parent_name: data.parentName,
      phone: data.phone,
      package_type: data.packageType,
      ...rollingWindowFromPurchase(),
      sessions_used: 0,
      reminder_sent: false,
      status: "pending_payment",
      total_price: data.totalPrice,
      trainer_tier: data.trainerTier,
      ...(data.appliedAccountCredit ? { applied_account_credit: data.appliedAccountCredit } : {}),
    })
    .select("id")
    .single();
  if (error) {
    // monthly_packages_one_pending_checkout (supabase-migration-package-30-day.sql)
    // — the losing side of a double-purchase race. Translated to
    // a distinct message so the caller can return the same clean "already
    // have a package" response the pre-check gives the non-racing case,
    // instead of a raw 500.
    if (error.code === "23505") throw new Error("DUPLICATE_PACKAGE");
    throw error;
  }
  return { id: row.id };
}

export async function attachPackageCheckoutSession(packageId: string, checkoutSessionId: string): Promise<void> {
  const supabase = getSupabase();
  await supabase
    .from("monthly_packages")
    .update({ stripe_checkout_session_id: checkoutSessionId })
    .eq("id", packageId);
}

/**
 * Webhook calls this once payment succeeds: flips the package from
 * pending_payment to active and records the PaymentIntent. Row-count guard
 * (eq status pending_payment) means a duplicate webhook delivery is a no-op
 * — the confirmation email/SMS only fire when this actually flips something.
 *
 * Persists smsConsent here (rather than leaving it only in the Stripe
 * Checkout metadata it arrives from) so a LATER, separate request —
 * package cancellation, any future package-related SMS — can still honor
 * the client's actual consent choice instead of having no record of it at
 * all once the one-time purchase-confirmation SMS has been sent.
 */
export async function finalizePaidPackage(
  packageId: string,
  stripePaymentIntentId: string,
  stripeCustomerId: string | null,
  smsConsent: boolean
): Promise<MonthlyPackage | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("monthly_packages")
    .update({
      status: "active",
      is_paid: true,
      stripe_payment_intent_id: stripePaymentIntentId,
      sms_consent: smsConsent,
      ...(stripeCustomerId ? { stripe_customer_id: stripeCustomerId } : {}),
    })
    .eq("id", packageId)
    .eq("status", "pending_payment")
    .select("*")
    .single();
  if (error || !data) return null;
  const pkg = data as MonthlyPackage;
  // A 30-day package counts from when it was paid for. Checkout can take a
  // while (or cross midnight), so restamp the window now. A calendar-month
  // package (no expires_on) still mid-checkout from before the switch keeps
  // the month its buyer chose.
  if (pkg.expires_on) {
    const win = rollingWindowFromPurchase();
    if (win.starts_on !== pkg.starts_on || win.expires_on !== pkg.expires_on) {
      const { error: winErr } = await supabase.from("monthly_packages").update(win).eq("id", packageId);
      if (!winErr) Object.assign(pkg, win);
    }
  }
  return pkg;
}

/** Webhook calls this when a Checkout Session expires unused. */
export async function abandonPendingPackage(packageId: string): Promise<MonthlyPackage | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("monthly_packages")
    .update({ status: "payment_abandoned" })
    .eq("id", packageId)
    .eq("status", "pending_payment")
    .select("*")
    .single();
  if (error || !data) return null;
  return data as MonthlyPackage;
}

/**
 * True if ANY session was ever booked against this package, regardless of
 * that session's current status — a client can only cancel a package
 * they've never actually used, and "used" here means "ever booked," not
 * "currently has an active session." Booking then cancelling a session
 * still permanently disqualifies the package from a full refund; otherwise
 * someone could book-then-cancel to reset eligibility.
 */
export async function packageHasAnyBookedSession(packageId: string): Promise<boolean> {
  const supabase = getSupabase();
  const { data } = await supabase
    .from("registrations")
    .select("id")
    .eq("package_id", packageId)
    .limit(1);
  return !!data && data.length > 0;
}

/**
 * Client-initiated package cancellation (never used) — row-count guard
 * means a duplicate request (double click, retry) finds nothing left to
 * cancel, so the refund below never runs twice for the same package.
 */
export async function cancelPackage(packageId: string): Promise<MonthlyPackage | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("monthly_packages")
    .update({ status: "cancelled" })
    .eq("id", packageId)
    .eq("status", "active")
    .select("*")
    .single();
  if (error || !data) return null;
  return data as MonthlyPackage;
}

/**
 * Undoes a just-issued cancelPackage() flip — used when a session turns out
 * to have been booked against this package in the gap between the
 * has-any-booked-session check and the cancel itself (a genuine TOCTOU race:
 * a register request reads "no session yet" and inserts one right as this
 * cancellation is also in flight). Guarded on status still being
 * "cancelled" so it only ever reverts the flip THIS request just made.
 */
export async function revertPackageCancellation(packageId: string): Promise<void> {
  const supabase = getSupabase();
  await supabase
    .from("monthly_packages")
    .update({ status: "active" })
    .eq("id", packageId)
    .eq("status", "cancelled");
}

/** Safety net for the cron sweep, same convention as getStalePendingBatches. */
export async function getStalePendingPackages(olderThanMs: number): Promise<{ packageId: string; checkoutSessionId: string | null }[]> {
  const supabase = getSupabase();
  const cutoff = new Date(Date.now() - olderThanMs).toISOString();
  const { data, error } = await supabase
    .from("monthly_packages")
    .select("id, stripe_checkout_session_id")
    .eq("status", "pending_payment")
    .lt("created_at", cutoff);
  if (error || !data) return [];
  return data.map((row) => ({ packageId: row.id as string, checkoutSessionId: (row.stripe_checkout_session_id as string | null) ?? null }));
}

/** Every paid, not-cancelled package this client has, oldest first. */
export async function getActivePackages(email: string): Promise<MonthlyPackage[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("monthly_packages")
    .select("*")
    .ilike("email", email.trim())
    .eq("status", "active")
    .order("created_at", { ascending: true });
  if (error || !data) return [];
  return data as MonthlyPackage[];
}

/**
 * The client's active packages a session on `dateStr` can use, soonest-ending
 * first (a calendar-month package covers its month; a 30-day package covers
 * purchase day through expires_on). Normally one; two only when a used-up
 * package's window overlaps the next one bought after it.
 */
export async function getActivePackagesForDate(email: string, dateStr: string): Promise<MonthlyPackage[]> {
  return packagesCoveringDate(await getActivePackages(email), dateStr);
}

/**
 * The package to show on the client's account: of the ones that haven't
 * ended, one with sessions left beats a used-up one (a used-up package whose
 * window overlaps the new one bought after it), then the earliest.
 */
export async function getCurrentPackage(email: string): Promise<MonthlyPackage | null> {
  const live = (await getActivePackages(email)).filter((p) => !packageHasEnded(p));
  const full = (p: MonthlyPackage) => (p.sessions_used >= p.package_type ? 1 : 0);
  live.sort((a, b) => full(a) - full(b) || packageFirstDay(a).localeCompare(packageFirstDay(b)) || packageLastDay(a).localeCompare(packageLastDay(b)));
  return live[0] ?? null;
}

/**
 * Why this client can't buy a new package right now, or null if they can.
 * One package at a time: a new one only once every package they hold is used
 * up or past its last day, and never while another checkout is unpaid
 * (otherwise two simultaneous Checkout Sessions could both complete).
 */
export async function packagePurchaseBlocker(email: string): Promise<string | null> {
  const supabase = getSupabase();
  const { data } = await supabase
    .from("monthly_packages")
    .select("*")
    .ilike("email", email.trim())
    .in("status", ["active", "pending_payment"]);
  const rows = (data || []) as MonthlyPackage[];
  if (rows.some((p) => p.status === "pending_payment")) {
    return "You already have a package checkout in progress. Finish it, or wait about 30 minutes for it to expire, then try again.";
  }
  for (const p of rows) {
    if (packageHasEnded(p)) continue;
    const used = await countPackageSessionsUsed(p.id);
    if (used < p.package_type) {
      return `You already have a package with sessions left (through ${formatYmdLong(packageLastDay(p))}). You can buy a new one once those are used or it expires.`;
    }
  }
  return null;
}

/** Set sessions_used to an exact value (used for recalculation) */
export async function setPackageSessions(id: string, count: number): Promise<void> {
  const supabase = getSupabase();
  await supabase
    .from("monthly_packages")
    .update({ sessions_used: count })
    .eq("id", id);
}

/**
 * Sessions actually charged against a specific package — package_id is set
 * on a row only when that exact package covered its price, so this is exact
 * (no email/phone fuzzy-matching, no risk of counting an individually-paid
 * overflow session against the package that didn't cover it). A no-show
 * still counts (the session slot is forfeited as the no-show penalty). A
 * cancelled-ON-TIME row does not (the slot is freed back) — but a LATE
 * cancellation (is_late_cancel) also still counts: the late-cancellation
 * policy for a package session is losing the session itself, not a 50% fee,
 * so it has to stay "used" for exactly the same reason a no-show does.
 */
// excludeRegistrationId: for a reschedule that's deferred until payment
// succeeds (see settleOldBookingForReschedule in booking-finalize.ts), the
// OLD row is still sitting in the DB as "confirmed" — which this query would
// otherwise count as used — even though an ON-TIME reschedule's eventual,
// about-to-happen outcome is "freed back". Passing the old row's own id here
// lets a caller ask "how many sessions would be used AFTER this reschedule's
// outcome lands" without having to actually mutate anything yet. Only
// meaningful for that on-time-preview case — a LATE reschedule's outcome
// (still counted as used, whether left "confirmed" or already flipped to
// "cancelled" + is_late_cancel) is identical either way, so callers never
// need to exclude it there.
export async function countPackageSessionsUsed(packageId: string, excludeRegistrationId?: string): Promise<number> {
  const supabase = getSupabase();
  let query = supabase
    .from("registrations")
    .select("id")
    .eq("package_id", packageId)
    .or("status.in.(confirmed,no_show),and(status.eq.cancelled,is_late_cancel.eq.true)");
  if (excludeRegistrationId) query = query.neq("id", excludeRegistrationId);
  const { data, error } = await query;
  if (error || !data) return 0;
  return data.length;
}

// Links any of this client's CONFIRMED/NO_SHOW private sessions that fall
// within the package's month but were never tagged with this package_id —
// the gap that leaves a package showing its full session count as
// "remaining" forever even after every session actually happened, since
// countPackageSessionsUsed only ever counts rows that already carry this
// exact package_id (a historical booking made before the row got linked,
// or one entered some other way that skipped allocatePackageCoverage).
// Mirrors allocatePackageCoverage's own chronological, capacity-respecting
// assignment (earliest sessions first, never more than package_type total),
// so a client who genuinely booked extra sessions beyond the package on
// purpose keeps those unlinked rather than wrongly absorbing them. Never
// touches a row that's already linked to ANY package (this one or another).
// Returns how many rows it linked.
// Returns the package's up-to-date total sessions-used count (not just how
// many were newly linked) — the only caller (admin/packages GET) used to
// throw this away and immediately re-run countPackageSessionsUsed itself,
// a second identical query in the common case where nothing new gets
// linked (most packages, most page loads). Computing it here instead means
// one query does double duty.
export async function backfillPackageLinks(pkg: { id: string; email: string; month_year: string; starts_on?: string | null; expires_on?: string | null; package_type: number }): Promise<number> {
  const supabase = getSupabase();
  const alreadyLinked = await countPackageSessionsUsed(pkg.id);
  const capacity = pkg.package_type - alreadyLinked;
  if (capacity <= 0) return alreadyLinked;

  const { data, error } = await supabase
    .from("registrations")
    .select("id, booked_date, booked_start_time, stripe_payment_intent_id, is_paid")
    .ilike("email", pkg.email)
    .in("type", ["private", "group-private"])
    .in("status", ["confirmed", "no_show"])
    .is("package_id", null);
  if (error || !data || data.length === 0) return alreadyLinked;

  // The package's own window: its calendar month, or its 30 days.
  const first = packageFirstDay(pkg), last = packageLastDay(pkg);
  let inMonth = data.filter((r) => {
    const ymd = sessionDateYmd(r.booked_date);
    return !!ymd && ymd >= first && ymd <= last;
  });
  if (inMonth.length === 0) return alreadyLinked;

  // A session the client PAID FOR INDIVIDUALLY is not a package session,
  // however neatly it sits in the package's month: one that went through
  // its own checkout (a payment intent / is_paid), or one that was moved
  // out of the package and charged the individual rate off-session (a
  // registration_topup_charges row). Absorbing those here made the client
  // pay twice — the full price on the card AND a package slot.
  inMonth = inMonth.filter((r) => !r.stripe_payment_intent_id && !r.is_paid);
  if (inMonth.length === 0) return alreadyLinked;
  const { data: topups } = await supabase
    .from("registration_topup_charges")
    .select("registration_id")
    .in("registration_id", inMonth.map((r) => r.id));
  const charged = new Set((topups || []).map((t) => t.registration_id));
  inMonth = inMonth.filter((r) => !charged.has(r.id));
  if (inMonth.length === 0) return alreadyLinked;

  function toMins(t: string | null): number {
    if (!t) return 0;
    const m = t.match(/(\d+):(\d+)\s*(AM|PM)/i);
    if (!m) return 0;
    let h = parseInt(m[1]);
    const min = parseInt(m[2]);
    if (m[3].toUpperCase() === "PM" && h !== 12) h += 12;
    if (m[3].toUpperCase() === "AM" && h === 12) h = 0;
    return h * 60 + min;
  }

  inMonth.sort((a, b) => {
    const diff = new Date(a.booked_date!).getTime() - new Date(b.booked_date!).getTime();
    return diff !== 0 ? diff : toMins(a.booked_start_time) - toMins(b.booked_start_time);
  });

  const toLink = inMonth.slice(0, capacity).map((r) => r.id);
  if (toLink.length === 0) return alreadyLinked;

  const { error: updateError } = await supabase
    .from("registrations")
    .update({ package_id: pkg.id })
    .in("id", toLink);
  return updateError ? alreadyLinked : alreadyLinked + toLink.length;
}

// The money story behind a cancelled or moved booking (late_fee_events),
// for the parent's own history: what was kept, refunded, credited.
export interface LateFeeEventRow {
  registration_id: string;
  action: string;
  initiated_by: string;
  amount_kept: number | string | null;
  amount_refunded: number | string | null;
  amount_credited: number | string | null;
  amount_applied: number | string | null;
  amount_charged_extra: number | string | null;
  created_at: string;
  new_session_details: string | null;
}
export async function getLateFeeEventsForRegistrations(registrationIds: string[]): Promise<LateFeeEventRow[]> {
  if (registrationIds.length === 0) return [];
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("late_fee_events")
    .select("registration_id, action, initiated_by, amount_kept, amount_refunded, amount_credited, amount_applied, amount_charged_extra, created_at, new_session_details")
    .in("registration_id", registrationIds)
    .order("created_at", { ascending: true });
  if (error || !data) return [];
  return data as LateFeeEventRow[];
}

export async function getPackageById(packageId: string): Promise<MonthlyPackage | null> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("monthly_packages")
    .select("*")
    .eq("id", packageId)
    .single();
  if (error || !data) return null;
  return data as MonthlyPackage;
}

// register/route.ts's allocatePackageCoverage reads a package's remaining
// capacity, then — in a LATER, separate step — inserts the registration
// row(s) that consume it, with no atomic claim/lock spanning the gap
// between the two. A double-submit (retry, double-click, two tabs) or two
// different sessions booked against the same package in quick succession
// can both read the same "capacity available" count and both get
// allocated, overdrawing the package's actual paid-for session count —
// making this cheaply fully atomic would need a broader restructure of the
// booking flow (the claim would have to span price computation, an
// optional Stripe branch, and the insert, not just the capacity check), so
// instead: re-verify from source of truth (countPackageSessionsUsed)
// immediately after the insert. That same re-verified count is also the
// ONLY place sessions_used gets written after a package-covered booking is
// created — nothing at booking time itself persisted it, so a package with
// no cancellation/reschedule/no-show ever against it (the common case) kept
// showing its full, unused count forever even once every session had come
// and gone. Called once per distinct package touched by a request, after
// that request's own inserts land.
export async function syncPackageSessionsUsed(packageId: string, parentName: string): Promise<void> {
  const pkg = await getPackageById(packageId);
  if (!pkg) return;
  const used = await countPackageSessionsUsed(packageId);
  await setPackageSessions(packageId, used);
  if (used > pkg.package_type) {
    await sendAdminSMS(
      `⚠️ PACKAGE OVERDRAWN: ${parentName}'s ${packagePeriodLabel(pkg)} package (${pkg.package_type} sessions paid for) now has ${used} confirmed/no-show sessions against it — likely two bookings raced each other at once. Review and charge the difference manually if needed.`
    ).catch(() => {});
  }
}

// Every active package whose reminder hasn't gone out and that still has
// sessions left; the cron decides which are 3 days from their last day.
export async function getPackagesNeedingReminder(): Promise<MonthlyPackage[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("monthly_packages")
    .select("*")
    .eq("status", "active")
    .eq("reminder_sent", false);
  if (error || !data) return [];
  return (data as MonthlyPackage[]).filter((p) => p.sessions_used < p.package_type);
}

/**
 * Returns true only if THIS call actually flipped reminder_sent from false
 * to true — used to atomically CLAIM a package before sending its reminder
 * email, not just record that one was sent afterward. Two overlapping cron
 * runs (retry, manual re-trigger) would otherwise both read reminder_sent:
 * false and both send a duplicate reminder before either one got around to
 * marking it done.
 */
export async function markReminderSent(id: string): Promise<boolean> {
  const supabase = getSupabase();
  const { data } = await supabase
    .from("monthly_packages")
    .update({ reminder_sent: true })
    .eq("id", id)
    .eq("reminder_sent", false)
    .select("id");
  return !!data && data.length > 0;
}

/** Count confirmed weekly/camp registrations per session (by date + start time + group) */
export async function getGroupSessionEnrollment(): Promise<
  Record<string, number>
> {
  const supabase = getSupabase();
  const { data, error } = await fetchAllRows(() => supabase
    .from("registrations")
    .select("type, booked_date, booked_start_time, booked_group, booked_trainer, total_participants")
    .in("type", ["weekly", "camp"])
    .eq("status", "confirmed")
    .not("booked_date", "is", null));

  if (error || !data) return {};

  const counts: Record<string, number> = {};
  for (const row of data) {
    // Weekly rows include the trainer in the key so two different
    // same-named groups at the same date+time — run by different trainers —
    // never share a capacity pool (one trainer can never run two groups at
    // once, so trainer is what actually distinguishes them; see
    // checkGroupSessionCapacity). Camps have no multi-trainer concept and
    // the client keys camp lookups without a trainer segment (see
    // schedule/page.tsx) — including one here would silently break camp
    // enrollment counts by mismatching that key.
    const key = row.type === "weekly"
      ? `${row.booked_date}|${row.booked_start_time}|${row.booked_group || ""}|${row.booked_trainer || "Artemios Gavalas"}`
      : `${row.booked_date}|${row.booked_start_time}|${row.booked_group || ""}`;
    counts[key] = (counts[key] || 0) + (row.total_participants || 1);
  }
  return counts;
}

// Whoever reaches the Stripe page first holds the spot, for at most 3
// minutes: their pending_payment row counts against capacity / the
// trainer's time, so a second family trying the same last spot is told it
// may have just been booked. Backing out of Stripe releases it at once
// (api/checkout/release), and the same client starting over releases their
// own (releaseOwnOpenCheckouts). Stripe won't let a checkout page expire
// sooner than 30 minutes, so the 3-minute limit is enforced here instead:
// every booking attempt first ends any checkout older than 3 minutes
// (expireStaleCheckouts in booking-finalize), which frees its spot and
// means that slow page can no longer be paid.
// Repeated holds by one person are capped by /api/register's rate limits.
// (checkDuplicateRegistration doesn't use this — see its own comment: it
// can only ever find the SAME client's own row, never a real race.)
export const PENDING_PAYMENT_GRACE_MS = 3 * 60 * 1000;

// The filter itself looks back over Stripe's full 30-minute checkout life,
// not just 3 minutes: holds past 3 minutes have already been ended by
// expireStaleCheckouts before any availability check runs, so the only ones
// still pending are checkouts Stripe wouldn't let us end because someone is
// paying at that very moment. Those must keep the spot.
const PENDING_HOLD_LOOKBACK_MS = 35 * 60 * 1000;
function pendingPaymentGraceFilter(): string {
  const cutoff = new Date(Date.now() - PENDING_HOLD_LOOKBACK_MS).toISOString();
  return `status.eq.confirmed,and(status.eq.pending_payment,created_at.gte.${cutoff})`;
}

/** Check if a specific group session has capacity */
// Throttles a scripted flood of requests to a public, unauthenticated route
// (registration, waitlist) keyed by whatever identifies the caller (IP,
// email, phone) — inserts a hit, then counts recent hits for that key. Not a
// single atomic check-and-increment (no RPC), so two requests in the same
// instant could both slip through once — acceptable here since this throttles
// a flood over seconds/minutes, not a tight simultaneous race, and avoids
// adding a Postgres function this codebase doesn't otherwise use. Fails OPEN
// on a Supabase error — this is an abuse throttle, not a security boundary,
// and must never block a real customer over a DB hiccup.
export async function isRateLimited(key: string, maxHits: number, windowMs: number): Promise<boolean> {
  const supabase = getSupabase();
  const cutoff = new Date(Date.now() - windowMs).toISOString();
  await supabase.from("rate_limit_hits").insert({ rate_key: key });
  const { count, error } = await supabase
    .from("rate_limit_hits")
    .select("*", { count: "exact", head: true })
    .eq("rate_key", key)
    .gte("created_at", cutoff);
  return !error && (count ?? 0) > maxHits;
}

// Piggybacks on the daily expire-pending-payments cron rather than needing
// its own — 1-day retention is generous slack over the 10-minute windows
// isRateLimited actually checks, and keeps row count trivial at this site's
// traffic.
export async function cleanupOldRateLimitHits(): Promise<void> {
  const supabase = getSupabase();
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  await supabase.from("rate_limit_hits").delete().lt("created_at", cutoff);
}

export async function checkGroupSessionCapacity(
  date: string,
  startTime: string,
  group: string,
  maxSpots: number,
  trainer: string
): Promise<{ available: boolean; enrolled: number }> {
  const supabase = getSupabase();
  // Confirmed rows always count; a pending_payment row only counts while
  // it's recent enough that someone could plausibly still be mid-checkout
  // (see PENDING_PAYMENT_GRACE_MS) — otherwise an abandoned checkout would
  // hold a "spot" for up to 30 minutes with nobody actually paying for it.
  //
  // Filtering on trainer too (not just date+time+group) matters once two
  // simultaneous instances of the same-named group run side by side with
  // different coaches — one trainer can never run two groups at once, so
  // trainer is what actually distinguishes them. Without this, two
  // independent 8-spot sessions would share one pooled capacity count.
  //
  // Trainer is compared in JS (normalizeTrainerNameForComparison), not via
  // a DB .eq(), because the sheet cell is hand-typed — a stray capital
  // letter or extra space on one schedule edit vs. another must never split
  // one trainer's enrolled count into two under-counted halves, which would
  // silently let a group get overbooked past maxSpots.
  // Row count, not summed participants — preserves the exact pre-existing
  // counting semantics (each registration row already counted as 1
  // "enrolled" regardless of its own total_participants); only the trainer
  // match itself moves from a DB .eq() to a normalized JS comparison here.
  const { data, error } = await supabase
    .from("registrations")
    .select("booked_trainer")
    .eq("type", "weekly")
    .or(pendingPaymentGraceFilter())
    .eq("booked_date", date)
    .eq("booked_start_time", startTime)
    .eq("booked_group", group || "");

  const enrolled = error || !data
    ? 0
    : data.filter((r) => trainerNamesMatch(r.booked_trainer || "Artemios Gavalas", trainer || "Artemios Gavalas")).length;
  return { available: enrolled < maxSpots, enrolled };
}

function parseTimeToMins(t: string): number {
  const m = t.match(/(\d+):(\d+)\s*(AM|PM)/i);
  if (!m) return 0;
  let h = parseInt(m[1]);
  const min = parseInt(m[2]);
  if (m[3].toUpperCase() === "PM" && h !== 12) h += 12;
  if (m[3].toUpperCase() === "AM" && h === 12) h = 0;
  return h * 60 + min;
}

/**
 * True if this trainer already has a confirmed/recent-pending private
 * booking that overlaps the requested time range on this date, at ANY
 * location. Private sessions have no "capacity" like a group session does —
 * a trainer can only run one at a time, in one place, regardless of which
 * location each booking happens to list — so any time overlap at all (not
 * just an exact date/time/location match) means the trainer is taken. This
 * is the server-side guard that was missing entirely before: the schedule
 * page only ever HID an already-booked window client-side, so a stale tab
 * or a request built by hand could still book a trainer who was already
 * taken (including at a different location for the same time).
 */
export async function hasConflictingPrivateBooking(
  date: string,
  startTime: string,
  endTime: string,
  trainer: string
): Promise<boolean> {
  const supabase = getSupabase();
  // Trainer is compared in JS (normalizeTrainerNameForComparison), not via
  // a DB .eq() — same reasoning as checkGroupSessionCapacity above: a
  // casing/whitespace difference between two schedule-sheet edits must
  // never let this miss a real double-booking of the same trainer.
  const { data, error } = await supabase
    .from("registrations")
    .select("booked_start_time, booked_end_time, booked_trainer")
    .in("type", ["private", "group-private"])
    .or(pendingPaymentGraceFilter())
    .eq("booked_date", date);
  if (error || !data) return false;
  const wantStart = parseTimeToMins(startTime);
  const wantEnd = parseTimeToMins(endTime);
  return data.some((r) => {
    if (!trainerNamesMatch(r.booked_trainer, trainer)) return false;
    const rowStart = parseTimeToMins(r.booked_start_time as string);
    const rowEnd = parseTimeToMins(r.booked_end_time as string);
    return rowStart < wantEnd && rowEnd > wantStart;
  });
}

// hasConflictingPrivateBooking above is a plain read-then-decide check, not
// an atomic guard — two near-simultaneous requests for the same trainer's
// same slot can both pass it and both go on to pay. Unlike the structurally
// identical package-overdraw race (syncPackageSessionsUsed's "⚠️ PACKAGE
// OVERDRAWN" alert), a lost private-booking race here was completely
// silent — nobody found out until two families showed up for the same slot.
// Called from finalizeConfirmedPrivateBooking/...SeriesBooking, the single
// choke point every private/group-private booking passes through once it's
// actually confirmed (both the $0-immediate-confirm and paid-via-webhook
// paths funnel through there) — so this catches a real double-booking
// regardless of which path won the race.
export async function alertIfPrivateDoubleBooked(
  date: string,
  startTime: string,
  endTime: string,
  location: string,
  trainer: string,
  parentName: string
): Promise<void> {
  const supabase = getSupabase();
  // No .eq("booked_location", ...) — a trainer double-booked across two
  // different locations at the same time is exactly as much a problem as
  // being double-booked at the same location, so this must catch both.
  const { data } = await supabase
    .from("registrations")
    .select("booked_start_time, booked_end_time, booked_location, booked_trainer, parent_name")
    .in("type", ["private", "group-private"])
    .eq("status", "confirmed")
    .eq("booked_date", date);
  if (!data) return;
  const wantStart = parseTimeToMins(startTime);
  const wantEnd = parseTimeToMins(endTime);
  const overlapping = data.filter((r) => {
    if (!trainerNamesMatch(r.booked_trainer, trainer)) return false;
    const rowStart = parseTimeToMins(r.booked_start_time as string);
    const rowEnd = parseTimeToMins(r.booked_end_time as string);
    return rowStart < wantEnd && rowEnd > wantStart;
  });
  if (overlapping.length > 1) {
    const locations = Array.from(new Set(overlapping.map((r) => r.booked_location).filter(Boolean)));
    const locationNote = locations.length > 1 ? ` across ${locations.join(" & ")}` : ` at ${location}`;
    await sendAdminSMS(
      `⚠️ DOUBLE-BOOKED: ${trainer} has ${overlapping.length} overlapping private sessions on ${date} ${startTime}-${endTime}${locationNote} (incl. ${parentName}'s just-confirmed booking) — likely two bookings raced each other. Review and reschedule one manually.`
    ).catch(() => {});
  }
}

/**
 * Same purpose as checkGroupSessionCapacity, for a camp day — camps had NO
 * server-side capacity check at all (only a client-side UI limit), so a
 * camp could be oversold either by two legitimate simultaneous bookings
 * racing each other, or trivially by calling /api/register directly. Sums
 * total_participants rather than counting rows, since one camp-day
 * registration can cover several kids from the same family at once.
 */
export async function checkCampCapacity(
  date: string,
  startTime: string,
  campName: string,
  maxSpots: number,
  kidCount: number
): Promise<{ available: boolean; enrolled: number }> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("registrations")
    .select("total_participants")
    .eq("type", "camp")
    .or(pendingPaymentGraceFilter())
    .eq("booked_date", date)
    .eq("booked_start_time", startTime)
    .eq("booked_group", campName || "");

  const enrolled = error || !data ? 0 : data.reduce((sum, r) => sum + (r.total_participants || 1), 0);
  return { available: enrolled + kidCount <= maxSpots, enrolled };
}

// Two different weekly groups (different locations) can legitimately share
// the exact same date+startTime — filtering only on those two fields, as
// this used to, would sweep an unrelated group's registrants into whatever
// notification/DB-time-update is happening for the group the caller actually
// meant, both cross-notifying them with a bogus time change AND overwriting
// their real booked_start_time/booked_end_time with the wrong session's new
// values. When `group` is omitted and the date+time match isn't unique,
// fails closed (throws) rather than guessing which group the caller meant.
export async function getRegistrantsBySession(
  date: string,
  startTime: string,
  group?: string,
  location?: string
): Promise<Registration[]> {
  const supabase = getSupabase();
  const { data, error } = await supabase
    .from("registrations")
    .select("*")
    .eq("booked_date", date)
    .eq("booked_start_time", startTime)
    .eq("status", "confirmed")
    .eq("type", "weekly");
  if (error) throw error;
  const rows = (data || []) as Registration[];

  if (group) {
    return rows.filter(
      (r) =>
        normLabel(regGroupKey(r)) === normLabel(group) &&
        (!location || normLabel(r.booked_location) === normLabel(location))
    );
  }

  const distinctGroups = new Set(rows.map((r) => normLabel(regGroupKey(r))));
  if (distinctGroups.size > 1) {
    throw new Error(
      `Ambiguous: ${distinctGroups.size} different groups share ${date} ${startTime} — pass "group" to disambiguate instead of notifying/updating all of them.`
    );
  }
  return rows;
}

export async function checkDuplicateRegistration(
  email: string,
  date: string,
  startTime: string
): Promise<boolean> {
  const supabase = getSupabase();
  // Filtered to this one email, so a pending_payment row found here can
  // NEVER be someone else's booking — it's always this same client's own
  // not-yet-paid attempt. Blocking on it (even briefly) traps a client who
  // backs out of Stripe and immediately tries again — e.g. to drop one
  // session from a 5-session order down to 4 — behind their own abandoned
  // checkout for no protective reason at all: nothing was charged, no spot
  // is genuinely theirs yet. Only a real, already-CONFIRMED (paid) booking
  // should ever block a re-registration. The old pending_payment row is left
  // untouched here (never mutated) — it simply expires normally later via
  // the checkout.session.expired webhook or the abandonment cron, exactly
  // as it would have anyway.
  const { count, error } = await supabase
    .from("registrations")
    .select("*", { count: "exact", head: true })
    .eq("email", email)
    .eq("booked_date", date)
    .eq("booked_start_time", startTime)
    .eq("status", "confirmed");
  return !error && (count ?? 0) > 0;
}

// --- Ported verbatim from booking-finalize.ts's parseKidsList/playerLabel
// (kept as a separate copy rather than an import — booking-finalize.ts
// already imports FROM this file, so importing back would be circular). ---
function parseKidsListForGroupSync(kidsStr: string): string[] {
  if (!kidsStr.trim()) return [];
  if (kidsStr.includes("(")) {
    return kidsStr.split("), ").map((p, i, arr) =>
      i < arr.length - 1 ? p + ")" : p
    ).filter((s) => s.trim());
  }
  return kidsStr.split(",").map((s) => s.trim()).filter(Boolean);
}
function playerLabelForGroupSync(playerStr: string): string {
  const idx = playerStr.indexOf(" (");
  return idx > -1 ? playerStr.substring(0, idx).trim() : playerStr.trim();
}

// Looks at one athlete's most recent 20 weekly-group bookings (across ALL
// groups, not just the one being checked) and drops any currently-assigned
// canonical group that doesn't appear among them — the owner's own rule for
// letting a stale assignment (a kid who's aged out or moved to a different
// program) fall off automatically instead of piling up forever, since
// mergeAthleteAfterBooking only ever ADDS a group and never removes one.
// registrations.kids has no per-kid id, so matching is by normalized name
// within this one email's own history — a same-named kid on a different
// family's account can't bleed into this window.
async function pruneStaleGroups(supabase: SupabaseClient, email: string, athleteName: string, currentGroups: CanonicalGroupId[]): Promise<CanonicalGroupId[]> {
  if (currentGroups.length === 0) return currentGroups;
  const nameKey = normalizedAthleteName(athleteName);

  const { data: regs } = await supabase
    .from("registrations_with_parsed_date")
    .select("kids, booked_group, booked_date_parsed")
    .ilike("email", email)
    .eq("type", "weekly")
    .neq("status", "payment_abandoned")
    .order("booked_date_parsed", { ascending: false })
    .limit(300); // generous upper bound before per-athlete name-matching narrows this to the real 20

  const recentGroups = new Set<CanonicalGroupId>();
  let matched = 0;
  for (const r of regs || []) {
    if (matched >= 20) break;
    if (!r.kids) continue;
    const names = parseKidsListForGroupSync(r.kids).map((p) => normalizedAthleteName(playerLabelForGroupSync(p)));
    if (!names.includes(nameKey)) continue;
    matched++;
    if (r.booked_group) for (const g of canonicalGroupForLabel(r.booked_group)) recentGroups.add(g);
  }

  // Fewer than 20 bookings on record at all yet — too little history to
  // conclude a group was actually dropped, so leave everything as-is.
  if (matched < 20) return currentGroups;
  return currentGroups.filter((g) => recentGroups.has(g));
}

// Auto-syncs one weekly booking's athletes into their saved profile roster's
// `groups` — adds any newly-booked canonical group (never seen this before
// on a free booking's client-side saveProfile() call in schedule/page.tsx,
// which never runs for a PAID booking: the browser navigates to Stripe
// Checkout and away from the page before that fetch can fire). This is the
// one place guaranteed to run for every weekly booking regardless of path —
// called from finalizeConfirmedWeeklyBooking for both the free-confirm and
// the post-Stripe-webhook paths. Also prunes any group an athlete's most
// recent 20 weekly bookings no longer support (see pruneStaleGroups).
// Best-effort: the booking itself is already confirmed by the time this
// runs, so a failure here must never surface as a failed booking — callers
// should wrap this in try/catch.
export async function syncAthleteGroupsFromBooking(email: string, kidsStr: string, bookedGroupLabels: string[]): Promise<void> {
  const normalizedEmail = (email || "").toLowerCase().trim();
  const resolvedLabels = (bookedGroupLabels || []).filter(Boolean);
  if (!normalizedEmail || !kidsStr || resolvedLabels.length === 0) return;

  const parsed = parseKidsListForGroupSync(kidsStr)
    .map((p) => {
      const name = playerLabelForGroupSync(p);
      const dobMatch = p.match(/DOB:\s*([^,)]+)/i);
      const gradeMatch = p.match(/Grade:\s*([^,)]+)/i);
      const genderMatch = p.match(/Gender:\s*(Male|Female)/i);
      return {
        name,
        dob: dobMatch ? dobMatch[1].trim() : "",
        grade: gradeMatch ? gradeMatch[1].trim() : "",
        gender: genderMatch ? (genderMatch[1].trim().toLowerCase() as "male" | "female") : undefined,
      };
    })
    .filter((k) => k.name);
  if (parsed.length === 0) return;

  const supabase = getSupabase();
  // Guest checkout (no account) has no profiles row at all — profiles.id
  // has a hard FK to auth.users.id, so there's nothing to sync onto.
  const { data: profile } = await supabase.from("profiles").select("id, kids, removed_kid_names").ilike("email", normalizedEmail).maybeSingle();
  if (!profile) return;

  const existingKids: Athlete[] = Array.isArray(profile.kids) ? profile.kids : [];
  const merged = [...existingKids];
  // This is THE path a settings removal or an admin merge (Groups tab) most
  // often silently "comes back" through — this function runs after EVERY
  // paid weekly booking, has no athlete id to go on (only whatever name the
  // checkout form had typed), and used to fall straight to "no exact name
  // match → create a fresh athlete" for both cases. athleteMatchesName
  // (checks aliases too — see the Athlete type) fixes the merge case;
  // removedNames fixes the settings-removal case.
  const removedNames = new Set<string>((Array.isArray(profile.removed_kid_names) ? profile.removed_kid_names : []).map(normalizedAthleteName));
  const claimedThisRequest = new Set<number>();
  for (const incoming of parsed) {
    const idx = merged.findIndex((k, i) => !claimedThisRequest.has(i) && athleteMatchesName(k, incoming.name));
    if (idx >= 0) {
      const matchedViaAlias = normalizedAthleteName(merged[idx].name) !== normalizedAthleteName(incoming.name);
      merged[idx] = mergeAthleteAfterBooking(merged[idx], incoming, resolvedLabels, matchedViaAlias);
      claimedThisRequest.add(idx);
    } else if (!removedNames.has(normalizedAthleteName(incoming.name))) {
      const groups = defaultGroupsForGradeGender(incoming.grade || "", incoming.gender);
      const fresh: Athlete = { id: crypto.randomUUID(), name: incoming.name, dob: incoming.dob, grade: incoming.grade, gender: incoming.gender || "", groups };
      merged.push(mergeAthleteAfterBooking(fresh, incoming, resolvedLabels));
      claimedThisRequest.add(merged.length - 1);
    }
    // else: name was explicitly removed from the saved roster — the booking
    // itself is unaffected, this just skips resurrecting a roster entry.
  }

  for (const idx of claimedThisRequest) {
    merged[idx] = { ...merged[idx], groups: await pruneStaleGroups(supabase, normalizedEmail, merged[idx].name, merged[idx].groups) };
  }

  const { error } = await supabase.from("profiles").update({ kids: merged, updated_at: new Date().toISOString() }).eq("id", profile.id);
  if (error) console.error(`syncAthleteGroupsFromBooking: update failed for ${normalizedEmail}:`, error);
}

