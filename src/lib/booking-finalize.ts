import Stripe from "stripe";
import { closedSideNote } from "@/lib/auto-private-server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { sendRegistrationNotification, sendReferralCreditNotification, sendRescheduleNotification, sendPackageConfirmation, sendAbandonedCheckoutEmail, sendAbandonedPackageEmail, sendPlayerUpdateNotification } from "@/lib/email";
import { addPrivateSessionToCalendar, deletePrivateSessionFromCalendar, upsertGroupSessionCalendarEvent } from "@/lib/calendar";
import { sendSMS, sendAdminSMS, formatDateWithDay, resolveLocationName } from "@/lib/sms";
import { packageCoversDate, packagesCoveringDate, packagePeriodLabel, isRollingPackage, packageLastDay, formatYmdLong, PACKAGE_DAYS } from "@/lib/package-window";
import { getStripe } from "@/lib/stripe";
import { calcServiceFee, fmtMoney, packagePrice, fullPriceForType, calcPrivatePrice, getTrainerTier, normalizeTrainerTier, effectiveSessionPrice, volumeDiscountPct } from "@/lib/pricing";
import { notifyTrainerOfNewBooking, notifyTrainerOfCancellation } from "@/lib/trainer-notify";
import { trainerNamesMatch, formatTrainerForDisplay } from "@/lib/trainers";
import { normalizeSessionLabelForComparison as normLabel } from "@/lib/group-matching";
import { getWeeklySchedule, parseTimeToMins } from "@/lib/sheets";
import {
  addReferralCredit,
  awardReferralCreditOnce,
  addAccountCredit,
  deductAccountCredit,
  cancelRegistration,
  logLateFeeEvent,
  abandonPendingBookingBatch,
  finalizePaidBookingBatch,
  getActivePackages,
  getActivePackagesForDate,
  getPackageById,
  setPackageSessions,
  countPackageSessionsUsed,
  recordStripeRefund,
  finalizePaidPackage,
  abandonPendingPackage,
  getRegistrationByToken,
  updateRegistrationPlayers,
  alertIfPrivateDoubleBooked,
  syncAthleteGroupsFromBooking,
  getRegistrationsByBatchId,
  updateRegistrationsPricing,
  relinkBookingBatch,
  setAppliedAccountCredit,
  releaseBulkBatch,
  getOwnPendingCheckoutSessionIds,
  getStalePendingCheckoutSessionIds,
  type Registration,
} from "@/lib/supabase";
import { newGymNotes } from "@/lib/new-gym-server";

// Parse a session date + hours/mins (Eastern time) into a UTC Date for comparison.
// The server runs UTC; without this, "2:00 PM" is treated as 2pm UTC instead of 2pm ET.
export function parseSessionDateTimeET(dateStr: string, hoursET: number, minsET: number): Date {
  const ref = new Date(dateStr);
  ref.setHours(12, 0, 0, 0); // use midday to safely determine DST offset
  const utcMs = new Date(ref.toLocaleString("en-US", { timeZone: "UTC" })).getTime();
  const nyMs  = new Date(ref.toLocaleString("en-US", { timeZone: "America/New_York" })).getTime();
  const offsetMs = utcMs - nyMs; // e.g. 4h for EDT, 5h for EST
  const sessionLocal = new Date(dateStr);
  sessionLocal.setHours(hoursET, minsET, 0, 0);
  return new Date(sessionLocal.getTime() + offsetMs);
}

// Returns true if this action is a late cancel/reschedule:
// session is within 24h AND the 15-min grace period (from booking time, capped at session start) has expired.
// Fee is waived if admin made a last-minute change (within 24h of session) — not the client's fault.
export function isLateAction(dateStr: string, timeStr: string, createdAt: string, adminChangeAt?: string | null): boolean {
  const timeMatch = timeStr.match(/(\d+):(\d+)\s*(AM|PM)/i);
  if (!timeMatch) return false;
  let hours = parseInt(timeMatch[1]);
  const mins = parseInt(timeMatch[2]);
  const period = timeMatch[3].toUpperCase();
  if (period === "PM" && hours !== 12) hours += 12;
  if (period === "AM" && hours === 12) hours = 0;
  const sessionStart = parseSessionDateTimeET(dateStr, hours, mins);
  const now = Date.now();
  const hoursUntil = (sessionStart.getTime() - now) / (1000 * 60 * 60);
  if (hoursUntil < 0 || hoursUntil >= 24) return false;
  // Waive fee if admin changed the session within 48h of its start time
  if (adminChangeAt) {
    const hoursFromChangeTo = (sessionStart.getTime() - new Date(adminChangeAt).getTime()) / (1000 * 60 * 60);
    if (hoursFromChangeTo <= 48) return false;
  }
  // Within 24h — check grace: 15 min from booking time, capped at session start
  const graceEnd = Math.min(
    new Date(createdAt).getTime() + 15 * 60 * 1000,
    sessionStart.getTime()
  );
  return now >= graceEnd;
}

// "1 High School Skills, 2 Pickup" -> "1 High School Skills and 2 Pickup"; a
// third group joins as "A, B, and C". Used to summarize mixed-group bookings
// in notifications instead of naming just one group.
function joinWithAnd(parts: string[]): string {
  if (parts.length <= 1) return parts[0] || "";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

/**
 * The actual price owed for a session, respecting the is_free 50%-off
 * discount for privates (first-time clients / redeemed referral credit) —
 * is_free is never baked into the stored session_price itself. Shared by
 * every cancellation/reschedule/no-show path that needs to know what a
 * client actually paid or owes.
 */
export function resolvedSessionPrice(reg: { session_price: number | null; is_free: boolean; used_referral_credit?: boolean | null; type: string; booked_trainer?: string | null }): number {
  const isPrivateType = reg.type === "private" || reg.type === "group-private";
  const basePrice = reg.session_price ?? fullPriceForType(reg.type, getTrainerTier(reg.booked_trainer));
  return effectiveSessionPrice(basePrice, reg.is_free, isPrivateType, !!reg.used_referral_credit);
}

/**
 * Describes what actually happened to money on a cancellation — a plain
 * account credit (late cancel, or a non-Stripe/manual-paid booking), a real
 * Stripe refund (possibly split refund+credit via issueStripeRefund's
 * amount_too_large fallback), or (if the Stripe call failed outright) a
 * pending note that doesn't claim money moved before it actually did.
 */
export function describeMoneyOutcome(
  result: { refundedAmount: number; creditedAmount: number; failed: boolean } | undefined,
  fallbackCredit: number,
  isLateCancel: boolean,
  forAdmin: boolean
): string {
  if (result) {
    if (result.failed) {
      return forAdmin
        ? "REFUND FAILED, needs manual action"
        : "Your refund is being processed — you'll receive a separate confirmation once it's complete.";
    }
    const parts: string[] = [];
    if (result.refundedAmount > 0) parts.push(forAdmin ? `$${fmtMoney(result.refundedAmount)} refunded` : `$${fmtMoney(result.refundedAmount)} refunded to your original payment method`);
    if (result.creditedAmount > 0) parts.push(forAdmin ? `$${fmtMoney(result.creditedAmount)} credited` : `$${fmtMoney(result.creditedAmount)} credited to your account`);
    return parts.join(", ");
  }
  if (fallbackCredit > 0) {
    return forAdmin
      ? `$${fmtMoney(fallbackCredit)} credited to their account`
      : isLateCancel
        ? `$${fmtMoney(fallbackCredit)} credited to your account (50% of what you paid — late cancellation)`
        : `$${fmtMoney(fallbackCredit)} credited to your account for a future booking`;
  }
  return "";
}

/**
 * Refunds part or all of a real Stripe charge — used for on-time
 * cancellations and for reschedules that move to a lower-priced session. On
 * success, records the refund id on the row (bookkeeping) and returns true.
 * On failure, does NOT fall back to account credit — silently substituting
 * credit for a promised card refund would be an undisclosed policy change —
 * instead it alerts the admin to refund manually and returns false so the
 * caller can adjust what it tells the client.
 *
 * One exception: a booking that went through a Stripe reschedule "topup"
 * only has its *most recent* charge on file, so if this amount exceeds what
 * that specific charge has left to refund (the rest came from an earlier,
 * already-superseded charge), Stripe rejects it. That case refunds whatever
 * IS still available and credits the shortfall to the account instead of
 * failing outright — still real money back where it's due, just split
 * across the refund and the credit ledger, with an admin alert either way.
 */
export interface StripeRefundResult {
  // Dollars actually sent back to the card.
  refundedAmount: number;
  // Dollars credited to the account instead — either the shortfall from the
  // amount_too_large fallback below, or the full amount if the refund call
  // failed outright and there's nothing left to try automatically.
  creditedAmount: number;
  // True only when the Stripe call failed AND nothing was recovered via the
  // fallback — callers must not tell the client "refunded" in this case.
  failed: boolean;
}

/**
 * Refunds part or all of a real Stripe charge — used for on-time
 * cancellations and for reschedules that move to a lower-priced session.
 * Callers MUST use the returned amounts (not just assume success) when
 * telling the client what happened — see the failure/fallback cases below,
 * both of which can mean less landed on the card than was requested.
 *
 * On success, records the refund id on the row (bookkeeping) and returns
 * `{ refundedAmount: amountDollars, creditedAmount: 0, failed: false }`.
 *
 * On failure, does NOT fall back to account credit — silently substituting
 * credit for a promised card refund would be an undisclosed policy change —
 * instead it alerts the admin to refund manually and returns
 * `{ refundedAmount: 0, creditedAmount: 0, failed: true }`.
 *
 * One exception: a booking that went through a Stripe reschedule "topup"
 * only has its *most recent* charge on file, so if this amount exceeds what
 * that specific charge has left to refund (the rest came from an earlier,
 * already-superseded charge), Stripe rejects it. That case refunds whatever
 * IS still available and credits the shortfall to the account instead of
 * failing outright — still real money back where it's due, just split
 * across the refund and the credit ledger, with an admin alert either way.
 */
export async function issueStripeRefund(params: {
  email: string;
  // Registrations-only bookkeeping — a package refund has no
  // registrations row to attach this to, so it's optional there.
  manageToken?: string;
  paymentIntentId: string;
  amountDollars: number;
  sessionLabel: string;
}): Promise<StripeRefundResult> {
  if (params.amountDollars <= 0) return { refundedAmount: 0, creditedAmount: 0, failed: false };
  const stripe = getStripe();
  try {
    const refund = await stripe.refunds.create({
      payment_intent: params.paymentIntentId,
      amount: Math.round(params.amountDollars * 100),
    });
    if (params.manageToken) await recordStripeRefund(params.manageToken, refund.id).catch(() => {});
    return { refundedAmount: params.amountDollars, creditedAmount: 0, failed: false };
  } catch (err) {
    // Different Stripe API versions surface this differently — some set
    // `code: "amount_too_large"`, this account's version leaves code
    // undefined and only sets `param: "amount"` — so check both.
    const isOverRefundError = err instanceof Stripe.errors.StripeInvalidRequestError
      && (err.code === "amount_too_large" || err.param === "amount");
    if (isOverRefundError) {
      try {
        const pi = await stripe.paymentIntents.retrieve(params.paymentIntentId, { expand: ["latest_charge"] });
        const charge = pi.latest_charge as Stripe.Charge | null;
        const refundableDollars = charge ? Math.max(0, charge.amount - charge.amount_refunded) / 100 : 0;
        if (refundableDollars > 0) {
          const partial = await stripe.refunds.create({
            payment_intent: params.paymentIntentId,
            amount: Math.round(refundableDollars * 100),
          });
          if (params.manageToken) await recordStripeRefund(params.manageToken, partial.id).catch(() => {});
        }
        // The "shortfall" (what Stripe won't let us refund again) is only
        // legitimately owed as account credit when the charge was PARTIALLY
        // refunded before — e.g. an earlier reschedule already refunded part
        // of it, and this credit makes the client whole for the rest. If the
        // charge is instead ALREADY FULLY refunded (charge.amount_refunded
        // covers the whole charge), the client has already gotten 100% of
        // it back through Stripe — most likely a refund issued directly in
        // the Stripe Dashboard, which this app has no other record of.
        // Crediting the shortfall in that case would pay them a second time
        // for money they've already received. Only credit when SOME (not
        // all) of the charge is already refunded.
        const chargeFullyRefunded = !!charge && charge.amount_refunded >= charge.amount;
        const shortfall = chargeFullyRefunded ? 0 : Math.round((params.amountDollars - refundableDollars) * 100) / 100;
        if (shortfall > 0) {
          await addAccountCredit(params.email, shortfall).catch(() => {});
        }
        if (chargeFullyRefunded) {
          await sendAdminSMS(`Refund skipped: ${params.sessionLabel}\n${params.email}\nThis charge was already fully refunded (likely directly in Stripe) before this cancellation ran — no further refund or credit issued, since they've already received the full $${fmtMoney(params.amountDollars)} back. Verify this is correct.`).catch(() => {});
        } else {
          await sendAdminSMS(`Partial refund: ${params.sessionLabel}\n${params.email}\n$${fmtMoney(refundableDollars)} refunded to card${shortfall > 0 ? `, $${fmtMoney(shortfall)} credited to account (an earlier reschedule already used up part of this charge)` : ""}.`).catch(() => {});
        }
        return { refundedAmount: refundableDollars, creditedAmount: shortfall, failed: false };
      } catch (fallbackErr) {
        console.error("Stripe refund fallback failed:", fallbackErr);
      }
    }
    console.error("Stripe refund failed:", err);
    try {
      await sendAdminSMS(`REFUND FAILED — manual action needed\n${params.sessionLabel}\n${params.email}\n$${fmtMoney(params.amountDollars)} could not be refunded automatically. Refund manually in the Stripe dashboard.`);
    } catch {
      // non-critical
    }
    return { refundedAmount: 0, creditedAmount: 0, failed: true };
  }
}

// Resolves the customer + payment method to charge off-session for a given
// registration: its own Stripe payment if it has one, or — for a
// package-covered session, which has no per-session payment — the package
// that covered it. Returns null when there's nothing on file to charge
// (a legacy cash booking, or a payment intent whose payment method wasn't
// retained), so callers can fail closed rather than guessing.
export async function resolveOffSessionPaymentSource(reg: {
  stripe_customer_id?: string | null;
  stripe_payment_intent_id?: string | null;
  package_id?: string | null;
}): Promise<{ customerId: string; paymentMethodId: string } | null> {
  let customerId = reg.stripe_customer_id || null;
  let paymentIntentId = reg.stripe_payment_intent_id || null;
  if ((!customerId || !paymentIntentId) && reg.package_id) {
    const pkg = await getPackageById(reg.package_id).catch(() => null);
    customerId = customerId || pkg?.stripe_customer_id || null;
    paymentIntentId = paymentIntentId || pkg?.stripe_payment_intent_id || null;
  }
  if (!customerId || !paymentIntentId) return null;
  const stripe = getStripe();
  try {
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
    const paymentMethodId = typeof pi.payment_method === "string" ? pi.payment_method : pi.payment_method?.id;
    if (!paymentMethodId) return null;
    return { customerId, paymentMethodId };
  } catch {
    return null;
  }
}

/**
 * Last-resort lookup for a client's saved card when the booking itself has no
 * Stripe identity on it — a session paid entirely with account credit, or one
 * booked before card details were kept. Finds their Stripe customer by email
 * and takes the default saved card (or the most recently attached one).
 *
 * Used only by the admin "charge card on file" action, where a real person is
 * watching the result. Returns null when nothing is on file, so the caller can
 * say so plainly instead of guessing.
 */
export async function resolveOffSessionPaymentSourceByEmail(
  email: string
): Promise<{ customerId: string; paymentMethodId: string } | null> {
  if (!email) return null;
  const stripe = getStripe();
  try {
    const customers = await stripe.customers.list({ email: email.toLowerCase().trim(), limit: 10 });
    for (const customer of customers.data) {
      const defaultPm = customer.invoice_settings?.default_payment_method;
      const defaultPmId = typeof defaultPm === "string" ? defaultPm : defaultPm?.id;
      if (defaultPmId) return { customerId: customer.id, paymentMethodId: defaultPmId };
      const methods = await stripe.paymentMethods.list({ customer: customer.id, type: "card", limit: 1 });
      if (methods.data.length > 0) return { customerId: customer.id, paymentMethodId: methods.data[0].id };
    }
    return null;
  } catch (err) {
    console.error("Saved-card lookup by email failed:", err);
    return null;
  }
}

export interface OffSessionChargeResult {
  success: boolean;
  paymentIntentId?: string;
  reason?: string;
}

// Charges a saved card with nobody present to fix a failure — deliberately
// avoided everywhere else in this codebase for that exact reason. Only used
// for an admin-initiated action where the admin IS present to see success
// or failure immediately and decide what to do next, and where a failure
// here must block the caller's action rather than proceeding anyway.
export async function chargeSavedCardOffSession(params: {
  customerId: string;
  paymentMethodId: string;
  amountDollars: number;
  description: string;
  /**
   * Sends Stripe's own receipt to this address, carrying `description` with
   * it. Set it when the client should see what the charge was for in writing;
   * leave it off and whether a receipt goes out depends on an account-level
   * setting, which is not something to rely on.
   */
  receiptEmail?: string;
}): Promise<OffSessionChargeResult> {
  if (params.amountDollars <= 0) return { success: true };
  const stripe = getStripe();
  try {
    const pi = await stripe.paymentIntents.create({
      amount: Math.round(params.amountDollars * 100),
      currency: "usd",
      customer: params.customerId,
      payment_method: params.paymentMethodId,
      off_session: true,
      confirm: true,
      description: params.description,
      ...(params.receiptEmail ? { receipt_email: params.receiptEmail } : {}),
    });
    if (pi.status !== "succeeded") {
      return { success: false, reason: `Charge did not complete (status: ${pi.status}) — it may require additional authentication the client needs to provide themselves.` };
    }
    return { success: true, paymentIntentId: pi.id };
  } catch (err) {
    if (err instanceof Stripe.errors.StripeCardError) {
      return { success: false, reason: err.message || "The card was declined." };
    }
    console.error("Off-session charge failed:", err);
    return { success: false, reason: "The charge failed — the client's card may need updating." };
  }
}

export interface FinalizePrivateBookingParams {
  parentName: string;
  email: string;
  phone: string;
  kids: string;
  type: string;
  sessionDetails: string;
  totalParticipants: number;
  bookedDate: string;
  bookedStartTime: string;
  bookedEndTime: string;
  bookedLocation: string;
  bookedTrainer?: string;
  manageToken: string;
  isFree: boolean;
  isFirstTime: boolean;
  // Distinguishes which of the two isFree discounts this is — a redeemed
  // referral credit prices at the flat REFERRAL_CREDIT_SESSION_PRICE,
  // whereas the first-time discount (isFirstTime) stays 50% of fullPrice.
  usedReferralCredit?: boolean;
  referralCode: string;
  privateReferrer: { email: string; name: string } | null;
  submittedReferralCode?: string;
  smsConsent: boolean;
  accountCreditApplied: number;
  fullPrice?: number;
  // Already fully prepaid by an active monthly package — no Stripe charge
  // happened for this specific row, so the notification must show $0/no
  // charge regardless of what fullPrice/isFree/accountCreditApplied would
  // otherwise compute to.
  packageCovered?: boolean;
}

/**
 * Runs everything that used to happen synchronously right after a private
 * booking's DB insert in /api/register: package usage recompute, the
 * referrer's credit award, the confirmation email, client + admin SMS, and
 * the Google Calendar event. Now also called from the Stripe webhook once
 * payment actually succeeds, so a booking is only "confirmed" — and the
 * client/admin only notified — once money has actually moved.
 */
export async function finalizeConfirmedPrivateBooking(params: FinalizePrivateBookingParams): Promise<void> {
  const isPrivateType = params.type === "private" || params.type === "group-private";

  // Best-effort double-booking detection — see alertIfPrivateDoubleBooked's
  // own doc comment. Never blocks/fails this booking on error.
  if (isPrivateType && params.bookedTrainer) {
    alertIfPrivateDoubleBooked(params.bookedDate, params.bookedStartTime, params.bookedEndTime, params.bookedLocation, params.bookedTrainer, params.parentName).catch((err) =>
      console.error("Double-booking check failed:", err)
    );
  }

  let packageSessionsRemaining: number | undefined;
  let packageType: number | undefined;
  let packageLastDayLabel: string | undefined;

  // Wrapped like every other side effect below — a transient DB error here
  // must not abort the referral credit, email, SMS, and calendar sync that
  // follow for a booking that's already been paid for.
  // Only worth looking up when this specific booking was itself covered by
  // the package — a client with an active package who chose to book (or had
  // to book, having run out of capacity) a separately-paid session doesn't
  // need "sessions remaining" noise attached to that unrelated charge.
  try {
    if (isPrivateType && params.bookedDate && params.packageCovered) {
      // The package that actually covered this row (its package_id), not a
      // guess from the date; the date lookup is only a fallback.
      const row = await getRegistrationByToken(params.manageToken).catch(() => null);
      const activePkg = row?.package_id
        ? await getPackageById(row.package_id)
        : (await getActivePackagesForDate(params.email, params.bookedDate))[0] ?? null;
      if (activePkg) {
        const used = await countPackageSessionsUsed(activePkg.id);
        await setPackageSessions(activePkg.id, used);
        packageSessionsRemaining = Math.max(0, activePkg.package_type - used);
        packageLastDayLabel = formatYmdLong(packageLastDay(activePkg));
        packageType = activePkg.package_type;
      }
    }
  } catch (pkgErr) {
    console.error("Package usage recompute failed (private, booking was paid):", pkgErr);
  }

  // Best-effort — the booking is already paid for and confirmed, so a
  // failure here must not surface as a failed booking.
  if (params.privateReferrer) {
    try {
      await awardReferralCreditOnce(params.privateReferrer.email, params.email);
      await sendReferralCreditNotification({
        referrerName: params.privateReferrer.name,
        referrerEmail: params.privateReferrer.email,
        newClientName: params.parentName,
      });
    } catch (creditErr) {
      console.error("Failed to award referral credit (private, booking was paid):", creditErr);
    }
  }

  // What actually got charged via Stripe, net of the first-time/referral
  // discount and any account credit — 0 whenever nothing was charged (fully
  // covered by credit, or already prepaid via an active package). The
  // service fee is added on top of this by the notification functions
  // themselves, not baked in here, since fullPrice still needs to stay the
  // nominal session price for refund/reschedule math.
  const amountCharged = params.packageCovered
    ? 0
    : Math.max(0, effectiveSessionPrice(params.fullPrice ?? 0, params.isFree, true, !!params.usedReferralCredit) - params.accountCreditApplied);

  try {
    await sendRegistrationNotification({
      parentName: params.parentName,
      email: params.email,
      phone: params.phone,
      kids: params.kids,
      type: params.type,
      sessionDetails: params.sessionDetails,
      totalParticipants: params.totalParticipants,
      manageToken: params.manageToken,
      isFree: params.isFree,
      isFirstTime: params.isFirstTime,
      packageSessionsRemaining,
      packageLastDayLabel,
      packageType,
      referralCode: params.referralCode,
      referredBy: params.privateReferrer?.name,
      referralCodeUsed: params.submittedReferralCode || undefined,
      trainer: isPrivateType ? params.bookedTrainer : undefined,
      calendarEvent: { date: params.bookedDate, startTime: params.bookedStartTime, endTime: params.bookedEndTime || params.bookedStartTime, location: params.bookedLocation || "" },
      accountCreditApplied: params.accountCreditApplied,
      fullPrice: params.fullPrice,
      amountCharged,
    });
  } catch (notifyErr) {
    console.error("Private booking email failed (booking was paid):", notifyErr);
  }

  if (params.smsConsent && params.phone) {
    const typeStr = isPrivateType ? "private session" : "session";
    const dateLine = `\n${formatDateWithDay(params.bookedDate)} | ${params.bookedStartTime}${params.bookedEndTime ? `-${params.bookedEndTime}` : ""}${params.bookedLocation ? `\nLocation: ${resolveLocationName(params.bookedLocation)}` : ""}`;
    const pkgNote = packageSessionsRemaining !== undefined
      ? `\n${packageSessionsRemaining} session${packageSessionsRemaining !== 1 ? "s" : ""} remaining in your package${packageLastDayLabel ? ` (use by ${packageLastDayLabel})` : ""}.`
      : "";
    const privateTrainerLine = isPrivateType && params.bookedTrainer ? `\nTrainer: ${params.bookedTrainer}` : "";
    const creditLine = params.accountCreditApplied > 0 ? `\n$${fmtMoney(params.accountCreditApplied)} account credit applied.` : "";
    const chargeLine = amountCharged > 0 ? `\nCharged: $${fmtMoney(amountCharged + calcServiceFee(amountCharged))}.` : "";
    await sendSMS(params.phone, `Mesa Basketball: Your ${typeStr} is confirmed!${dateLine}${(await newGymNotes(params.email, [{ location: params.bookedLocation, trainer: params.bookedTrainer }])).sms}${privateTrainerLine}${pkgNote}${creditLine}${chargeLine}\nAthlete: ${params.kids}\nManage: mesabasketballtraining.com/my-bookings\nReply STOP to opt out.`);
  }

  const adminDateLine = `${formatDateWithDay(params.bookedDate)} | ${params.bookedStartTime}${params.bookedEndTime ? `-${params.bookedEndTime}` : ""}${params.bookedLocation ? `\nLocation: ${resolveLocationName(params.bookedLocation)}` : ""}`;
  const pkgAdminNote = packageSessionsRemaining !== undefined
    ? `\nPkg: ${packageSessionsRemaining}/${packageType} remaining`
    : "";
  const adminTrainerLine = isPrivateType && params.bookedTrainer ? `\nTrainer: ${params.bookedTrainer}` : "";
  const adminTypeLabel = params.type === "group-private" ? "group private" : "private";
  const closedNote = await closedSideNote([{ type: params.type, date: params.bookedDate, startTime: params.bookedStartTime, endTime: params.bookedEndTime, trainer: params.bookedTrainer }]);
  await sendAdminSMS(`NEW BOOKING (paid): ${params.parentName}\n1 ${adminTypeLabel} session:\n${adminDateLine}${adminTrainerLine}\nPlayers: ${params.kids}${pkgAdminNote}${closedNote}${params.submittedReferralCode ? `\nRef code: ${params.submittedReferralCode} ${params.privateReferrer ? "✓ applied" : "✗ NOT applied"}` : ""}`).catch(() => {});

  if (isPrivateType && params.bookedDate && params.bookedStartTime) {
    await notifyTrainerOfNewBooking({
      trainer: params.bookedTrainer,
      parentName: params.parentName,
      kids: params.kids,
      sessionLabel: adminTypeLabel === "group private" ? "Group Private Session" : "Private Session",
      date: params.bookedDate,
      startTime: params.bookedStartTime,
      endTime: params.bookedEndTime || params.bookedStartTime,
      location: params.bookedLocation || "",
    }).catch((err) => console.error("Trainer new-booking notify failed:", err));
  }

  if (isPrivateType && params.bookedDate && params.bookedStartTime && params.bookedEndTime) {
    try {
      await addPrivateSessionToCalendar({
        parentName: params.parentName,
        email: params.email,
        phone: params.phone,
        kids: params.kids,
        bookedDate: params.bookedDate,
        bookedStartTime: params.bookedStartTime,
        bookedEndTime: params.bookedEndTime,
        bookedLocation: params.bookedLocation || "",
        trainer: params.bookedTrainer || undefined,
      });
    } catch (err) {
      console.error("Calendar sync error (private, post-payment):", err);
      // Silent otherwise — this booking is already paid and confirmed, and
      // private sessions have no daily reconciliation cron (unlike
      // weekly/camp), so a failed sync here would never self-heal or
      // surface anywhere unless the client happens to mention it.
      await sendAdminSMS(`⚠️ Calendar sync FAILED for ${params.parentName}'s paid private session (${formatDateWithDay(params.bookedDate || "")} ${params.bookedStartTime}). Booking is confirmed — add it to the calendar manually.`).catch(() => {});
    }
  }
}

export interface FinalizeWeeklyBookingParams {
  parentName: string;
  email: string;
  phone: string;
  kids: string;
  weeklySessions: Array<{
    date: string;
    startTime: string;
    endTime: string;
    location: string;
    group: string;
    trainer?: string;
    maxSpots?: number;
  }>;
  totalParticipants: number;
  referralCode: string;
  weeklyReferrer: { email: string; name: string } | null;
  submittedReferralCode?: string;
  smsConsent: boolean;
  weeklyTotalPrice?: number;
  weeklyCreditApplied: number;
}

/**
 * Same role as finalizeConfirmedPrivateBooking, but for a batch of weekly
 * group-session rows created together (one row per selected date). Sends a
 * single consolidated email/SMS across all sessions, same as before Stripe.
 */
export async function finalizeConfirmedWeeklyBooking(params: FinalizeWeeklyBookingParams): Promise<void> {
  const { weeklySessions, weeklyReferrer, weeklyCreditApplied, weeklyTotalPrice } = params;

  // A single booking can now span more than one distinct group at once (e.g.
  // a group skills session cross-sold with a companion pickup slot), so
  // notifications must name each group with its own count rather than
  // assuming every row shares the first row's group.
  const groupCounts = new Map<string, number>();
  for (const s of weeklySessions) {
    if (s.group) groupCounts.set(s.group, (groupCounts.get(s.group) || 0) + 1);
  }
  const groupEntries = Array.from(groupCounts.entries());
  const isMixedGroups = groupEntries.length > 1;
  const primaryGroupLabel = groupEntries[0]?.[0] || "Group";
  const groupSummary = isMixedGroups
    ? joinWithAnd(groupEntries.map(([group, count]) => `${count} ${group}`))
    : primaryGroupLabel;
  const isPickupBooking = !isMixedGroups && primaryGroupLabel.toLowerCase().includes("pickup");
  // A single booking can span more than one trainer (e.g. different dates
  // covered by different sub-trainers) — when that happens, each session
  // needs its own trainer named rather than relying on the single summary
  // "Trainer:" line below, which only ever reflects weeklySessions[0].
  const weeklyAllSameTrainer = weeklySessions.every((s) => trainerNamesMatch(s.trainer, weeklySessions[0]?.trainer));
  const allSessionsList = weeklySessions
    .map((s) => `${s.date} ${s.startTime}-${s.endTime} at ${s.location}${isMixedGroups ? ` (${s.group})` : ""}${!weeklyAllSameTrainer && s.trainer ? ` — Trainer: ${formatTrainerForDisplay(s.trainer)}` : ""}`)
    .join("<br/>");

  // What actually got charged via Stripe (net of credit) — 0 if fully
  // covered by credit. Worded as "Charged," never "Due," since this only
  // sends once the booking is already confirmed/paid.
  const weeklyAmountCharged = weeklyTotalPrice ? Math.max(0, weeklyTotalPrice - weeklyCreditApplied) : 0;
  const weeklyTotalWithFee = weeklyAmountCharged > 0 ? Math.round((weeklyAmountCharged + calcServiceFee(weeklyAmountCharged)) * 100) / 100 : 0;
  const priceNote = weeklyTotalPrice
    ? `<p><strong>Total:</strong> $${fmtMoney(weeklyTotalPrice)}${weeklyCreditApplied > 0 ? ` — $${fmtMoney(weeklyCreditApplied)} account credit applied` : ""}${weeklyAmountCharged > 0 ? ` — <strong>Charged:</strong> $${fmtMoney(weeklyTotalWithFee)}` : ""}</p>`
    : "";

  // Best-effort — same "already confirmed" rule as everything else in this
  // function: a sync failure must never surface as a failed booking. This
  // is what actually makes group auto-assignment work for a PAID booking —
  // schedule/page.tsx's client-side saveProfile() call never runs for the
  // Stripe Checkout path (the browser navigates to Stripe and away from the
  // page before that fetch can fire), so this server-side sync is the one
  // place guaranteed to run for every weekly booking, paid or free.
  try {
    await syncAthleteGroupsFromBooking(params.email, params.kids, Array.from(groupCounts.keys()));
  } catch (syncErr) {
    console.error("Athlete group sync failed (weekly booking already confirmed):", syncErr);
  }

  // Best-effort — the sessions are already paid for and confirmed, so a
  // failure here must not surface as a failed booking.
  if (weeklyReferrer) {
    try {
      await awardReferralCreditOnce(weeklyReferrer.email, params.email);
    } catch (creditErr) {
      console.error("Failed to award referral credit (weekly, booking was paid):", creditErr);
    }
  }

  try {
    await sendRegistrationNotification({
      parentName: params.parentName,
      email: params.email,
      phone: params.phone,
      kids: params.kids,
      type: "weekly",
      sessionDetails: `${isMixedGroups ? groupSummary : primaryGroupLabel} Session${weeklySessions.length !== 1 ? "s" : ""} (${weeklySessions.length} ${weeklySessions.length !== 1 ? "dates" : "date"}):<br/>${allSessionsList}${priceNote ? "<br/>" + priceNote : ""}`,
      totalParticipants: params.totalParticipants,
      referralCode: params.referralCode,
      referredBy: weeklyReferrer?.name,
      referralCodeUsed: params.submittedReferralCode || undefined,
      trainer: weeklySessions[0]?.trainer,
      calendarEvent: weeklySessions[0] ? { date: weeklySessions[0].date, startTime: weeklySessions[0].startTime, endTime: weeklySessions[0].endTime, location: weeklySessions[0].location } : undefined,
      calendarEvents: weeklySessions.map((s) => ({ date: s.date, startTime: s.startTime, endTime: s.endTime, location: s.location })),
      isPickup: isPickupBooking,
      sessionDetailsIsHtml: true,
      suppressTrainerAndRateLines: !weeklyAllSameTrainer,
    });

    if (weeklyReferrer) {
      await sendReferralCreditNotification({ referrerName: weeklyReferrer.name, referrerEmail: weeklyReferrer.email, newClientName: params.parentName });
    }
  } catch (notifyErr) {
    console.error("Weekly booking email failed (booking was paid):", notifyErr);
  }

  const weeklyTrainerLine = weeklyAllSameTrainer && weeklySessions[0]?.trainer ? `\nTrainer: ${formatTrainerForDisplay(weeklySessions[0].trainer)}` : "";
  const totalCount = weeklySessions.length;
  const confirmLabel = isMixedGroups
    ? `${groupSummary} sessions`
    : (totalCount === 1 ? `${primaryGroupLabel} session` : `${totalCount} ${primaryGroupLabel} sessions`);
  if (params.smsConsent && params.phone) {
    const sessionLines = weeklySessions.map((s) =>
      `${formatDateWithDay(s.date)} | ${s.startTime}-${s.endTime}\nLocation: ${resolveLocationName(s.location)}${isMixedGroups ? `\nGroup: ${s.group}` : ""}${!weeklyAllSameTrainer && s.trainer ? `\nTrainer: ${formatTrainerForDisplay(s.trainer)}` : ""}`
    ).join("\n");
    const creditLine = weeklyCreditApplied > 0 ? `\n$${fmtMoney(weeklyCreditApplied)} account credit applied.` : "";
    const chargeLine = weeklyAmountCharged > 0 ? `\nCharged: $${fmtMoney(weeklyTotalWithFee)}.` : "";
    await sendSMS(params.phone, `Mesa Basketball: ${confirmLabel} confirmed!\n${sessionLines}${(await newGymNotes(params.email, weeklySessions.map((s) => ({ location: s.location, trainer: s.trainer })))).sms}${weeklyTrainerLine}\nAthlete: ${params.kids}${creditLine}${chargeLine}\nManage: mesabasketballtraining.com/my-bookings\nReply STOP to opt out.`);
  }

  const adminLines = weeklySessions.map((s) =>
    `${formatDateWithDay(s.date)} | ${s.startTime}-${s.endTime}\nLocation: ${resolveLocationName(s.location)}${isMixedGroups ? `\nGroup: ${s.group}` : ""}${!weeklyAllSameTrainer && s.trainer ? `\nTrainer: ${formatTrainerForDisplay(s.trainer)}` : ""}`
  ).join("\n");
  const closedNote = await closedSideNote(weeklySessions.map((s) => ({ type: "weekly", date: s.date, startTime: s.startTime, endTime: s.endTime, trainer: s.trainer })));
  await sendAdminSMS(`NEW BOOKING (paid): ${params.parentName}\n${confirmLabel}:\n${adminLines}${weeklyTrainerLine}\nPlayers: ${params.kids}${closedNote}${params.submittedReferralCode ? `\nRef code: ${params.submittedReferralCode} ${weeklyReferrer ? "✓ applied" : "✗ NOT applied"}` : ""}`).catch(() => {});

  // Notified per-session (not just weeklySessions[0]) since a single batch
  // can span more than one group with different trainers (e.g. a skills
  // session cross-sold with its companion pickup slot).
  for (const session of weeklySessions) {
    await notifyTrainerOfNewBooking({
      trainer: session.trainer,
      parentName: params.parentName,
      kids: params.kids,
      sessionLabel: session.group || "Group Session",
      date: session.date,
      startTime: session.startTime,
      endTime: session.endTime,
      location: session.location,
    }).catch((err) => console.error("Trainer new-booking notify failed:", err));
  }

  const calendarSyncFailures: string[] = [];
  for (const session of weeklySessions) {
    try {
      await upsertGroupSessionCalendarEvent({
        sessionType: "weekly",
        sessionLabel: session.group || "Group Session",
        bookedDate: session.date,
        bookedStartTime: session.startTime,
        bookedEndTime: session.endTime,
        bookedLocation: session.location,
        maxSpots: session.maxSpots,
        kidsJustRegistered: params.kids,
        participantsJustRegistered: params.totalParticipants,
      });
    } catch (err) {
      console.error("Calendar sync error (weekly, post-payment):", err);
      calendarSyncFailures.push(`${session.date} ${session.startTime} (${session.group || "Group Session"})`);
    }
  }
  // Weekly/camp events do get a daily reconciliation sweep (calendar-sync
  // cron), so a failure here isn't permanent the way a private-session one
  // is — but that's up to a day away, so still worth an immediate heads-up
  // rather than relying on Artemios to notice a gap on the calendar first.
  if (calendarSyncFailures.length > 0) {
    await sendAdminSMS(`⚠️ Calendar sync FAILED for ${calendarSyncFailures.length} of ${weeklySessions.length} session(s) in ${params.parentName}'s paid weekly booking:\n${calendarSyncFailures.join("\n")}\nBooking is confirmed — will self-heal by tomorrow's calendar sync, or add manually now.`).catch(() => {});
  }
}

export interface FinalizeCampBookingParams {
  parentName: string;
  email: string;
  phone: string;
  kids: string;
  campSessions: Array<{
    date: string;
    startTime: string;
    endTime?: string;
    location: string;
    campName: string;
    gradeGroup?: string;
  }>;
  totalParticipants: number;
  referralCode: string;
  campReferrer: { email: string; name: string } | null;
  submittedReferralCode?: string;
  smsConsent: boolean;
  campTotalPrice?: string;
  // Numeric total (parsed from campTotalPrice) — used for the "Due" note so
  // a multi-day drop-in purchase's due amount is computed against the whole
  // purchase, not against a single day's price share.
  campTotalNum?: number;
  campCreditApplied: number;
  sessionPrice?: number;
  // Sold as the whole camp only (no Drop-In Price) — drives the policy wording.
  campWholeOnly?: boolean;
}

/**
 * Same role as finalizeConfirmedPrivateBooking, but for a batch of camp-day
 * rows created together (one row per selected day).
 */
export async function finalizeConfirmedCampBooking(params: FinalizeCampBookingParams): Promise<void> {
  const { campReferrer, campCreditApplied, campTotalPrice, campTotalNum, sessionPrice } = params;
  // Rows come back from the webhook in no guaranteed order — list days, and
  // name the first one in the cancellation policy, in date order.
  const campSessions = [...params.campSessions].sort((a, b) => parseSessionDateTimeET(a.date, 12, 0).getTime() - parseSessionDateTimeET(b.date, 12, 0).getTime());

  const daysList = campSessions
    .map((s) => `${s.date} ${s.startTime}${s.endTime ? `-${s.endTime}` : ""}`)
    .join("<br/>");
  const campAmountCharged = Math.max(0, (campTotalNum ?? sessionPrice ?? 0) - campCreditApplied);
  const campTotalWithFee = campAmountCharged > 0 ? Math.round((campAmountCharged + calcServiceFee(campAmountCharged)) * 100) / 100 : 0;
  const priceNote = campTotalPrice
    ? `<br/><strong>Total:</strong> ${campTotalPrice}${campCreditApplied > 0 ? ` — $${fmtMoney(campCreditApplied)} account credit applied` : ""}${campAmountCharged > 0 ? ` — <strong>Charged:</strong> $${fmtMoney(campTotalWithFee)}` : ""}`
    : "";
  const firstSession = campSessions[0];

  // Best-effort — the days are already paid for and confirmed, so a failure
  // here must not surface as a failed booking.
  if (campReferrer) {
    try {
      await awardReferralCreditOnce(campReferrer.email, params.email);
    } catch (creditErr) {
      console.error("Failed to award referral credit (camp, booking was paid):", creditErr);
    }
  }

  try {
    await sendRegistrationNotification({
      parentName: params.parentName,
      email: params.email,
      phone: params.phone,
      kids: params.kids,
      type: "camp",
      sessionDetails: `${firstSession.campName}${firstSession.gradeGroup ? ` — ${firstSession.gradeGroup}` : ""}<br/>Days registered (${campSessions.length}):<br/>${daysList}${priceNote}`,
      totalParticipants: params.totalParticipants,
      referralCode: params.referralCode,
      referredBy: campReferrer?.name,
      referralCodeUsed: params.submittedReferralCode || undefined,
      calendarEvent: { date: firstSession.date, startTime: firstSession.startTime, endTime: firstSession.endTime || firstSession.startTime, location: firstSession.location },
      calendarEvents: campSessions.map((s) => ({ date: s.date, startTime: s.startTime, endTime: s.endTime || s.startTime, location: s.location })),
      sessionDetailsIsHtml: true,
      campPolicy: { firstDate: firstSession.date, firstStartTime: firstSession.startTime, wholeCampOnly: !!params.campWholeOnly },
    });

    if (campReferrer) {
      await sendReferralCreditNotification({ referrerName: campReferrer.name, referrerEmail: campReferrer.email, newClientName: params.parentName });
    }
  } catch (notifyErr) {
    console.error("Camp booking email failed (booking was paid):", notifyErr);
  }

  if (params.smsConsent && params.phone) {
    const campDayLines = campSessions.map((s) =>
      `${formatDateWithDay(s.date)} | ${s.startTime}${s.endTime ? `-${s.endTime}` : ""}\nLocation: ${resolveLocationName(s.location)}`
    ).join("\n");
    const priceText = campTotalPrice
      ? `${campCreditApplied > 0 ? ` Total: ${campTotalPrice}, $${fmtMoney(campCreditApplied)} credit applied.` : ` Total: ${campTotalPrice}.`}${campAmountCharged > 0 ? ` Charged: $${fmtMoney(campTotalWithFee)}.` : ""}`
      : "";
    await sendSMS(params.phone, `Mesa Basketball: Camp confirmed (${campSessions.length} day${campSessions.length !== 1 ? "s" : ""})!${priceText}\n${campDayLines}\nCancellation policy: cancelling within 24 hours of the camp start keeps 50% as a late fee (the other 50% comes back as account credit). No rescheduling. Full policy in your confirmation email.${(await newGymNotes(params.email, campSessions.map((s) => ({ location: s.location })))).sms}\nAthlete: ${params.kids}\nManage: mesabasketballtraining.com/my-bookings\nReply STOP to opt out.`);
  }

  const adminCampLines = campSessions.map((s) =>
    `${formatDateWithDay(s.date)} | ${s.startTime}${s.endTime ? `-${s.endTime}` : ""}\nLocation: ${resolveLocationName(s.location)}`
  ).join("\n");
  const campNameLine = `${firstSession.campName}${firstSession.gradeGroup ? ` — ${firstSession.gradeGroup}` : ""}`;
  await sendAdminSMS(`NEW BOOKING (paid): ${params.parentName}\n${campNameLine}\n${campSessions.length} camp day${campSessions.length !== 1 ? "s" : ""}:\n${adminCampLines}\nPlayers: ${params.kids}${params.submittedReferralCode ? `\nRef code: ${params.submittedReferralCode} ${campReferrer ? "✓ applied" : "✗ NOT applied"}` : ""}`).catch(() => {});

  const calendarSyncFailures: string[] = [];
  for (const session of campSessions) {
    try {
      await upsertGroupSessionCalendarEvent({
        sessionType: "camp",
        sessionLabel: session.campName || "Camp",
        bookedDate: session.date,
        bookedStartTime: session.startTime,
        bookedEndTime: session.endTime || session.startTime,
        bookedLocation: session.location,
        kidsJustRegistered: params.kids,
        participantsJustRegistered: params.totalParticipants,
      });
    } catch (err) {
      console.error("Calendar sync error (camp, post-payment):", err);
      calendarSyncFailures.push(`${session.date} ${session.startTime}`);
    }
  }
  if (calendarSyncFailures.length > 0) {
    await sendAdminSMS(`⚠️ Calendar sync FAILED for ${calendarSyncFailures.length} of ${campSessions.length} day(s) in ${params.parentName}'s paid camp booking (${campNameLine}):\n${calendarSyncFailures.join("\n")}\nBooking is confirmed — will self-heal by tomorrow's calendar sync, or add manually now.`).catch(() => {});
  }
}

export interface FinalizePrivateSeriesBookingParams {
  parentName: string;
  email: string;
  phone: string;
  kids: string;
  type: string;
  privateSessions: Array<{
    date: string;
    startTime: string;
    endTime: string;
    location: string;
    trainer?: string;
    fullPrice: number;
    isFree: boolean;
    // Already fully prepaid by an active monthly package — no Stripe charge
    // happened for this date, regardless of fullPrice/isFree.
    packageCovered?: boolean;
  }>;
  totalParticipants: number;
  referralCode: string;
  privateReferrer: { email: string; name: string } | null;
  submittedReferralCode?: string;
  smsConsent: boolean;
  isFirstTime: boolean;
  // See the identical field on FinalizePrivateBookingParams — at most one
  // session in the series ever has isFree true, and this says which kind of
  // discount that one session is.
  usedReferralCredit?: boolean;
  accountCreditApplied: number;
}

/**
 * Same role as finalizeConfirmedPrivateBooking, but for a batch of recurring
 * private-session rows created together (one row per selected date, one
 * Stripe charge for the total). Sends a single consolidated email/SMS across
 * all dates, same as the old N-calls-plus-emailOnly pattern did — but package
 * usage still gets recomputed per row against ITS OWN booked month, since a
 * series can span more than one calendar month.
 */
export async function finalizeConfirmedPrivateSeriesBooking(params: FinalizePrivateSeriesBookingParams): Promise<void> {
  const { privateSessions } = params;
  const isPrivateType = params.type === "private" || params.type === "group-private";

  // Best-effort double-booking detection — see alertIfPrivateDoubleBooked's
  // own doc comment. One check per date in the series. Never blocks/fails
  // this booking on error.
  if (isPrivateType) {
    for (const s of privateSessions) {
      if (!s.trainer) continue;
      alertIfPrivateDoubleBooked(s.date, s.startTime, s.endTime, s.location, s.trainer, params.parentName).catch((err) =>
        console.error("Double-booking check failed:", err)
      );
    }
  }

  // Recompute/persist usage for every package whose window any date in
  // this series falls in (a series can reach past one package's 30 days or
  // calendar month). Counting is exact (package_id), so recomputing a
  // package this series didn't touch is harmless. Wrapped like every other
  // side effect here — a transient DB error mid-loop must not abort the
  // referral credit, email, SMS, and calendar sync that follow for a series
  // that's already been paid for.
  // The note in the consolidated email/SMS reflects the package that
  // covered the series' first package-covered date — a single "remaining"
  // number doesn't map cleanly onto a series spanning several packages.
  let packageSessionsRemaining: number | undefined;
  let packageType: number | undefined;
  let packageLastDayLabel: string | undefined;
  if (isPrivateType) {
    try {
      const active = await getActivePackages(params.email);
      const touched = active.filter((p) => privateSessions.some((s) => packageCoversDate(p, s.date)));
      const usedById = new Map<string, number>();
      for (const p of touched) {
        const used = await countPackageSessionsUsed(p.id);
        await setPackageSessions(p.id, used);
        usedById.set(p.id, used);
      }
      const firstCovered = privateSessions.find((s) => s.packageCovered);
      const notePkg = firstCovered ? packagesCoveringDate(touched, firstCovered.date)[0] : undefined;
      if (notePkg) {
        packageSessionsRemaining = Math.max(0, notePkg.package_type - (usedById.get(notePkg.id) ?? notePkg.sessions_used));
        packageLastDayLabel = formatYmdLong(packageLastDay(notePkg));
        packageType = notePkg.package_type;
      }
    } catch (pkgErr) {
      console.error("Package usage recompute failed (private series, booking was paid):", pkgErr);
    }
  }

  // Best-effort — the series is already paid for and confirmed, so a
  // failure here must not surface as a failed booking.
  if (params.privateReferrer) {
    try {
      await awardReferralCreditOnce(params.privateReferrer.email, params.email);
      await sendReferralCreditNotification({
        referrerName: params.privateReferrer.name,
        referrerEmail: params.privateReferrer.email,
        newClientName: params.parentName,
      });
    } catch (creditErr) {
      console.error("Failed to award referral credit (private series, booking was paid):", creditErr);
    }
  }

  // A recurring series can legitimately use different trainers on different
  // dates (see notifyTrainerOfNewBooking's per-session loop below) — the
  // standalone "Trainer:"/"Rate:" summary lines only ever reflect
  // privateSessions[0], so they'd misrepresent every other date whenever
  // the series isn't all one trainer. When that happens, name each date's
  // trainer right on its own line instead (the "Rate:" summary is still
  // safe to omit, since price is trainer-tier-dependent and the accurate
  // per-series total is already itemized in priceNote below).
  const allSameTrainer = privateSessions.every((s) => trainerNamesMatch(s.trainer, privateSessions[0]?.trainer));
  const allSessionsList = privateSessions
    .map((s) => `${s.date} ${s.startTime}-${s.endTime} at ${s.location}${!allSameTrainer && s.trainer ? ` — Trainer: ${formatTrainerForDisplay(s.trainer)}` : ""}`)
    .join("<br/>");
  const totalPaid = privateSessions.reduce((sum, s) => sum + (s.packageCovered ? 0 : effectiveSessionPrice(s.fullPrice, s.isFree, isPrivateType, !!params.usedReferralCredit)), 0);
  const seriesAmountCharged = Math.max(0, totalPaid - params.accountCreditApplied);
  const seriesTotalWithFee = seriesAmountCharged > 0 ? Math.round((seriesAmountCharged + calcServiceFee(seriesAmountCharged)) * 100) / 100 : 0;
  const priceNote = `<p><strong>Total:</strong> $${fmtMoney(totalPaid)}${params.accountCreditApplied > 0 ? ` — $${fmtMoney(params.accountCreditApplied)} account credit applied` : ""}${seriesAmountCharged > 0 ? ` — <strong>Charged:</strong> $${fmtMoney(seriesTotalWithFee)}` : ""}</p>`;

  try {
    await sendRegistrationNotification({
      parentName: params.parentName,
      email: params.email,
      phone: params.phone,
      kids: params.kids,
      type: params.type,
      sessionDetails: `Recurring Private Sessions (${privateSessions.length} dates):<br/>${allSessionsList}${priceNote ? "<br/>" + priceNote : ""}`,
      totalParticipants: params.totalParticipants,
      isFree: privateSessions[0]?.isFree ?? false,
      isFirstTime: params.isFirstTime,
      packageSessionsRemaining,
      packageLastDayLabel,
      packageType,
      referralCode: params.referralCode,
      referredBy: params.privateReferrer?.name,
      referralCodeUsed: params.submittedReferralCode || undefined,
      trainer: privateSessions[0]?.trainer,
      calendarEvent: privateSessions[0] ? { date: privateSessions[0].date, startTime: privateSessions[0].startTime, endTime: privateSessions[0].endTime, location: privateSessions[0].location } : undefined,
      calendarEvents: privateSessions.map((s) => ({ date: s.date, startTime: s.startTime, endTime: s.endTime, location: s.location })),
      accountCreditApplied: params.accountCreditApplied,
      fullPrice: totalPaid,
      sessionDetailsIsHtml: true,
      suppressTrainerAndRateLines: !allSameTrainer,
    });
  } catch (notifyErr) {
    console.error("Private series booking email failed (booking was paid):", notifyErr);
  }

  if (params.smsConsent && params.phone) {
    const sessionLines = privateSessions.map((s) =>
      `${formatDateWithDay(s.date)} | ${s.startTime}-${s.endTime}\nLocation: ${resolveLocationName(s.location)}${!allSameTrainer && s.trainer ? `\nTrainer: ${formatTrainerForDisplay(s.trainer)}` : ""}`
    ).join("\n");
    const pkgNote = packageSessionsRemaining !== undefined
      ? `\n${packageSessionsRemaining} session${packageSessionsRemaining !== 1 ? "s" : ""} remaining in your package${packageLastDayLabel ? ` (use by ${packageLastDayLabel})` : ""}.`
      : "";
    const trainerLine = privateSessions[0]?.trainer && allSameTrainer ? `\nTrainer: ${formatTrainerForDisplay(privateSessions[0].trainer)}` : "";
    const creditLine = params.accountCreditApplied > 0 ? `\n$${fmtMoney(params.accountCreditApplied)} account credit applied.` : "";
    const chargeLine = seriesAmountCharged > 0 ? `\nCharged: $${fmtMoney(seriesTotalWithFee)}.` : "";
    await sendSMS(params.phone, `Mesa Basketball: ${privateSessions.length} private sessions confirmed!\n${sessionLines}${(await newGymNotes(params.email, privateSessions.map((s) => ({ location: s.location, trainer: s.trainer })))).sms}${trainerLine}${pkgNote}${creditLine}${chargeLine}\nAthlete: ${params.kids}\nManage: mesabasketballtraining.com/my-bookings\nReply STOP to opt out.`);
  }

  const adminLines = privateSessions.map((s) =>
    `${formatDateWithDay(s.date)} | ${s.startTime}-${s.endTime}\nLocation: ${resolveLocationName(s.location)}${!allSameTrainer && s.trainer ? `\nTrainer: ${formatTrainerForDisplay(s.trainer)}` : ""}`
  ).join("\n");
  const trainerLine = privateSessions[0]?.trainer && allSameTrainer ? `\nTrainer: ${formatTrainerForDisplay(privateSessions[0].trainer)}` : "";
  const adminTypeLabel = params.type === "group-private" ? "group private" : "private";
  const closedNote = await closedSideNote(privateSessions.map((s) => ({ type: params.type, date: s.date, startTime: s.startTime, endTime: s.endTime, trainer: s.trainer })));
  await sendAdminSMS(`NEW BOOKING (paid): ${params.parentName}\n${privateSessions.length} ${adminTypeLabel} sessions:\n${adminLines}${trainerLine}\nPlayers: ${params.kids}${closedNote}${params.submittedReferralCode ? `\nRef code: ${params.submittedReferralCode} ${params.privateReferrer ? "✓ applied" : "✗ NOT applied"}` : ""}`).catch(() => {});

  if (isPrivateType) {
    // Per-session, not just privateSessions[0] — a recurring series can
    // legitimately use a different trainer on different dates (e.g. an "Any
    // Available Trainer" package floating across substitutes week to week).
    for (const s of privateSessions) {
      await notifyTrainerOfNewBooking({
        trainer: s.trainer,
        parentName: params.parentName,
        kids: params.kids,
        sessionLabel: adminTypeLabel === "group private" ? "Group Private Session" : "Private Session",
        date: s.date,
        startTime: s.startTime,
        endTime: s.endTime,
        location: s.location,
      }).catch((err) => console.error("Trainer new-booking notify failed:", err));
    }
  }

  if (isPrivateType) {
    const calendarSyncFailures: string[] = [];
    for (const s of privateSessions) {
      try {
        await addPrivateSessionToCalendar({
          parentName: params.parentName,
          email: params.email,
          phone: params.phone,
          kids: params.kids,
          bookedDate: s.date,
          bookedStartTime: s.startTime,
          bookedEndTime: s.endTime,
          bookedLocation: s.location,
          trainer: s.trainer,
        });
      } catch (err) {
        console.error("Calendar sync error (private series, post-payment):", err);
        calendarSyncFailures.push(`${s.date} ${s.startTime}`);
      }
    }
    // Private sessions have no daily reconciliation cron (unlike
    // weekly/camp), so a failed sync here would never self-heal.
    if (calendarSyncFailures.length > 0) {
      await sendAdminSMS(`⚠️ Calendar sync FAILED for ${calendarSyncFailures.length} of ${privateSessions.length} session(s) in ${params.parentName}'s paid private series:\n${calendarSyncFailures.join("\n")}\nBooking is confirmed — add these to the calendar manually.`).catch(() => {});
    }
  }
}

/**
 * A checkout was never completed — either Stripe told us the session
 * expired, or the abandonment-sweep cron caught one the webhook missed.
 * Flips the batch to payment_abandoned and gives back any account credit
 * that was tentatively deducted when the pending booking was created
 * (they never actually paid, so it shouldn't be spent). Safe to call more
 * than once for the same batch — abandonPendingBookingBatch only touches
 * rows still pending_payment, so a repeat call is a no-op.
 */
export async function expireAbandonedBookingBatch(
  bookingBatchId: string,
  // Set only for a reschedule's price-increase topup checkout — the
  // client's ORIGINAL booking is deliberately left untouched until this
  // topup actually succeeds (see settleOldBookingForReschedule's doc
  // comment), so there's nothing to refund or restore on abandonment here —
  // it's exactly as if the reschedule was never attempted. Only changes the
  // admin-facing copy below.
  isRescheduleTopup?: boolean
): Promise<void> {
  const abandoned = await abandonPendingBookingBatch(bookingBatchId);
  if (abandoned.length === 0) return;

  for (const reg of abandoned) {
    if (reg.applied_account_credit && reg.applied_account_credit > 0) {
      await addAccountCredit(reg.email, reg.applied_account_credit).catch(() => {});
    }
    // A redeemed referral credit is decremented at booking-insert time,
    // before Stripe Checkout even exists — if they never actually paid, give
    // it back the same way applied_account_credit already is above.
    if (reg.used_referral_credit) {
      await addReferralCredit(reg.email).catch(() => {});
    }
  }
  const first = abandoned[0];

  // Informational, not urgent — an email instead of a text, since abandoned
  // checkouts happen constantly (someone starts, backs out) and there's
  // nothing to act on immediately.
  try {
    await sendAbandonedCheckoutEmail({
      parentName: first.parent_name,
      email: first.email,
      phone: first.phone,
      kids: first.kids,
      sessions: abandoned.map((reg) => ({
        sessionDetails: reg.session_details,
        bookedDate: reg.booked_date,
        sessionPrice: reg.session_price,
      })),
      isRescheduleTopup,
    });
  } catch (err) {
    console.error("Failed to send abandoned checkout email:", err);
  }
}

/** A monthly package's Checkout Session expired unused — mirrors
 *  expireAbandonedBookingBatch above, just for the monthly_packages table. */
export async function expireAbandonedPackage(packageId: string): Promise<void> {
  const pkg = await abandonPendingPackage(packageId);
  if (!pkg) return;
  // Same restoration expireAbandonedBookingBatch already does for a
  // registration — this function's doc comment claimed to mirror that one
  // but was missing this step, so account credit applied toward a package
  // purchase just vanished if the client never completed the Stripe
  // checkout for the remainder.
  if (pkg.applied_account_credit && pkg.applied_account_credit > 0) {
    await addAccountCredit(pkg.email, pkg.applied_account_credit).catch((err) =>
      console.error(`Failed to restore $${pkg.applied_account_credit} account credit after abandoned package ${packageId}:`, err)
    );
  }
  try {
    await sendAbandonedPackageEmail({
      parentName: pkg.parent_name,
      email: pkg.email,
      phone: pkg.phone,
      packageType: pkg.package_type,
      period: pkg,
    });
  } catch (err) {
    console.error("Failed to send abandoned package checkout email:", err);
  }
}

/**
 * Dispatches a checkout.session.expired event to the right table — mirrors
 * finalizePaidCheckoutSession's package_enrollment branch, since
 * client_reference_id means something different for each.
 */
// End an unpaid Stripe checkout now, the same way api/checkout/release
// does: Stripe expires it (the page can no longer be paid) and the booking
// goes through the normal abandonment path. A paid or mid-payment checkout
// is left alone (Stripe refuses to expire one being paid), so this can
// never take a spot from someone who actually paid. Returns true only if
// the hold is gone. Never throws.
async function endUnpaidCheckout(id: string): Promise<boolean> {
  try {
    const stripe = getStripe();
    let session = await stripe.checkout.sessions.retrieve(id);
    if (session.payment_status === "paid" || session.status === "complete") return false;
    if (session.status === "open") session = await stripe.checkout.sessions.expire(id);
    if (session.status === "expired") {
      await expireAbandonedCheckoutSession(session);
      return true;
    }
  } catch (err) {
    console.error(`Could not end checkout ${id}:`, err);
  }
  return false;
}

// A client starting a new booking has left any checkout they opened before
// (backed out of Stripe, closed the tab). That unpaid booking would still
// hold the same slot, and they'd be told their own session "may have just
// been booked." End those first.
export async function releaseOwnOpenCheckouts(email: string, phone: string): Promise<void> {
  try {
    for (const id of await getOwnPendingCheckoutSessionIds(email, phone)) await endUnpaidCheckout(id);
  } catch (err) {
    console.error("releaseOwnOpenCheckouts failed:", err);
  }
}

// Nobody gets more than 3 minutes on the Stripe page while holding a spot
// (see PENDING_PAYMENT_GRACE_MS). Run before every booking attempt: once a
// hold has run out, its checkout is ended so that page can't be paid for a
// spot someone else is about to take.
export async function expireStaleCheckouts(): Promise<void> {
  try {
    for (const id of await getStalePendingCheckoutSessionIds()) await endUnpaidCheckout(id);
  } catch (err) {
    console.error("expireStaleCheckouts failed:", err);
  }
}

export async function expireAbandonedCheckoutSession(session: Stripe.Checkout.Session): Promise<void> {
  const referenceId = session.client_reference_id;
  if (!referenceId) return;
  if (session.metadata?.purpose === "package_enrollment") {
    await expireAbandonedPackage(referenceId);
    return;
  }
  await expireAbandonedBookingBatch(referenceId, session.metadata?.purpose === "reschedule_topup");
  // The client never completed a reschedule-out-of-batch topup checkout —
  // release the bulk-batch claim it acquired before this checkout was even
  // created (see claim_batch_id/claim_token in the client route), or that
  // batch would stay locked forever since the webhook never fires for an
  // abandoned session.
  if (session.metadata?.claim_batch_id && session.metadata?.claim_token) {
    await releaseBulkBatch(session.metadata.claim_batch_id, session.metadata.claim_token).catch((err) =>
      console.error("Failed to release bulk-batch claim after abandoned reschedule topup:", err)
    );
  }
}

export function parseKidsList(kidsStr: string): string[] {
  if (!kidsStr.trim()) return [];
  if (kidsStr.includes("(")) {
    return kidsStr.split("), ").map((p, i, arr) =>
      i < arr.length - 1 ? p + ")" : p
    ).filter((s) => s.trim());
  }
  return kidsStr.split(",").map((s) => s.trim()).filter(Boolean);
}

export function playerLabel(playerStr: string): string {
  const idx = playerStr.indexOf(" (");
  return idx > -1 ? playerStr.substring(0, idx).trim() : playerStr.trim();
}

export interface PlayerEditPricing {
  newPlayers: string[];
  oldPlayers: string[];
  newKidsStr: string;
  newCount: number;
  oldCount: number;
  removedPlayers: string[];
  addedPlayers: string[];
  isLate: boolean;
  newPrice: number | null;
  lateFeeDue?: number;
  priceChanged: boolean;
  additionalLateFee: number;
  wasPaid: boolean;
  oldAmount: number;
  newAmount: number;
  // Positive = client owes more; negative = a credit is due back.
  priceDelta: number;
  // What a Stripe Checkout would actually charge for this change: the price
  // change plus any separate late fee, netted together. Removing a player
  // late from a paid weekly booking (2 kids at $50, one removed) is a $50
  // decrease and a $25 fee: nothing to charge, $25 back as credit. Until
  // 2026-11-23 the fee was charged on its own and the decrease was dropped
  // whenever a checkout was needed, so that parent paid $125 for $75.
  totalOwedViaCheckout: number;
  // Account credit owed back when the change nets to less than what was
  // paid (only for a paid booking).
  creditDue: number;
  // The late fee is settled out of money already paid or through this
  // change's own checkout, so nothing is still "due" from the client.
  lateFeeCovered: boolean;
}

// Computes exactly what a roster change to `reg` would cost, WITHOUT
// mutating anything — shared between a client-facing preview (so the
// parent sees the real number before agreeing to pay) and the actual
// PATCH handler that charges it. Using the same function for both is what
// guarantees the preview can never quote a different amount than what
// Stripe actually charges a moment later.
export async function computePlayerEditPricing(
  reg: Registration,
  players: string[]
): Promise<PlayerEditPricing> {
  const newPlayers = players.filter((p) => p.trim());
  const oldPlayers = parseKidsList(reg.kids);
  const newKidsStr = newPlayers.join(", ");
  const newCount = newPlayers.length;
  const oldCount = oldPlayers.length;

  const removedPlayers = oldPlayers.filter((op) => !newPlayers.includes(op)).map(playerLabel);
  const addedPlayers = newPlayers.filter((np) => !oldPlayers.includes(np)).map(playerLabel);

  const isLate = !!(reg.booked_date && reg.booked_start_time &&
    isLateAction(reg.booked_date, reg.booked_start_time, reg.created_at, reg.admin_change_at));

  let newPrice: number | null = reg.session_price;
  let lateFeeDue: number | undefined;
  let priceChanged = false;
  // A late weekly removal owes this as a SEPARATE fee on top of whatever the
  // roster-size price change works out to (unlike private, where the late
  // penalty is already baked directly into newPrice via the blended tier
  // price below) — this is what actually gets collected via Stripe for it.
  let additionalLateFee = 0;
  const isPrivate = reg.type === "private" || reg.type === "group-private";

  if (isPrivate && reg.booked_start_time && reg.booked_end_time) {
    const duration = Math.max(60, parseTimeToMins(reg.booked_end_time) - parseTimeToMins(reg.booked_start_time));
    const oldTierHigh = oldCount >= 4;
    const newTierHigh = newCount >= 4;
    if (oldTierHigh !== newTierHigh) {
      const trainerTier = getTrainerTier(reg.booked_trainer);
      const lowPrice = calcPrivatePrice(duration, 1, trainerTier);
      const highPrice = calcPrivatePrice(duration, 4, trainerTier);
      if (!newTierHigh) {
        // 4+ → 1-3: dropping tier
        newPrice = isLate ? Math.round((lowPrice + highPrice) * 100 / 2) / 100 : lowPrice;
        if (isLate) lateFeeDue = Math.round((newPrice - lowPrice) * 100) / 100;
      } else {
        // 1-3 → 4+: gaining tier (no fee)
        newPrice = highPrice;
      }
      priceChanged = true;
    }
  } else if (reg.type === "weekly" && reg.booked_group && reg.booked_date && reg.booked_start_time) {
    // Live per-player price for THIS one session, looked up from the sheet
    // — a flat $50/head estimate ignored the group's actual rate (e.g. a $30
    // Pickup slot). No volume-discount tier applies here — that discount is
    // for booking several DIFFERENT sessions together, not for how many
    // players attend this one single session.
    try {
      const liveSessions = await getWeeklySchedule({ noCache: true });
      const liveMatch = liveSessions.find((s) => normLabel(s.group) === normLabel(reg.booked_group) && s.date === reg.booked_date && s.startTime === reg.booked_start_time);
      if (liveMatch) {
        const newGroupPrice = Math.round(liveMatch.price * newCount * 100) / 100;
        if (newGroupPrice !== reg.session_price) {
          newPrice = newGroupPrice;
          priceChanged = true;
        }
        if (isLate && removedPlayers.length > 0) {
          // The flat late fee everywhere else on the site: 50% of the full
          // price, here per removed player ($25 for a $50 group).
          lateFeeDue = Math.round(removedPlayers.length * liveMatch.price * 0.5 * 100) / 100;
          additionalLateFee = lateFeeDue;
        }
      } else {
        console.error(`Player edit pricing: couldn't find "${reg.booked_group}" on ${reg.booked_date} ${reg.booked_start_time} in the live sheet — price left unchanged. Verify manually.`);
      }
    } catch (err) {
      console.error("Player edit pricing: live price lookup failed — price left unchanged.", err);
    }
  }

  const wasPaid = !!reg.is_paid || !!reg.stripe_payment_intent_id;
  const appliedCredit = reg.applied_account_credit || 0;
  const oldAmount = Math.max(0, (reg.is_free ? Math.round((reg.session_price ?? 0) * 0.5 * 100) / 100 : (reg.session_price ?? 0)) - appliedCredit);
  const newAmount = priceChanged
    ? Math.max(0, (reg.is_free && isPrivate ? Math.round((newPrice ?? 0) * 0.5 * 100) / 100 : (newPrice ?? 0)) - appliedCredit)
    : oldAmount;
  const priceDelta = priceChanged ? Math.round((newAmount - oldAmount) * 100) / 100 : 0;
  const net = Math.round((priceDelta + additionalLateFee) * 100) / 100;
  const totalOwedViaCheckout = Math.max(0, net);
  const creditDue = wasPaid && net < 0 ? -net : 0;
  const lateFeeCovered = wasPaid && (lateFeeDue ?? 0) > 0;

  return {
    newPlayers, oldPlayers, newKidsStr, newCount, oldCount,
    removedPlayers, addedPlayers, isLate, newPrice, lateFeeDue, priceChanged,
    additionalLateFee, wasPaid, oldAmount, newAmount, priceDelta, totalOwedViaCheckout, creditDue, lateFeeCovered,
  };
}

// Pure math, no DB calls — how much of a late reschedule's 50%-of-full-price
// forfeiture gets credited, and how much of that credit actually applies
// toward the new session's price. Shared between a route handler's PREVIEW of
// this (to size the Stripe topup Checkout charge, before anything is real)
// and settleOldBookingForReschedule's REAL application of it (after payment
// actually succeeds) — using the same function for both guarantees the
// number a client is asked to pay always matches the number that actually
// gets applied later, rather than two independently-written copies of this
// math silently drifting apart.
//
// `fullPrice` is the session's own undiscounted price — for a plain
// (non-bulk) booking this always equals `oldPaidAmount` (no discount to
// reconstruct), so passing `oldPaidAmount` there reproduces the exact old
// "50% of what you paid" behavior. For a bulk-discounted weekly session it's
// the group's real full rate (see fullPriceForWeeklyRow) — the fee is always
// a flat 50% of that, never 50% of the discounted amount actually paid, and
// never simply forfeited outright: whatever's left after the fee (floored at
// $0, never negative — a shortfall here is just erased, treated the same as
// a no-show, not billed as an extra charge) carries forward as credit.
export function computeLateFeeAmounts(
  oldPaidAmount: number,
  fullPrice: number,
  newPriceKnown: boolean,
  newEffectivePrice: number | undefined
): { lateFeeCredited: number; lateFeeCreditApplied: number } {
  const lateFee = Math.round(fullPrice * 0.5 * 100) / 100;
  const lateFeeCredited = Math.max(0, Math.round((oldPaidAmount - lateFee) * 100) / 100);
  const lateFeeCreditApplied = newPriceKnown && newEffectivePrice != null && newEffectivePrice > 0 && lateFeeCredited > 0
    ? Math.min(lateFeeCredited, newEffectivePrice)
    : 0;
  return { lateFeeCredited, lateFeeCreditApplied };
}

/**
 * What money has to move when a booking is rescheduled.
 *
 * The important input is how much value was ALREADY collected for the old
 * session, which is the card charge plus any account credit spent on it.
 * Account credit is real money the family handed over earlier, so it counts
 * exactly like a card payment here. Missing that was a live bug: a session
 * paid entirely with account credit had no Stripe payment intent, the whole
 * reconciliation was skipped, and switching it to a more expensive private
 * session collected nothing — while the cancellation of the old row handed
 * the credit back too, so the family got the upgrade free and kept their
 * credit (2026-09-18, Christine Sirota: $50 credit group -> $125 private,
 * charged $0, credit returned).
 *
 * Pure function — no DB, no Stripe, no clock — so the math can be tested
 * directly (tools/test-reschedule-money.mjs).
 */
export function computeRescheduleMoney(params: {
  /** Refundable amount still sitting on the old row's card charge (0 if none). */
  stripePaidAmount: number;
  /** Account credit that was spent on the old row. */
  creditPaidAmount: number;
  /** The old session's undiscounted price — the 50% late fee is half of this. */
  oldFullPrice: number;
  isLate: boolean;
  newPriceKnown: boolean;
  newEffectivePrice?: number;
  /**
   * Overrides the collected total when the old row is leaving a bulk-discount
   * batch — that settlement already nets out the surviving sessions' re-pricing.
   */
  bulkBasisAmount?: number | null;
}): {
  /** "charge" = send them to Checkout for `amount`; "refund" = give `amount` back as account credit. */
  kind: "charge" | "refund" | "none";
  amount: number;
  /** Account credit to re-apply to the NEW row (it was already spent, so it carries forward). */
  creditCarriedForward: number;
  lateFeeCredited: number;
  lateFeeCreditApplied: number;
} {
  const round = (n: number) => Math.round(n * 100) / 100;
  const stripePaid = Math.max(0, params.stripePaidAmount || 0);
  const creditPaid = Math.max(0, params.creditPaidAmount || 0);
  const collected = params.bulkBasisAmount != null
    ? Math.max(0, round(params.bulkBasisAmount))
    : round(stripePaid + creditPaid);
  const newPrice = params.newPriceKnown && params.newEffectivePrice != null ? params.newEffectivePrice : undefined;

  const none = { kind: "none" as const, amount: 0 };

  if (params.isLate) {
    // Policy: the old payment is forfeited as a flat 50%-of-full-price fee,
    // and whatever is left over is credited straight onto the new session.
    const { lateFeeCredited, lateFeeCreditApplied } = computeLateFeeAmounts(
      collected,
      params.oldFullPrice,
      params.newPriceKnown,
      newPrice
    );
    if (newPrice == null || newPrice <= 0) {
      return { ...none, creditCarriedForward: 0, lateFeeCredited, lateFeeCreditApplied };
    }
    const owed = round(newPrice - lateFeeCreditApplied);
    return {
      kind: owed > 0.005 ? "charge" : "none",
      amount: owed > 0.005 ? owed : 0,
      // The forfeiture already accounts for everything collected, including
      // the credit — carrying it forward on top would count it twice.
      creditCarriedForward: 0,
      lateFeeCredited,
      lateFeeCreditApplied,
    };
  }

  if (newPrice == null) {
    return { ...none, creditCarriedForward: 0, lateFeeCredited: 0, lateFeeCreditApplied: 0 };
  }

  // On time: their money carries forward and only the difference moves.
  const delta = round(newPrice - collected);
  // Credit is consumed by the new session before anything is handed back, so
  // a cheaper session returns the surplus rather than the credit itself.
  const creditCarriedForward = Math.min(creditPaid, newPrice, collected);
  if (delta > 0.005) {
    return { kind: "charge", amount: delta, creditCarriedForward, lateFeeCredited: 0, lateFeeCreditApplied: 0 };
  }
  if (delta < -0.005) {
    // Only CARD money can be handed back here. The credit side of a surplus
    // needs no action at all: the old row's cancellation already returns its
    // account credit to the balance, and only the part that covers the new
    // session (creditCarriedForward) is taken back out — crediting the
    // surplus again on top would pay the family twice for the same money.
    const cardSurplus = Math.min(round(Math.abs(delta)), stripePaid);
    if (cardSurplus > 0.005) {
      return { kind: "refund", amount: cardSurplus, creditCarriedForward, lateFeeCredited: 0, lateFeeCreditApplied: 0 };
    }
    return { ...none, creditCarriedForward, lateFeeCredited: 0, lateFeeCreditApplied: 0 };
  }
  return { ...none, creditCarriedForward, lateFeeCredited: 0, lateFeeCreditApplied: 0 };
}

// Narrow, structural row shape for the bulk-discount pricing functions below
// — mirrors resolvedSessionPrice's own approach (a structural subset rather
// than the full Registration type) so callers with a partial `select()`
// (e.g. the admin routes, which don't fetch every Registration column) can
// pass their row straight through without constructing a fake full row.
type WeeklyPricingRow = {
  id: string;
  type: string;
  session_price: number | null;
  full_session_price?: number | null;
  is_bulk_discounted?: boolean;
  applied_account_credit?: number;
  booking_batch_id?: string | null;
  total_participants: number;
  booked_group: string | null;
  booked_date: string | null;
  booked_start_time: string | null;
  booked_trainer?: string | null;
  is_free: boolean;
  used_referral_credit?: boolean | null;
};

// Best-effort reconstruction of a weekly row's undiscounted full price.
// `full_session_price` (stamped at booking/reschedule time going forward —
// see supabase-migration-full-session-price.sql) is authoritative and always
// used when present. It's only ever missing for a row booked before that
// column existed, in which case the group's CURRENT live rate from the
// schedule sheet stands in (the same source already used to price a fresh
// reschedule) — and only if even that lookup fails (e.g. the group no longer
// exists on the sheet) does this fall back to reconstructing it from the
// stored, already-discounted `session_price` and a guessed tier (10% if
// `is_bulk_discounted`, since the flag alone doesn't distinguish 10% from
// 15%; this last-resort branch should be effectively unreachable for any row
// created after this migration shipped).
export async function fullPriceForWeeklyRow(row: WeeklyPricingRow): Promise<number> {
  if (row.full_session_price != null) return row.full_session_price;
  if (row.booked_group && row.booked_date && row.booked_start_time) {
    try {
      const sessions = await getWeeklySchedule({ noCache: true });
      const live = sessions.find((s) => s.group === row.booked_group && s.date === row.booked_date && s.startTime === row.booked_start_time);
      if (live) return Math.round(live.price * (row.total_participants || 1) * 100) / 100;
    } catch {
      // fall through to the reconstruction below
    }
  }
  const stored = row.session_price ?? 0;
  const guessedPct = row.is_bulk_discounted ? 0.10 : 0;
  return guessedPct > 0 ? Math.round((stored / (1 - guessedPct)) * 100) / 100 : stored;
}

// How many CONFIRMED weekly sessions currently share a booking_batch_id —
// this is the count a reschedule should price its new session's volume
// discount against. A reschedule swaps one session for another within the
// same batch (the batch's total count doesn't change), unlike a cancellation
// which actually shrinks it (see computeBulkWeeklySettlement) — so the OLD
// row, still confirmed at the moment a reschedule is requested, is exactly
// the count that will still hold true once the swap completes.
export async function countConfirmedInBatch(bookingBatchId: string): Promise<number> {
  const rows = await getRegistrationsByBatchId(bookingBatchId);
  return rows.filter((r) => r.status === "confirmed").length;
}

// The volume discount a weekly session keeps when it's rescheduled to
// another weekly session: the one it was bought at. Artemios's rule
// (2026-10-28): a client who booked a discounted bundle can reschedule any
// session in it without paying the discount back.
//
// Re-counting the bundle at reschedule time used to decide this, and the
// count drops whenever one of its sessions is no longer "confirmed" — no-
// showed, cancelled by the trainer (the sheet-deletion cron doesn't re-price
// the bundle), or moved out by an admin. Below 4 the discount vanished and
// the client was charged the difference for simply moving a session. Now a
// session marked discounted keeps the tier its own stored prices show (15%
// or 10%; at least 10% when its full price wasn't stored), and the bundle
// count can only raise it, never take it away. A bundle the client shrank
// themselves by cancelling is already re-priced at that cancellation
// (computeBulkWeeklySettlement clears is_bulk_discounted on the survivors),
// so this doesn't hand the discount back to anyone who gave it up.
export async function rescheduleDiscountPct(row: WeeklyPricingRow): Promise<number> {
  if (row.type !== "weekly") return 0;
  const bundlePct = row.booking_batch_id ? volumeDiscountPct(await countConfirmedInBatch(row.booking_batch_id)) : 0;
  if (!row.is_bulk_discounted) return bundlePct;
  let boughtPct = 0.10;
  if (row.full_session_price && row.full_session_price > 0 && row.session_price != null) {
    const paidPct = 1 - row.session_price / row.full_session_price;
    if (paidPct >= 0.125) boughtPct = 0.15;
  }
  return Math.max(boughtPct, bundlePct);
}

export interface BulkWeeklySettlement {
  // Net of this row's own applied_account_credit (which the caller refunds
  // separately, unconditionally, same as always) and — when late — the flat
  // 50%-of-full-price fee. Never negative.
  refundOrCreditAmount: number;
  // What the flat late fee actually took, capped at whatever was available
  // to take (never more than refundOrCreditAmount would have been pre-fee) —
  // 0 when this isn't a late settlement.
  lateFeeKept: number;
  // This row's own full undiscounted price — exposed so callers can log/
  // display it (e.g. the "half of full price" late-fee basis) without
  // redoing the lookup.
  fullPrice: number;
  // Corrected session_price/is_bulk_discounted for every OTHER still-confirmed
  // row sharing this batch, only populated when removing this row actually
  // drops the batch below the 4- or 8-session discount threshold. Apply via
  // updateRegistrationsPricing.
  siblingUpdates: { id: string; sessionPrice: number; isBulkDiscounted: boolean }[];
}

/**
 * The single source of truth for what a weekly session's cancellation (or a
 * reschedule that takes it out of its bulk batch — see settleOldBookingForReschedule)
 * is actually worth in refund/credit terms, accounting for the 10%/15%
 * volume discount. Cancelling one session out of a bulk-discounted batch can
 * drop the REMAINING sessions below the discount threshold they were
 * originally priced at — this re-evaluates the whole batch's tier and true
 * settles the shortfall against the row that's actually leaving, correcting
 * the siblings' stored prices so a later cancellation in the same batch
 * starts from a correct baseline instead of compounding the error.
 *
 * For anything that isn't a weekly row in a batch (a plain private/group-
 * private session, or a weekly row with no booking_batch_id — e.g. one
 * booked before that column existed), this reduces to exactly today's plain
 * behavior: on-time = 100% of what was paid, late = flat 50% of it.
 */
export async function computeBulkWeeklySettlement(reg: WeeklyPricingRow, isLate: boolean): Promise<BulkWeeklySettlement> {
  const appliedCredit = reg.applied_account_credit || 0;
  const isBulkWeekly = reg.type === "weekly" && !!reg.booking_batch_id;

  const finalize = (stickerAmount: number, fullPrice: number, siblingUpdates: BulkWeeklySettlement["siblingUpdates"]): BulkWeeklySettlement => {
    const cardBasis = Math.max(0, Math.round((stickerAmount - appliedCredit) * 100) / 100);
    if (!isLate) return { refundOrCreditAmount: cardBasis, lateFeeKept: 0, fullPrice, siblingUpdates };
    const lateFee = Math.round(fullPrice * 0.5 * 100) / 100;
    return {
      refundOrCreditAmount: Math.max(0, Math.round((cardBasis - lateFee) * 100) / 100),
      lateFeeKept: Math.min(lateFee, cardBasis),
      fullPrice,
      siblingUpdates,
    };
  };

  if (!isBulkWeekly) {
    const paidAmount = Math.max(0, resolvedSessionPrice(reg) - appliedCredit);
    // No discount concept outside a weekly batch — the row's own paid amount
    // (already net of its own credit) doubles as both the sticker price and
    // the full price, exactly reproducing the old flat-50%-of-what-you-paid
    // policy once `finalize` nets appliedCredit again (a harmless no-op:
    // appliedCredit was already backed out here, so `cardBasis` === paidAmount).
    return finalize(resolvedSessionPrice(reg), paidAmount, []);
  }

  const siblings = (await getRegistrationsByBatchId(reg.booking_batch_id!)).filter(
    (r) => r.status === "confirmed" && r.id !== reg.id
  );
  const nBefore = siblings.length + 1;
  const nAfter = siblings.length;
  const oldPct = volumeDiscountPct(nBefore);
  const newPct = volumeDiscountPct(nAfter);
  const fullPrice = await fullPriceForWeeklyRow(reg);

  if (oldPct === newPct) {
    return finalize(resolvedSessionPrice(reg), fullPrice, []);
  }

  // The batch's tier is dropping — true up: what the family paid for all
  // `nBefore` sessions (sticker prices, as currently stored) vs. what the
  // `nAfter` survivors actually owe at the new, lower tier. The shortfall
  // comes entirely out of THIS row's settlement; the survivors' stored
  // prices get corrected to match going forward.
  const totalPaidBefore = resolvedSessionPrice(reg) + siblings.reduce((sum, s) => sum + (s.session_price ?? 0), 0);
  const siblingFullPrices = await Promise.all(siblings.map((s) => fullPriceForWeeklyRow(s)));
  const totalOwedAfter = siblingFullPrices.reduce((sum, p) => sum + Math.round(p * (1 - newPct) * 100) / 100, 0);
  const stickerAmount = Math.max(0, Math.round((totalPaidBefore - totalOwedAfter) * 100) / 100);
  const siblingUpdates = siblings.map((s, i) => ({
    id: s.id,
    sessionPrice: Math.round(siblingFullPrices[i]! * (1 - newPct) * 100) / 100,
    isBulkDiscounted: newPct > 0,
  }));

  return finalize(stickerAmount, fullPrice, siblingUpdates);
}

export interface SettleOldBookingForRescheduleParams {
  reg: Registration;
  isLateReschedule: boolean;
  // The old session's own full undiscounted price — the flat 50% late-fee
  // basis (see computeLateFeeAmounts). For a non-bulk session this is the
  // same as what was actually paid; the caller gets it from
  // computeBulkWeeklySettlement's/fullPriceForWeeklyRow's fullPrice.
  fullPrice: number;
  // True when the OLD session was weekly, part of a bulk-discount batch, and
  // this reschedule moves it to a non-weekly type (or otherwise out of that
  // batch) — the batch's total session count actually shrinks by one here,
  // same as a cancellation, so the survivors need the same tier true-up
  // (computeBulkWeeklySettlement) rather than the simple flat-fee-only path
  // used when a reschedule just swaps one weekly session for another within
  // the same batch (count unchanged).
  leavesBulkBatch: boolean;
  resolvedTrainer: string | undefined;
  newSessionDetails: string;
  newEffectivePrice: number | undefined;
  newPriceKnown: boolean;
  // Only set once the new session's Stripe topup has actually been paid
  // (called from the webhook) — folds the real charged amount straight into
  // the SAME late_fee_events row this function logs, instead of the old
  // two-phase "log a placeholder now, patch in the real amount later once
  // payment confirms" dance, which is no longer needed now that this whole
  // function only ever runs once the outcome is already real.
  amountChargedExtra?: number;
}

export interface SettleOldBookingForRescheduleResult {
  // False only if the old row was no longer "confirmed" by the time this
  // ran (a race — e.g. a duplicate webhook delivery, or the client
  // double-submitting the reschedule and completing both payments). Every
  // other field is a zeroed no-op in that case; the caller should treat this
  // as "someone else already settled it," not retry.
  cancelled: boolean;
  lateFeeCredited: number;
  lateFeeCreditApplied: number;
  packageSessionForfeited: boolean;
  // True only when a late reschedule's flat 50%-of-full-price fee consumed
  // everything that was paid (or more) — nothing carries forward as credit.
  // Same "erasure" floor as a late cancellation, not a fixed bulk-discount
  // policy — see computeLateFeeAmounts.
  fullForfeitNoRefund: boolean;
}

/**
 * The "old booking is really gone now" half of a reschedule — cancels the
 * original registration and fires every side effect that follows from that
 * (trainer notified, referral/account credit refunded, calendar event
 * removed, and — for a late reschedule — the 50% forfeiture credited and
 * applied toward the new session, logged to late_fee_events). Called from
 * exactly two places:
 *   - Synchronously from the client reschedule route, when no further
 *     Stripe payment is needed (same price, a price decrease, or a late
 *     reschedule whose credit fully covers the new session) — the whole
 *     reschedule completes in one request, so there's no async gap to worry
 *     about; this mirrors exactly what used to be inlined at the top of
 *     that route.
 *   - From the Stripe webhook, once a required topup payment actually
 *     succeeds — NOT synchronously when the reschedule is first requested.
 *     This is the fix for the real incident that motivated splitting this
 *     out: previously the old booking was cancelled (and, if late, its 50%
 *     fee already credited) the instant the client submitted the form,
 *     before they'd paid anything toward the new session — so an abandoned
 *     Stripe Checkout left them with no original booking, a fee already
 *     taken, and no new session actually booked. Deferring this call until
 *     payment is confirmed means an abandoned/expired checkout now leaves
 *     the original booking completely untouched, exactly as if the
 *     reschedule had never been attempted — no fee, no credit, no cancelled
 *     slot, nothing to refund or restore.
 */
export async function settleOldBookingForReschedule(params: SettleOldBookingForRescheduleParams): Promise<SettleOldBookingForRescheduleResult> {
  const { reg, isLateReschedule, fullPrice, leavesBulkBatch, resolvedTrainer, newSessionDetails, newEffectivePrice, newPriceKnown, amountChargedExtra } = params;

  const oldCancelled = await cancelRegistration(reg.manage_token, isLateReschedule);
  if (!oldCancelled) {
    return { cancelled: false, lateFeeCredited: 0, lateFeeCreditApplied: 0, packageSessionForfeited: false, fullForfeitNoRefund: false };
  }

  if (reg.package_id) {
    try {
      const used = await countPackageSessionsUsed(reg.package_id);
      await setPackageSessions(reg.package_id, used);
    } catch {
      // non-critical — don't fail the reschedule settlement over this
    }
  }

  // Notify the OLD trainer their slot is gone if this reschedule swaps to a
  // different trainer.
  if (reg.booked_trainer && reg.booked_trainer !== resolvedTrainer && reg.booked_date && reg.booked_start_time) {
    await notifyTrainerOfCancellation({
      trainer: reg.booked_trainer,
      parentName: reg.parent_name,
      sessionLabel: reg.type === "weekly" ? (reg.booked_group || "Group Session") : reg.type === "group-private" ? "Group Private Session" : "Private Session",
      date: reg.booked_date,
      startTime: reg.booked_start_time,
      endTime: reg.booked_end_time || reg.booked_start_time,
      location: reg.booked_location || "",
    }).catch((err) => console.error("Trainer reschedule-cancel notify failed:", err));
  }

  // Refund referral credit from the old booking (always — they'll re-apply to the new one if they want)
  if (reg.used_referral_credit && reg.email) {
    await addReferralCredit(reg.email).catch(() => {});
  }

  // Refund account credit from the old booking (same — they can re-apply to the new one)
  if (reg.applied_account_credit && reg.email) {
    await addAccountCredit(reg.email, reg.applied_account_credit).catch(() => {});
  }

  // Sync calendar for the old booking
  if (reg.booked_date && reg.booked_start_time) {
    const wasPrivate = reg.type === "private" || reg.type === "group-private";
    try {
      if (wasPrivate) {
        await deletePrivateSessionFromCalendar({ email: reg.email, bookedDate: reg.booked_date, bookedStartTime: reg.booked_start_time });
      } else {
        const sessionLabel = reg.booked_group || reg.session_details.split(" — ")[0] || "Group Session";
        await upsertGroupSessionCalendarEvent({
          sessionType: reg.type as "weekly" | "camp",
          sessionLabel,
          bookedDate: reg.booked_date,
          bookedStartTime: reg.booked_start_time,
          bookedEndTime: reg.booked_end_time || reg.booked_start_time,
          bookedLocation: reg.booked_location || "",
          kidsJustRegistered: reg.kids,
          participantsJustRegistered: reg.total_participants || 1,
        });
      }
    } catch (err) {
      console.error("Calendar sync error (reschedule old):", err);
    }
  }

  const oldPaymentIntentId = reg.stripe_payment_intent_id || undefined;
  // Everything that was actually collected for the old session: the card
  // charge PLUS any account credit spent on it. Credit is money the family
  // already handed over, so the late-fee math has to see it — otherwise a
  // credit-paid session looks like it cost nothing, nothing is forfeited,
  // nothing carries forward, and the client is asked for the new session's
  // full price while their credit is quietly handed back (see
  // computeRescheduleMoney, which sizes the charge off this same total).
  // (The row's own price already IS card + credit: applied_account_credit is
  // the slice of it the credit covered, the rest went through Stripe.)
  const oldPaidAmount = Math.max(0, resolvedSessionPrice(reg));

  let lateFeeCredited = 0;
  let lateFeeCreditApplied = 0;
  let fullForfeitNoRefund = false;
  if (oldPaymentIntentId) {
    if (leavesBulkBatch) {
      // Moving this session out of its bulk-discount batch entirely (a
      // type-switch reschedule) shrinks the batch by one, same as a
      // cancellation would — re-price the survivors to whatever tier they
      // now actually qualify for. On-time, the credit this produces already
      // flowed through priceReconciliation (computed the same way in the
      // route handler's preview); only the late-fee-adjusted version needs
      // capturing here.
      const settlement = await computeBulkWeeklySettlement(reg, isLateReschedule);
      if (settlement.siblingUpdates.length > 0) {
        await updateRegistrationsPricing(settlement.siblingUpdates).catch((err) =>
          console.error("Sibling re-pricing failed after bulk-discount tier true-up (reschedule out of batch):", err)
        );
      }
      if (isLateReschedule) lateFeeCredited = settlement.refundOrCreditAmount;
    } else if (isLateReschedule) {
      const amounts = computeLateFeeAmounts(oldPaidAmount, fullPrice, newPriceKnown, newEffectivePrice);
      lateFeeCredited = amounts.lateFeeCredited;
    }
    if (isLateReschedule) {
      fullForfeitNoRefund = lateFeeCredited <= 0;
      if (lateFeeCredited > 0) await addAccountCredit(reg.email, lateFeeCredited).catch(() => {});
      if (newPriceKnown && newEffectivePrice != null && newEffectivePrice > 0 && lateFeeCredited > 0) {
        const toApply = Math.min(lateFeeCredited, newEffectivePrice);
        const applied = await deductAccountCredit(reg.email, toApply).catch(() => false);
        if (applied) lateFeeCreditApplied = toApply;
      }
      await logLateFeeEvent({
        registrationId: reg.id,
        parentName: reg.parent_name,
        email: reg.email,
        kids: reg.kids,
        sessionType: reg.type,
        sessionDetails: reg.session_details,
        bookedDate: reg.booked_date,
        bookedStartTime: reg.booked_start_time,
        action: "reschedule",
        initiatedBy: "client",
        amountKept: Math.round((oldPaidAmount - lateFeeCredited) * 100) / 100,
        amountCredited: lateFeeCredited,
        amountApplied: lateFeeCreditApplied,
        amountChargedExtra: amountChargedExtra || undefined,
        newSessionDetails,
      });
    }
  }

  const packageSessionForfeited = !!(reg.package_id && isLateReschedule);
  if (packageSessionForfeited) {
    await logLateFeeEvent({
      registrationId: reg.id,
      parentName: reg.parent_name,
      email: reg.email,
      kids: reg.kids,
      sessionType: reg.type,
      sessionDetails: reg.session_details,
      bookedDate: reg.booked_date,
      bookedStartTime: reg.booked_start_time,
      action: "reschedule",
      initiatedBy: "client",
      newSessionDetails,
    });
  }

  return { cancelled: true, lateFeeCredited, lateFeeCreditApplied, packageSessionForfeited, fullForfeitNoRefund };
}

export interface FinalizeRescheduleTopupParams {
  parentName: string;
  email: string;
  phone: string;
  kids: string;
  type: string;
  oldSessionDetails: string;
  newSessionDetails: string;
  manageToken: string;
  // The OLD booking's own manage_token — looked up fresh here (rather than
  // trusting a payload built back when the reschedule was first requested)
  // so settleOldBookingForReschedule always acts on its actual current state.
  originalManageToken: string;
  bookedDate: string;
  bookedStartTime: string;
  bookedEndTime: string;
  bookedLocation: string;
  bookedGroup?: string;
  bookedTrainer?: string;
  totalParticipants: number;
  smsConsent: boolean;
  isLateReschedule: boolean;
  // Account credit the OLD booking was paid with, which should end up on the
  // new row instead of back in the family's spendable balance. Sized at
  // request time by computeRescheduleMoney and carried through Checkout
  // metadata; only applied for real here, after settlement has handed that
  // credit back, so there is something to deduct.
  creditCarriedForward?: number;
  // The old session's own full undiscounted price — see
  // SettleOldBookingForRescheduleParams.fullPrice.
  fullPrice: number;
  // See SettleOldBookingForRescheduleParams.leavesBulkBatch.
  leavesBulkBatch: boolean;
  amountCharged: number;
  // The NEW (already-confirmed) booking's own effective price — used only to
  // cap how much of a late reschedule's credit applies toward it; always
  // known by this point since the row is real and priced.
  newEffectivePrice: number;
  // Set only when the new session stays within the OLD session's bulk-
  // discount batch (same weekly group headcount, so the tier doesn't
  // change) — the new row was created under its own fresh payment-tracking
  // booking_batch_id (required so paying for it doesn't stamp its checkout
  // session id onto unrelated already-confirmed siblings), so once payment
  // is confirmed here it needs re-linking to its true discount batch.
  discountBatchId?: string;
  // Set only when leavesBulkBatch's claimBulkBatch call (in the route
  // handler, before this checkout was even created) is still holding a
  // lock on the OLD session's batch — released in a finally below,
  // regardless of whether settlement actually succeeded, so an abandoned
  // claim never survives past this function running.
  claimBatchId?: string;
  claimToken?: string;
}

/**
 * A reschedule needed real money to move (the new session costs more than
 * what was already paid on the old one) — the client was sent to Stripe
 * Checkout for just the difference (or, after a late reschedule's 50% fee,
 * the new session's full price) and the webhook calls this once that
 * payment actually succeeds. The old booking is deliberately left fully
 * untouched until THIS point — see settleOldBookingForReschedule's own doc
 * comment for why (an abandoned/expired Checkout must leave the client
 * exactly where they started, not mid-cancelled with a fee already taken).
 */
export async function finalizeRescheduleTopup(params: FinalizeRescheduleTopupParams): Promise<void> {
  try {
  const isPrivateType = params.type === "private" || params.type === "group-private";

  const oldReg = await getRegistrationByToken(params.originalManageToken);
  let lateFeeCredited = 0;
  let lateFeeCreditApplied = 0;
  let packageSessionForfeited = false;
  let fullForfeitNoRefund = false;
  let settlementFailed = false;
  if (!oldReg) {
    console.error(`finalizeRescheduleTopup: original booking (token ${params.originalManageToken}) not found — settlement skipped, new booking still confirmed.`);
    settlementFailed = true;
  } else {
    const settled = await settleOldBookingForReschedule({
      reg: oldReg,
      isLateReschedule: params.isLateReschedule,
      fullPrice: params.fullPrice,
      leavesBulkBatch: params.leavesBulkBatch,
      resolvedTrainer: params.bookedTrainer,
      newSessionDetails: params.newSessionDetails,
      newEffectivePrice: params.newEffectivePrice,
      newPriceKnown: true,
      amountChargedExtra: params.amountCharged,
    });
    if (!settled.cancelled) {
      console.error(`finalizeRescheduleTopup: original booking (token ${params.originalManageToken}) was no longer confirmed by payment time — settlement skipped (likely a duplicate webhook or a double-submitted reschedule), new booking still confirmed.`);
      settlementFailed = true;
    }
    lateFeeCredited = settled.lateFeeCredited;
    lateFeeCreditApplied = settled.lateFeeCreditApplied;
    packageSessionForfeited = settled.packageSessionForfeited;
    fullForfeitNoRefund = settled.fullForfeitNoRefund;
  }

  // If the old booking couldn't be settled (most likely: the client
  // independently cancelled it themselves in another tab while this topup
  // checkout was still open), the client already got a full refund/credit
  // for the old session through THAT path — leaving the new booking
  // confirmed here would give them a different session for only the topup
  // delta, with the business eating the rest. Undo instead: cancel the new
  // booking and refund exactly what this checkout charged, the same
  // "charge went through but the precondition didn't hold, so bring it back
  // rather than keep it" pattern finalizePlayerEditTopup already uses below.
  if (settlementFailed) {
    const topupTotalWithFee = Math.round((params.amountCharged + calcServiceFee(params.amountCharged)) * 100) / 100;
    const newReg = await getRegistrationByToken(params.manageToken);
    if (newReg?.applied_account_credit && newReg.email) {
      await addAccountCredit(newReg.email, newReg.applied_account_credit).catch((err) =>
        console.error("Failed to refund new booking's applied account credit after reschedule-topup settlement failure:", err)
      );
    }
    const cancelled = await cancelRegistration(params.manageToken, false, 0);
    if (cancelled && newReg?.stripe_payment_intent_id && topupTotalWithFee > 0) {
      await issueStripeRefund({
        email: params.email,
        manageToken: params.manageToken,
        paymentIntentId: newReg.stripe_payment_intent_id,
        amountDollars: topupTotalWithFee,
        sessionLabel: params.newSessionDetails,
      }).catch((err) => console.error("Failed to refund reschedule topup after settlement failure:", err));
    }
    await sendAdminSMS(
      `RESCHEDULE TOPUP UNWOUND: ${params.email}\nOld booking was already gone by payment time — new booking cancelled and $${fmtMoney(topupTotalWithFee)} refunded instead of confirming a session for less than its price. Please verify manually.`
    ).catch(() => {});
    return;
  }

  // Now — and only now — is there a real account-credit deduction to record
  // against the new row. settleOldBookingForReschedule just granted the
  // late-fee carry-forward and deducted the part that covers this session, so
  // this is the first moment applied_account_credit can be set truthfully.
  // It matters beyond bookkeeping: if this session is later cancelled, this
  // is the amount given back to the family, and revenue/payroll reporting
  // reads it to separate credit from cash.
  // Same idea for credit the OLD session was paid with: the settlement above
  // returned it to the family's balance (as it does for any cancellation), so
  // take it straight back out and record it against the session they're
  // actually keeping. Without this a credit-paid booking that moves to a
  // pricier session pays the difference AND gets its old credit back free.
  let carriedCreditApplied = 0;
  if ((params.creditCarriedForward || 0) > 0) {
    const took = await deductAccountCredit(params.email, params.creditCarriedForward!).catch(() => false);
    if (took) carriedCreditApplied = params.creditCarriedForward!;
    else {
      console.error(`finalizeRescheduleTopup: could not carry $${params.creditCarriedForward} of account credit onto ${params.email}'s new booking`);
      await sendAdminSMS(
        `⚠️ Reschedule for ${params.email} is paid, but $${fmtMoney(params.creditCarriedForward!)} of their old session's account credit could NOT be moved onto the new booking — they may be holding credit they already spent. Check their balance.`
      ).catch(() => {});
    }
  }

  const appliedTotal = Math.round((lateFeeCreditApplied + carriedCreditApplied) * 100) / 100;
  if (appliedTotal > 0) {
    await setAppliedAccountCredit(params.manageToken, appliedTotal).catch(async (err) => {
      console.error("Failed to record applied late-fee credit on rescheduled booking:", err);
      await sendAdminSMS(
        `⚠️ Reschedule for ${params.email} is confirmed and paid, but $${fmtMoney(appliedTotal)} of account credit could NOT be recorded on the new booking. If that session is ever cancelled they'd be short that amount — set applied_account_credit manually.`
      ).catch(() => {});
    });
  }

  if (params.discountBatchId) {
    await relinkBookingBatch(params.manageToken, params.discountBatchId).catch((err) =>
      console.error("Failed to re-link rescheduled session to its bulk-discount batch after topup payment:", err)
    );
  }

  try {
    await sendRescheduleNotification({
      parentName: params.parentName,
      email: params.email,
      oldSessionDetails: params.oldSessionDetails,
      newSessionDetails: params.newSessionDetails,
      manageToken: params.manageToken,
      isLateReschedule: params.isLateReschedule,
      newTrainer: params.bookedTrainer,
      priceAdjustment: { kind: "charge", amount: params.amountCharged },
      lateFeeCredited: lateFeeCredited || undefined,
      lateFeeCreditApplied: lateFeeCreditApplied || undefined,
      packageSessionForfeited,
      newSessionPackageCovered: false,
      fullForfeitNoRefund,
    });
  } catch (err) {
    console.error("Reschedule email failed (topup booking was paid):", err);
  }

  const topupTotalWithFee = Math.round((params.amountCharged + calcServiceFee(params.amountCharged)) * 100) / 100;
  const creditAppliedNote = lateFeeCreditApplied
    ? ` ($${fmtMoney(lateFeeCreditApplied)} late-fee credit applied, remainder charged)`
    : "";
  const forfeitSmsNote = packageSessionForfeited
    ? " (your original package session was forfeited — this is your new session, paid separately)"
    : fullForfeitNoRefund
      ? " (your original session was fully forfeited, non-refundable — this is your new session at full price)"
      : "";
  if (params.smsConsent && params.phone) {
    const trainerLine = params.bookedTrainer ? `\nTrainer: ${params.bookedTrainer}` : "";
    await sendSMS(params.phone, `Mesa Basketball: Reschedule confirmed — $${fmtMoney(topupTotalWithFee)} charged${creditAppliedNote}${forfeitSmsNote}!\n${formatDateWithDay(params.bookedDate)} | ${params.bookedStartTime}-${params.bookedEndTime}\nLocation: ${resolveLocationName(params.bookedLocation)}${(await newGymNotes(params.email, [{ location: params.bookedLocation, trainer: params.bookedTrainer }])).sms}${trainerLine}\nAthlete: ${params.kids}\nManage: mesabasketballtraining.com/booking/${params.manageToken}\nReply STOP to opt out.`);
  }

  await sendAdminSMS(`RESCHEDULED (paid $${fmtMoney(topupTotalWithFee)}${creditAppliedNote}${packageSessionForfeited ? " — package session forfeited" : fullForfeitNoRefund ? " — weekly full forfeiture" : ""}): ${params.parentName}\nFrom: ${params.oldSessionDetails}\nTo: ${params.newSessionDetails}\nPlayers: ${params.kids}`).catch(() => {});

  // The OLD trainer (if this swapped trainers) was already notified their
  // slot was gone by settleOldBookingForReschedule above, just now (payment
  // only just confirmed — nothing about the old booking happens before
  // this). This just tells the trainer on the NEW booking that it's real
  // now that payment succeeded; no structured old date/time survives to
  // this point to distinguish "rescheduled" vs. "new booking" wording, so
  // this always reads as a fresh booking, which is accurate either way from
  // the perspective of whoever's now on the hook for it.
  if (params.bookedTrainer) {
    await notifyTrainerOfNewBooking({
      trainer: params.bookedTrainer,
      parentName: params.parentName,
      kids: params.kids,
      sessionLabel: isPrivateType ? (params.type === "group-private" ? "Group Private Session" : "Private Session") : (params.bookedGroup || "Group Session"),
      date: params.bookedDate,
      startTime: params.bookedStartTime,
      endTime: params.bookedEndTime,
      location: params.bookedLocation,
    }).catch((err) => console.error("Trainer reschedule-topup notify failed:", err));
  }

  try {
    if (isPrivateType) {
      await addPrivateSessionToCalendar({
        parentName: params.parentName,
        email: params.email,
        phone: params.phone,
        kids: params.kids,
        bookedDate: params.bookedDate,
        bookedStartTime: params.bookedStartTime,
        bookedEndTime: params.bookedEndTime,
        bookedLocation: params.bookedLocation,
        trainer: params.bookedTrainer,
      });
    } else {
      await upsertGroupSessionCalendarEvent({
        sessionType: "weekly",
        sessionLabel: params.bookedGroup || "Group Session",
        bookedDate: params.bookedDate,
        bookedStartTime: params.bookedStartTime,
        bookedEndTime: params.bookedEndTime,
        bookedLocation: params.bookedLocation,
        kidsJustRegistered: params.kids,
        participantsJustRegistered: params.totalParticipants,
      });
    }
  } catch (err) {
    console.error("Calendar sync error (reschedule topup):", err);
    await sendAdminSMS(`⚠️ Calendar sync FAILED for ${params.parentName}'s paid reschedule (${formatDateWithDay(params.bookedDate)} ${params.bookedStartTime}). Booking is confirmed — update the calendar manually.`).catch(() => {});
  }
  } finally {
    if (params.claimBatchId && params.claimToken) {
      await releaseBulkBatch(params.claimBatchId, params.claimToken).catch((err) =>
        console.error("Failed to release bulk-batch claim after reschedule topup:", err)
      );
    }
  }
}

/**
 * A monthly package's Stripe Checkout completed — flips it from
 * pending_payment to active, awards the referrer's credit (only now that
 * payment is actually confirmed, not at the enrollment request), and
 * announces it. Starts at 0 sessions used — a session only ever counts
 * against this package once a future booking is explicitly tagged with its
 * package_id (see allocatePackageCoverage in /api/register), never by
 * guessing from whatever else this email happened to book that month.
 */
export async function finalizePaidPackageEnrollment(
  packageId: string,
  paymentIntentId: string,
  customerId: string | null,
  metadata: Record<string, string>
): Promise<void> {
  const smsConsent = metadata.sms_consent === "true";
  const pkg = await finalizePaidPackage(packageId, paymentIntentId, customerId, smsConsent);
  if (!pkg) return; // already handled (duplicate webhook delivery) or not found

  const referrerEmail = metadata.referrer_email || undefined;
  const referrerName = metadata.referrer_name || undefined;
  if (referrerEmail) {
    try {
      await awardReferralCreditOnce(referrerEmail, pkg.email);
      await sendReferralCreditNotification({ referrerName: referrerName || "", referrerEmail, newClientName: pkg.parent_name });
    } catch (creditErr) {
      console.error("Failed to award referral credit (package, booking was paid):", creditErr);
    }
  }

  const kids = metadata.kids || "";
  const submittedReferralCode = metadata.submitted_referral_code || undefined;
  // Prefer the price actually stamped at enrollment (see enrollInPackage) —
  // recomputing live here would show the wrong amount in this confirmation
  // if the rate changed between purchase and this webhook firing. The
  // packagePrice() fallback only covers packages enrolled before total_price
  // existed.
  const totalPrice = pkg.total_price ?? packagePrice(pkg.package_type, normalizeTrainerTier(pkg.trainer_tier));
  // The fee was computed on whatever was left AFTER account credit at
  // enrollment (see /api/packages), not the full package price — using
  // totalPrice here would overstate it for any credit-covered enrollment,
  // and claim a card was charged for a package credit covered in full.
  const appliedCredit = pkg.applied_account_credit || 0;
  const amountCharged = Math.max(0, totalPrice - appliedCredit);
  const fee = amountCharged > 0 ? calcServiceFee(amountCharged) : 0;
  const totalWithFee = Math.round((totalPrice + fee) * 100) / 100;
  const chargedToCard = Math.round((amountCharged + fee) * 100) / 100;
  const monthLabel = packagePeriodLabel(pkg);
  const rolling = isRollingPackage(pkg);
  const lastDay = formatYmdLong(packageLastDay(pkg));

  try {
    await sendPackageConfirmation({
      parentName: pkg.parent_name,
      email: pkg.email,
      phone: pkg.phone,
      packageType: pkg.package_type,
      period: pkg,
      totalPrice,
      appliedAccountCredit: appliedCredit,
      kids: kids || undefined,
      referralCode: submittedReferralCode,
    });
  } catch (notifyErr) {
    console.error("Package confirmation email failed (booking was paid):", notifyErr);
  }

  if (smsConsent && pkg.phone) {
    const creditLine = appliedCredit > 0 ? `\n$${fmtMoney(appliedCredit)} account credit applied.` : "";
    const chargeLine = chargedToCard > 0 ? `\nCharged: $${fmtMoney(chargedToCard)}.` : "\nFully covered by account credit — no card was charged.";
    await sendSMS(pkg.phone, `Mesa Basketball: Your ${pkg.package_type}-session package is confirmed${rolling ? `! It's good for ${PACKAGE_DAYS} days, through ${lastDay}.` : ` for ${monthLabel}!`} Total: $${fmtMoney(totalWithFee)}.${creditLine}${chargeLine}\nBook your private sessions at mesabasketballtraining.com/schedule and we'll track them automatically. See sessions and days left anytime: mesabasketballtraining.com/my-bookings\nReply STOP to opt out.`);
  }
  const adminMoney = appliedCredit > 0
    ? `total $${fmtMoney(totalWithFee)} — $${fmtMoney(appliedCredit)} credit applied, $${fmtMoney(chargedToCard)} charged`
    : `paid $${fmtMoney(totalWithFee)}`;
  await sendAdminSMS(`NEW PACKAGE (${adminMoney}): ${pkg.parent_name}\n${pkg.package_type}-session package — ${monthLabel}\nPhone: ${pkg.phone}${kids ? `\nPlayers: ${kids}` : ""}${submittedReferralCode ? `\nRef code: ${submittedReferralCode} ${referrerEmail ? "✓ applied" : "✗ NOT applied"}` : ""}`).catch(() => {});
}

/**
 * A client's own player-roster edit (add/remove players) that increased the
 * price, or a late removal that owes its own separate fee — the roster and
 * price change is applied HERE, once Stripe confirms the topup actually got
 * paid, never at the moment the checkout was created. There's no new
 * registration row for this (it modifies an existing confirmed one), so
 * everything needed is carried in the Checkout Session's own metadata rather
 * than a booking_batch_id.
 */
async function finalizePlayerEditTopup(session: Stripe.Checkout.Session): Promise<void> {
  const metadata = session.metadata || {};
  const token = metadata.manage_token;
  if (!token) return;
  const reg = await getRegistrationByToken(token);
  if (!reg) {
    console.error(`Player-edit topup paid but booking for token ${token} no longer exists — manual follow-up needed.`);
    return;
  }

  const newKids = metadata.new_kids || reg.kids;
  const newCount = metadata.new_count ? parseInt(metadata.new_count, 10) : reg.total_participants;
  const newPrice = metadata.new_price ? Math.round(parseFloat(metadata.new_price) * 100) / 100 : reg.session_price;

  // Nothing here ever changes reg.status, so updateRegistrationPlayers'
  // .eq("status","confirmed") guard can't detect "already processed" the way
  // the main registration flow does — a duplicate webhook delivery (Stripe
  // guarantees at-least-once, not exactly-once) would otherwise re-apply a
  // harmless no-op update but ALSO re-sync the calendar and re-send the
  // client/admin notifications every single redelivery. Checking whether the
  // row already reflects the intended end state catches that without needing
  // a new column.
  if (reg.kids === newKids && reg.total_participants === newCount && (newPrice == null || reg.session_price === newPrice)) {
    return;
  }

  let removedPlayers: string[] = [];
  let addedPlayers: string[] = [];
  try {
    removedPlayers = metadata.removed_players ? JSON.parse(metadata.removed_players) : [];
    addedPlayers = metadata.added_players ? JSON.parse(metadata.added_players) : [];
  } catch (err) {
    // Malformed/truncated metadata (Stripe caps each value at 500 chars) —
    // don't let a JSON.parse throw fail the whole webhook handler, which
    // Stripe would then retry uselessly for up to 3 days. The roster/price
    // change itself doesn't depend on these lists; they're only used for
    // the notification copy.
    console.error(`Player-edit topup: couldn't parse removed/added players metadata for token ${token} — notification will show an incomplete list.`, err);
  }
  const isLate = metadata.is_late === "true";
  const lateFeeDue = metadata.late_fee_due ? parseFloat(metadata.late_fee_due) : undefined;
  const oldPrice = metadata.old_price ? parseFloat(metadata.old_price) : reg.session_price;

  const ok = await updateRegistrationPlayers(token, newKids, newCount, newPrice);
  if (!ok) {
    // The booking stopped being confirmed between checkout creation and
    // payment completing (e.g. the client cancelled in the meantime,
    // extremely rare) — the charge already went through, so it needs to
    // come straight back rather than leaving them charged for a roster
    // change that never actually applied.
    const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
    const amountTotal = session.amount_total != null ? session.amount_total / 100 : 0;
    if (paymentIntentId && amountTotal > 0) {
      await issueStripeRefund({
        email: reg.email,
        paymentIntentId,
        amountDollars: amountTotal,
        sessionLabel: reg.session_details || "",
      }).catch((err) => console.error("Failed to refund player-edit topup after failed update:", err));
    }
    console.error(`Player-edit topup paid but booking ${token} was no longer confirmed when finalizing — refunded and left unchanged.`);
    return;
  }

  // Same record as the no-payment path in api/booking/[token] PATCH: a late
  // removal's fee, kept while the rest of the booking stays live.
  if (isLate && removedPlayers.length > 0) {
    await logLateFeeEvent({
      registrationId: reg.id,
      parentName: reg.parent_name,
      email: reg.email,
      kids: removedPlayers.join(", "),
      sessionType: reg.type,
      sessionDetails: reg.session_details,
      bookedDate: reg.booked_date,
      bookedStartTime: reg.booked_start_time,
      action: "player_removed",
      initiatedBy: "client",
      amountKept: lateFeeDue && lateFeeDue > 0 ? lateFeeDue : 0,
    });
  }

  try {
    if (reg.type === "private" || reg.type === "group-private") {
      if (reg.booked_date && reg.booked_start_time) {
        await deletePrivateSessionFromCalendar({ email: reg.email, bookedDate: reg.booked_date, bookedStartTime: reg.booked_start_time });
      }
      if (reg.booked_date && reg.booked_start_time && reg.booked_end_time && reg.booked_location) {
        await addPrivateSessionToCalendar({
          parentName: reg.parent_name,
          email: reg.email,
          phone: reg.phone,
          kids: newKids,
          bookedDate: reg.booked_date,
          bookedStartTime: reg.booked_start_time,
          bookedEndTime: reg.booked_end_time,
          bookedLocation: reg.booked_location,
          trainer: reg.booked_trainer || undefined,
        });
      }
    } else if (reg.booked_date && reg.booked_start_time) {
      await upsertGroupSessionCalendarEvent({
        sessionType: reg.type as "weekly" | "camp",
        sessionLabel: reg.booked_group || reg.session_details.split(" — ")[0] || "Group Session",
        bookedDate: reg.booked_date,
        bookedStartTime: reg.booked_start_time,
        bookedEndTime: reg.booked_end_time || reg.booked_start_time,
        bookedLocation: reg.booked_location || "",
        kidsJustRegistered: newKids,
        participantsJustRegistered: newCount,
      });
    }
  } catch (err) {
    console.error("Calendar sync error (player-edit topup):", err);
    await sendAdminSMS(`⚠️ Calendar sync FAILED for ${reg.parent_name}'s paid player-edit update (${reg.booked_date ? formatDateWithDay(reg.booked_date) : "?"} ${reg.booked_start_time || "?"}). Booking is confirmed — update the calendar manually.`).catch(() => {});
  }

  try {
    await sendPlayerUpdateNotification({
      parentName: reg.parent_name,
      email: reg.email,
      sessionDetails: reg.session_details,
      removedPlayers,
      addedPlayers,
      newKids,
      sessionType: reg.type,
      isLate,
      lateFeeDue,
      lateFeeCovered: true, // paid through this checkout (net of the price change)
      oldPrice,
      newPrice,
      priceChanged: newPrice !== oldPrice,
    });
    const changeNote = [
      addedPlayers.length > 0 ? `Added: ${addedPlayers.join(", ")}` : "",
      removedPlayers.length > 0 ? `Removed: ${removedPlayers.join(", ")}` : "",
    ].filter(Boolean).join(" | ");
    const sessionLabel = reg.session_details.split(" — ")[0] || reg.session_details;
    const totalOwed = metadata.total_owed ? parseFloat(metadata.total_owed) : 0;
    await sendAdminSMS(`PLAYERS UPDATED & PAID (${sessionLabel}): ${reg.parent_name}\n${changeNote || "Roster order/details changed"}\nNow: ${newKids}\n$${fmtMoney(totalOwed + calcServiceFee(totalOwed))} charged (incl. service fee).`).catch(() => {});
  } catch (err) {
    console.error("Player update notification error (paid topup):", err);
  }
}

/**
 * Finalizes a Stripe Checkout Session that actually completed payment,
 * routing to the right per-type finalize function. Called from two places:
 * the Stripe webhook (the normal path), and the abandonment-sweep cron as a
 * self-heal when a webhook was missed or delayed — the cron first confirms
 * with Stripe that the session really did complete before calling this, so
 * a genuinely paid booking never gets marked payment_abandoned just because
 * its webhook never arrived.
 */
export async function finalizePaidCheckoutSession(session: Stripe.Checkout.Session): Promise<void> {
  const metadata = session.metadata || {};

  // A client editing their own player roster on an already-confirmed
  // booking, where the change increases the price (or a late removal owes a
  // separate fee) — same "no client_reference_id" shape as the package fee
  // above, since this modifies an EXISTING registration row rather than
  // creating a new batch. The roster/price change itself only actually
  // applies here, after payment confirms, not when the checkout was created.
  if (metadata.purpose === "player_edit_topup") {
    await finalizePlayerEditTopup(session);
    return;
  }

  const bookingBatchId = session.client_reference_id;
  if (!bookingBatchId) {
    console.error("checkout.session.completed with no client_reference_id", session.id);
    return;
  }

  const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
  const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id || null;
  if (!paymentIntentId) {
    console.error("checkout.session.completed with no payment_intent", session.id);
    return;
  }

  // A monthly package purchase — client_reference_id here is the
  // monthly_packages row's own id, not a registrations booking_batch_id, so
  // this has to branch before ever touching finalizePaidBookingBatch below.
  if (metadata.purpose === "package_enrollment") {
    await finalizePaidPackageEnrollment(bookingBatchId, paymentIntentId, customerId, metadata);
    return;
  }

  // Only rows still pending_payment get flipped here — a duplicate delivery
  // (or the cron catching one the webhook already handled) finds nothing
  // left to update and this returns an empty array, so the notification/
  // calendar side effects below never run twice.
  const confirmedRows = await finalizePaidBookingBatch(bookingBatchId, paymentIntentId, customerId);
  if (confirmedRows.length === 0) {
    // Normally a repeat delivery of this event (already confirmed). But money
    // received for a batch that was ended as abandoned should be impossible
    // (a checkout is only ended once Stripe confirms it expired); if it ever
    // happens, the owner must know: the client paid and has no booking.
    const rows = await getRegistrationsByBatchId(bookingBatchId).catch(() => []);
    if (rows.some((r) => r.status === "payment_abandoned") && !rows.some((r) => r.stripe_payment_intent_id === paymentIntentId)) {
      await sendAdminSMS(`⚠️ PAID BUT NOT BOOKED: a Stripe payment (${paymentIntentId}) arrived for a checkout that had already ended (${rows[0].parent_name}, ${rows[0].session_details}). The client was charged; refund in Stripe or re-book them in the admin.`).catch(() => {});
    }
    return;
  }

  // A reschedule that needed a Stripe topup (or, after a late reschedule's
  // 50% fee, a fresh full charge) — the OLD booking is still fully
  // untouched at this point (see settleOldBookingForReschedule's doc
  // comment) and only gets cancelled/settled now, inside
  // finalizeRescheduleTopup, now that payment has actually gone through.
  if (metadata.purpose === "reschedule_topup") {
    const reg = confirmedRows[0];
    // Both guards below bail out BEFORE finalizeRescheduleTopup ever runs —
    // its own claim release (in a finally) never fires for these, so a bulk-
    // batch claim held from before this checkout was created has to be
    // released right here, or it would stay locked forever on this
    // should-never-happen data-integrity snag.
    const releaseOrphanedClaim = async () => {
      if (metadata.claim_batch_id && metadata.claim_token) {
        await releaseBulkBatch(metadata.claim_batch_id, metadata.claim_token).catch((err) =>
          console.error("Failed to release bulk-batch claim after reschedule_topup finalize was skipped:", err)
        );
      }
    };
    if (!reg.booked_date || !reg.booked_start_time) {
      await releaseOrphanedClaim();
      return;
    }
    if (!metadata.original_manage_token) {
      await releaseOrphanedClaim();
      console.error(`reschedule_topup checkout ${session.id} completed with no original_manage_token in metadata — cannot settle the old booking.`);
      return;
    }
    await finalizeRescheduleTopup({
      parentName: reg.parent_name,
      email: reg.email,
      phone: reg.phone,
      kids: reg.kids,
      type: reg.type,
      oldSessionDetails: metadata.old_session_details || "your previous session",
      newSessionDetails: reg.session_details,
      manageToken: reg.manage_token,
      originalManageToken: metadata.original_manage_token,
      bookedDate: reg.booked_date,
      bookedStartTime: reg.booked_start_time,
      bookedEndTime: reg.booked_end_time || reg.booked_start_time,
      bookedLocation: reg.booked_location || "",
      bookedGroup: reg.booked_group || undefined,
      bookedTrainer: reg.booked_trainer || undefined,
      totalParticipants: reg.total_participants,
      smsConsent: !!reg.sms_consent,
      isLateReschedule: metadata.is_late_reschedule === "true",
      fullPrice: metadata.old_session_full_price ? Number(metadata.old_session_full_price) : resolvedSessionPrice(reg),
      leavesBulkBatch: metadata.leaves_bulk_batch === "true",
      amountCharged: metadata.topup_amount ? Number(metadata.topup_amount) : 0,
      creditCarriedForward: metadata.credit_carried_forward ? Number(metadata.credit_carried_forward) : 0,
      newEffectivePrice: resolvedSessionPrice(reg),
      discountBatchId: metadata.discount_batch_id || undefined,
      claimBatchId: metadata.claim_batch_id || undefined,
      claimToken: metadata.claim_token || undefined,
    });
    return;
  }

  const isFirstTime = metadata.is_first_time === "true";
  const referrer = metadata.referrer_email
    ? { email: metadata.referrer_email, name: metadata.referrer_name || "" }
    : null;
  const submittedReferralCode = metadata.submitted_referral_code || undefined;

  // Every row in a batch was created together by the same /api/register
  // branch, so they all share a type — safe to key off the first row.
  const batchType = confirmedRows[0]?.type;

  if (batchType === "private" || batchType === "group-private") {
    // A recurring series stamps the same booking_batch_id across every date's
    // row — one consolidated finalize for those, same as weekly/camp. A
    // single-date booking (the common case) keeps its own per-row finalize,
    // which sends its own manage-this-booking link.
    if (confirmedRows.length > 1) {
      const first = confirmedRows[0];
      const accountCreditApplied = confirmedRows.reduce((sum, r) => sum + (r.applied_account_credit || 0), 0);
      await finalizeConfirmedPrivateSeriesBooking({
        parentName: first.parent_name,
        email: first.email,
        phone: first.phone,
        kids: first.kids,
        type: first.type,
        privateSessions: confirmedRows.map((r) => ({
          date: r.booked_date || "",
          startTime: r.booked_start_time || "",
          endTime: r.booked_end_time || "",
          location: r.booked_location || "",
          trainer: r.booked_trainer || undefined,
          fullPrice: r.session_price ?? 0,
          isFree: r.is_free,
        })),
        totalParticipants: first.total_participants,
        referralCode: first.referral_code || "",
        privateReferrer: referrer,
        submittedReferralCode,
        smsConsent: !!first.sms_consent,
        isFirstTime,
        usedReferralCredit: !!first.used_referral_credit,
        accountCreditApplied,
      });
    } else {
      for (const reg of confirmedRows) {
        if (!reg.booked_date || !reg.booked_start_time) continue;
        await finalizeConfirmedPrivateBooking({
          parentName: reg.parent_name,
          email: reg.email,
          phone: reg.phone,
          kids: reg.kids,
          type: reg.type,
          sessionDetails: reg.session_details,
          totalParticipants: reg.total_participants,
          bookedDate: reg.booked_date,
          bookedStartTime: reg.booked_start_time,
          bookedEndTime: reg.booked_end_time || reg.booked_start_time,
          bookedLocation: reg.booked_location || "",
          bookedTrainer: reg.booked_trainer || undefined,
          manageToken: reg.manage_token,
          isFree: reg.is_free,
          isFirstTime,
          usedReferralCredit: !!reg.used_referral_credit,
          referralCode: reg.referral_code || "",
          privateReferrer: referrer,
          submittedReferralCode,
          smsConsent: !!reg.sms_consent,
          accountCreditApplied: reg.applied_account_credit || 0,
          fullPrice: reg.session_price ?? undefined,
        });
      }
    }
  } else if (batchType === "weekly") {
    const first = confirmedRows[0];
    const weeklyCreditApplied = confirmedRows.reduce((sum, r) => sum + (r.applied_account_credit || 0), 0);
    const weeklyTotalPrice = metadata.total_price ? Number(metadata.total_price) : undefined;
    await finalizeConfirmedWeeklyBooking({
      parentName: first.parent_name,
      email: first.email,
      phone: first.phone,
      kids: first.kids,
      weeklySessions: confirmedRows.map((r) => ({
        date: r.booked_date || "",
        startTime: r.booked_start_time || "",
        endTime: r.booked_end_time || "",
        location: r.booked_location || "",
        group: r.booked_group || "",
        trainer: r.booked_trainer || undefined,
      })),
      totalParticipants: first.total_participants,
      referralCode: first.referral_code || "",
      weeklyReferrer: referrer,
      submittedReferralCode,
      smsConsent: !!first.sms_consent,
      weeklyTotalPrice,
      weeklyCreditApplied,
    });
  } else if (batchType === "camp") {
    const first = confirmedRows[0];
    const campCreditApplied = confirmedRows.reduce((sum, r) => sum + (r.applied_account_credit || 0), 0);
    const campGradeGroup = metadata.camp_grade_group || undefined;
    await finalizeConfirmedCampBooking({
      parentName: first.parent_name,
      email: first.email,
      phone: first.phone,
      kids: first.kids,
      campSessions: confirmedRows.map((r) => ({
        date: r.booked_date || "",
        startTime: r.booked_start_time || "",
        endTime: r.booked_end_time || undefined,
        location: r.booked_location || "",
        campName: r.booked_group || "",
        gradeGroup: campGradeGroup,
      })),
      totalParticipants: first.total_participants,
      referralCode: first.referral_code || "",
      campReferrer: referrer,
      submittedReferralCode,
      smsConsent: !!first.sms_consent,
      campTotalPrice: metadata.total_price || undefined,
      // total_price is "$170.00" — keep the decimal point. Stripping every
      // non-digit read it as 17000 and the email/SMS showed "Charged: $17,000+".
      campTotalNum: metadata.total_price ? parseFloat(String(metadata.total_price).replace(/[^\d.]/g, "")) || 0 : 0,
      campCreditApplied,
      sessionPrice: first.session_price ?? undefined,
      campWholeOnly: !!first.is_full_camp && first.camp_drop_in_rate == null,
    });
  }
}

/**
 * Whether a booking actually has money (or a paid package slot) behind it,
 * and where that money came from.
 *
 * This exists because "was this paid?" was being asked in several places
 * with different, partly-wrong answers. A Stripe-paid booking never sets
 * `is_paid` — payment is recorded as `stripe_payment_intent_id` — so any
 * check that looked only at `is_paid` reported a genuinely paid session as
 * unpaid, and the admin cancel dialog then told Artemios there was nothing
 * to refund. A package-covered session is worse: the money sits on the
 * monthly_packages row, so NOTHING on the registration looks paid even
 * though the family very much paid for that slot.
 *
 * `source` is the single source of truth for both the dashboard wording and
 * what the cancel route is allowed to refund.
 */
export type PaidSource = "card" | "credit" | "package" | "manual" | "none";

export function registrationPaidSource(reg: {
  is_paid?: boolean | null;
  stripe_payment_intent_id?: string | null;
  applied_account_credit?: number | null;
  package_id?: string | null;
}): PaidSource {
  if (reg.stripe_payment_intent_id) return "card";
  if (reg.package_id) return "package";
  if ((reg.applied_account_credit || 0) > 0) return "credit";
  if (reg.is_paid) return "manual";
  return "none";
}

export function registrationWasPaid(reg: Parameters<typeof registrationPaidSource>[0]): boolean {
  return registrationPaidSource(reg) !== "none";
}

/**
 * Finds the original card charge for a booking whose own row has lost its
 * reference to it.
 *
 * A client-side reschedule does not move a booking — it cancels the row and
 * inserts a replacement (see the reschedule handler in
 * api/booking/[token]/route.ts), and the replacement only inherits
 * `stripe_payment_intent_id` when the new price was resolvable from the live
 * sheet AND the reschedule wasn't late. When either fails, the new row looks
 * completely unpaid even though the family paid in full — the charge is
 * sitting on the cancelled predecessor. Every later reschedule then rebuilds
 * a correctly-priced row that still looks unpaid, so the damage persists.
 *
 * The recovery is the booking batch: one Stripe Checkout pays for the whole
 * batch and `finalizePaidBookingBatch` stamps that single PaymentIntent onto
 * every row in it, so any surviving row of the batch — cancelled ones
 * included — still carries the charge this session was paid by.
 *
 * A reschedule top-up is inserted under its own batch id and then relinked
 * into the discount batch, so a batch CAN hold a second intent that only
 * covers a price delta. Rows from the original checkout are the ones that
 * also carry `stripe_checkout_session_id` (nothing ever clears it, and
 * reschedule-created rows never get one), so those win; `created_at` breaks
 * any remaining tie in favour of the earliest charge.
 */
export async function resolveBatchPaymentIntents(
  supabase: SupabaseClient,
  batchIds: (string | null | undefined)[]
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const ids = [...new Set(batchIds.filter((b): b is string => !!b))];
  if (ids.length === 0) return found;

  const { data } = await supabase
    .from("registrations")
    .select("booking_batch_id, stripe_payment_intent_id, stripe_checkout_session_id, created_at")
    .in("booking_batch_id", ids)
    .not("stripe_payment_intent_id", "is", null);

  type Candidate = { intent: string; fromCheckout: boolean; createdAt: string };
  const best = new Map<string, Candidate>();
  for (const row of (data || []) as {
    booking_batch_id: string | null;
    stripe_payment_intent_id: string | null;
    stripe_checkout_session_id: string | null;
    created_at: string | null;
  }[]) {
    if (!row.booking_batch_id || !row.stripe_payment_intent_id) continue;
    const next: Candidate = {
      intent: row.stripe_payment_intent_id,
      fromCheckout: !!row.stripe_checkout_session_id,
      createdAt: row.created_at || "",
    };
    const current = best.get(row.booking_batch_id);
    if (!current) {
      best.set(row.booking_batch_id, next);
      continue;
    }
    if (next.fromCheckout !== current.fromCheckout) {
      if (next.fromCheckout) best.set(row.booking_batch_id, next);
      continue;
    }
    if (next.createdAt && (!current.createdAt || next.createdAt < current.createdAt)) {
      best.set(row.booking_batch_id, next);
    }
  }
  for (const [batchId, candidate] of best) found.set(batchId, candidate.intent);
  return found;
}

export interface ResolvedPayment {
  source: PaidSource;
  /** The card charge to refund against, if there is one to find. */
  paymentIntentId: string | null;
  /**
   * True when the charge was recovered from the booking's batch rather than
   * from the row itself — i.e. this row is a reschedule replacement that
   * lost its own reference. Worth surfacing: it's the difference between
   * "this was never paid" and "this was paid, on the original booking".
   */
  viaBatch: boolean;
}

/** Single-row form of the above, for the cancel and preview routes. */
export async function resolveRegistrationPayment(
  supabase: SupabaseClient,
  reg: Parameters<typeof registrationPaidSource>[0] & { booking_batch_id?: string | null }
): Promise<ResolvedPayment> {
  if (reg.stripe_payment_intent_id) {
    return { source: "card", paymentIntentId: reg.stripe_payment_intent_id, viaBatch: false };
  }
  if (reg.package_id) {
    return { source: "package", paymentIntentId: null, viaBatch: false };
  }
  if (reg.booking_batch_id) {
    const intents = await resolveBatchPaymentIntents(supabase, [reg.booking_batch_id]);
    const intent = intents.get(reg.booking_batch_id);
    if (intent) return { source: "card", paymentIntentId: intent, viaBatch: true };
  }
  return { source: registrationPaidSource(reg), paymentIntentId: null, viaBatch: false };
}

/** Short human wording for the admin dashboard, e.g. "paid by card". */
export function describePaidSource(source: PaidSource): string {
  switch (source) {
    case "card": return "paid by card";
    case "package": return "covered by their package";
    case "credit": return "paid with account credit";
    case "manual": return "marked paid";
    default: return "nothing paid";
  }
}
