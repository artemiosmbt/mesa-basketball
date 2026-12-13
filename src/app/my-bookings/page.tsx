"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import { authClient } from "@/lib/auth";
import { fmtMoney, packagePrice, calcServiceFee, normalizeTrainerTier, REFERRAL_CREDIT_SESSION_PRICE } from "@/lib/pricing";
import { REFERRAL_PROGRAM_ENABLED, REFERRAL_CREDIT_REDEMPTION_ENABLED } from "@/lib/feature-flags";
import { etWallClockToMs, parseTimeOfDay } from "@/lib/et-time";
import { PACKAGE_DAYS, formatYmdLong, formatYmdShort, packageFirstDay, packageLastDay, packagePeriodLabel, packageCountdownText, packageDaysLeft, etTodayYmd } from "@/lib/package-window";

const LOCATION_NAMES: Record<string, string> = {
  "St. Pauls": "St. Paul's Cathedral",
  "St. Paul's": "St. Paul's Cathedral",
  "Cherry Valley": "Cherry Valley Sports",
  "Holy Resurrection": "Holy Resurrection Brookville",
  "Holy Resurrection Brookville": "Holy Resurrection Brookville",
  "Diamond Charter": "Diamond Charter School",
  "Diamond Charter School": "Diamond Charter School",
};

function formatSessionDetails(details: string, bookedDate?: string | null): string {
  let result = details;

  if (bookedDate) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(bookedDate)
      ? new Date(bookedDate + "T12:00:00")
      : new Date(bookedDate + " 12:00:00");
    const dayName = d.toLocaleDateString("en-US", { weekday: "long" });
    const dateStr = d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
    // Try ISO format (YYYY-MM-DD) in the details string first
    const isoMatch = result.match(/\d{4}-\d{2}-\d{2}/);
    if (isoMatch) {
      result = result.replace(isoMatch[0], `${dayName}, ${dateStr}`);
    } else if (result.includes(dateStr)) {
      result = result.replace(dateStr, `${dayName}, ${dateStr}`);
    }
  }

  for (const [key, name] of Object.entries(LOCATION_NAMES)) {
    if (result.includes(key)) {
      return result.replace(key, name);
    }
  }
  return result;
}

interface BookingRecord {
  id: string;
  createdAt: string;
  parentName: string;
  kids: string;
  type: string;
  sessionDetails: string;
  bookedDate: string | null;
  bookedStartTime: string | null;
  bookedEndTime: string | null;
  bookedLocation: string | null;
  bookedTrainer: string | null;
  status: string;
  manageToken: string | null;
  practicePending?: boolean; // St. Paul's practice request not confirmed yet
  cancellation?: {
    late: boolean;
    packageSession: boolean;
    campDayFee: number;
    events: { action: string; by: string; at: string; kept: number; refunded: number; credited: number; applied: number; chargedExtra: number; movedTo: string | null }[];
  } | null;
}

// What happened to the money on a cancelled, moved or missed session — kept
// in the history because money changed hands. Plain sentences, no jargon.
function CancellationLines({ b }: { b: BookingRecord }) {
  const c = b.cancellation;
  if (!c) return null;
  const $ = (n: number) => `$${n.toFixed(2)}`;
  const lines: string[] = [];
  for (const e of c.events) {
    const when = new Date(e.at).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
    lines.push(`${e.action === "reschedule" ? "Rescheduled" : "Cancelled"} on ${when}${e.by === "admin" ? " by Mesa" : ""}${c.late ? " (late)" : ""}`);
    if (e.kept > 0) lines.push(`${$(e.kept)} kept as the late fee`);
    if (e.refunded > 0) lines.push(`${$(e.refunded)} refunded to your card`);
    if (e.credited > 0) lines.push(`${$(e.credited)} returned to your account credit`);
    if (e.applied > 0) lines.push(`${$(e.applied)} of credit applied to the new session`);
    if (e.chargedExtra > 0) lines.push(`${$(e.chargedExtra)} charged for the new session`);
    if (e.action === "reschedule" && e.movedTo) lines.push(`Moved to: ${e.movedTo.replace(/<[^>]+>/g, " ").trim()}`);
  }
  if (c.packageSession) {
    if (b.status === "no_show") lines.push("No show — this package session counts as used");
    else if (c.late) lines.push("Package session forfeited — it counts as one of your package sessions");
    else if (b.status === "cancelled") lines.push("Your package session was returned to your package");
  } else if (b.status === "no_show") {
    lines.push("No show — the session was charged in full");
  }
  if (c.campDayFee > 0) lines.push(`Camp day late fee: ${$(c.campDayFee)} kept`);
  if (b.status === "cancelled" && c.events.length === 0 && !c.campDayFee) lines.push(c.late ? "Cancelled late — the late fee was kept" : "Cancelled on time — no fee");
  if (lines.length === 0) return null;
  return (
    <div className={`mt-2 rounded-lg border px-3 py-2 text-xs ${c.late || c.campDayFee > 0 || b.status === "no_show" ? "border-red-900/60 bg-red-950/30" : "border-brown-700 bg-brown-950/40"}`}>
      {lines.map((l, i) => <p key={i} className="text-brown-200 leading-relaxed">{l}</p>)}
    </div>
  );
}

export default function MyBookings() {
  const [bookings, setBookings] = useState<BookingRecord[] | null>(null);
  const [rewards, setRewards] = useState<{
    referralCredits: number;
    referralCode: string | null;
  } | null>(null);
  const [accountCredit, setAccountCredit] = useState(0);
  const [activePackage, setActivePackage] = useState<{ id: string; packageType: number; sessionsUsed: number; monthYear: string; firstDay?: string; lastDay?: string; rolling?: boolean; cancellable: boolean; totalPrice: number | null; trainerTier: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [activeTab, setActiveTab] = useState<"upcoming" | "past">("upcoming");
  const [showPackageCancelConfirm, setShowPackageCancelConfirm] = useState(false);
  const [cancellingPackage, setCancellingPackage] = useState(false);
  const [packageCancelResult, setPackageCancelResult] = useState<{ success: boolean; message: string } | null>(null);

  // Bookings/tokens/credit balance are sensitive — only ever looked up
  // using the caller's own authenticated session, never a typed-in email
  // (previously anyone could type any parent's email and get back every
  // one of their bookings' manage-cancel/reschedule tokens with zero proof
  // of ownership).
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [checkedSession, setCheckedSession] = useState(false);

  useEffect(() => {
    authClient.auth.getSession().then(({ data: { session } }) => {
      setCheckedSession(true);
      if (session?.access_token && session.user?.email) {
        setAccessToken(session.access_token);
        lookupBookings(session.access_token);
      }
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function lookupBookings(token: string) {
    setLoading(true);
    setError("");
    setBookings(null);
    try {
      const res = await fetch("/api/my-bookings", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (data.error) {
        setError(data.error);
      } else {
        // St. Paul's team practices ride along as their own booking type.
        setBookings([...(data.registrations || []), ...(data.practices || [])]);
        setRewards(data.rewards || null);
        setAccountCredit(data.accountCredit || 0);
        setActivePackage(data.activePackage || null);
      }
    } catch {
      setError("Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  async function handleCancelPackage() {
    if (!activePackage || !accessToken) return;
    setCancellingPackage(true);
    try {
      const res = await fetch("/api/packages/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ packageId: activePackage.id }),
      });
      const data = await res.json();
      if (data.success) {
        // serviceFee is 0 whenever nothing was ever actually charged to a
        // card (fully credit-covered enrollment) — don't cite a fee that
        // was never charged in that case.
        const feeClause = data.serviceFee > 0 ? ` (the $${fmtMoney(data.serviceFee)} service fee isn't refundable)` : "";
        setPackageCancelResult({
          success: true,
          message: data.refundFailed
            ? "Your package has been cancelled. Your refund is being processed — you'll get a separate confirmation once it's complete."
            : data.refundedAmount > 0 && data.creditedAmount > 0
              ? `Your package has been cancelled — $${fmtMoney(data.refundedAmount)} has been refunded to your original payment method and $${fmtMoney(data.creditedAmount)} credited to your account${feeClause}.`
              : data.creditedAmount > 0
                ? `Your package has been cancelled and $${fmtMoney(data.creditedAmount)} has been credited to your account${feeClause}.`
                : `Your package has been cancelled and $${fmtMoney(data.refundedAmount)} has been refunded to your original payment method${feeClause}.`,
        });
        setActivePackage(null);
      } else {
        setPackageCancelResult({ success: false, message: data.error || "Failed to cancel package." });
      }
    } catch {
      setPackageCancelResult({ success: false, message: "Something went wrong. Please try again." });
    } finally {
      setCancellingPackage(false);
      setShowPackageCancelConfirm(false);
    }
  }

  return (
    <div className="min-h-screen bg-mesa-dark text-white">
      <div className="mx-auto max-w-5xl px-6 py-16">
        <a href="/" className="text-sm text-mesa-accent hover:text-yellow-300">
          &larr; Back to Home
        </a>

        <h1 className="mt-6 text-3xl font-bold">My Bookings</h1>

        {error && (
          <p className="mt-4 text-sm text-red-400">{error}</p>
        )}

        {loading && (
          <p className="mt-8 text-brown-400 text-sm">Loading your bookings...</p>
        )}

        {!loading && checkedSession && bookings === null && !error && (
          <div className="mt-8 space-y-4 rounded-2xl bg-brown-900 p-6 text-center">
            <p className="text-sm text-brown-300">Log in to view and manage your bookings.</p>
            <a href="/login?next=/my-bookings" className="inline-block rounded-lg bg-mesa-accent px-6 py-3 text-sm font-semibold text-white hover:bg-yellow-600">
              Log In
            </a>
          </div>
        )}

        {/* Package at a glance, first thing on the page: sessions and days left. */}
        {bookings !== null && activePackage && (() => {
          const win = { month_year: activePackage.monthYear, starts_on: activePackage.rolling ? activePackage.firstDay : null, expires_on: activePackage.rolling ? activePackage.lastDay : null };
          const remaining = Math.max(0, activePackage.packageType - activePackage.sessionsUsed);
          const daysLeft = packageDaysLeft(win);
          const lastDay = formatYmdLong(packageLastDay(win));
          const notStarted = packageFirstDay(win) > etTodayYmd();
          return (
            <div className={`mt-6 rounded-2xl border px-5 py-4 ${!notStarted && remaining > 0 && daysLeft <= 3 ? "border-yellow-500/60 bg-yellow-500/10" : "border-mesa-accent/50 bg-mesa-accent/10"}`}>
              <p className="text-xs font-semibold uppercase tracking-widest text-mesa-accent">Your {activePackage.packageType}-session package</p>
              <p className="mt-1 text-lg font-bold">
                {remaining} session{remaining !== 1 ? "s" : ""} left
                {notStarted ? ` · starts ${formatYmdLong(packageFirstDay(win))}` : ` · ${daysLeft} day${daysLeft !== 1 ? "s" : ""} left`}
              </p>
              <p className="mt-0.5 text-sm text-brown-300">
                {remaining > 0 ? `Use them by ${lastDay} — unused sessions expire after that.` : "All sessions used — you can buy a new package on the schedule page whenever you're ready."}
                {remaining > 0 && <> <Link href="/schedule" className="font-semibold text-mesa-accent hover:text-yellow-300">Book a session &rarr;</Link></>}
              </p>
            </div>
          );
        })()}

        {bookings !== null && (
          <div className="mt-8 md:grid md:grid-cols-3 md:gap-8 md:items-start">

            {/* Sidebar — referrals + package + credit (credit card always shows, even at $0) */}
            <div className="md:col-span-1 space-y-5 mb-8 md:mb-0">
                {/* Referrals are paused — quietly hidden for anyone with nothing
                    left to spend, so it doesn't advertise a paused feature.
                    Still shown for someone who already has leftover credits,
                    so they know it's there (and know it's currently unusable —
                    the copy inside already explains that). */}
                {rewards && rewards.referralCredits > 0 && (
                  <div className="rounded-2xl bg-brown-900 p-5 space-y-4">
                    <div>
                      <h2 className="text-sm font-bold uppercase tracking-widest text-mesa-accent mb-3">Referrals</h2>
                      <p className="text-xs text-brown-500 mb-1">Your Referral Code</p>
                      <p className="text-2xl font-bold text-mesa-accent">{rewards.referralCode || "—"}</p>
                      <p className="mt-2 text-xs text-brown-500 leading-relaxed">
                        {REFERRAL_PROGRAM_ENABLED
                          ? "Share your code — when a new client books with it, you earn 50% off your next private session."
                          : "Referrals are paused for now, so sharing your code won't earn new credits at the moment."}
                      </p>
                    </div>

                    <div className={`rounded-xl border px-4 py-3 ${rewards.referralCredits > 0 ? "border-mesa-accent/50 bg-mesa-accent/10" : "border-brown-700 bg-brown-800/40"}`}>
                      <div className="flex items-center justify-between">
                        <p className="text-xs font-semibold uppercase tracking-widest text-brown-400">Credits Earned</p>
                        <span className={`text-2xl font-bold ${rewards.referralCredits > 0 ? "text-mesa-accent" : "text-brown-600"}`}>
                          {rewards.referralCredits}
                        </span>
                      </div>
                      <p className={`mt-1 text-xs leading-relaxed ${rewards.referralCredits > 0 ? "text-mesa-accent/80" : "text-brown-600"}`}>
                        {rewards.referralCredits > 0
                          ? REFERRAL_CREDIT_REDEMPTION_ENABLED
                            ? `${rewards.referralCredits} $${REFERRAL_CREDIT_SESSION_PRICE} session${rewards.referralCredits !== 1 ? "s" : ""} ready to use — select it at checkout on a private session.`
                            : `${rewards.referralCredits} half-off session${rewards.referralCredits !== 1 ? "s" : ""} saved, but redemption is paused for now — they'll be available again once referrals are back on.`
                          : "No credits yet. Start sharing your code!"}
                      </p>
                    </div>
                  </div>
                )}

                <div className="rounded-2xl bg-brown-900 p-5">
                  <h2 className="text-sm font-bold uppercase tracking-widest text-mesa-accent mb-3">Account Credit</h2>
                  <div className={`rounded-xl border px-4 py-3 ${accountCredit > 0 ? "border-mesa-accent/50 bg-mesa-accent/10" : "border-brown-700 bg-brown-800/40"}`}>
                    <div className="flex items-center justify-between">
                      <p className="text-xs font-semibold uppercase tracking-widest text-brown-400">Available</p>
                      <span className={`text-2xl font-bold ${accountCredit > 0 ? "text-mesa-accent" : "text-brown-600"}`}>${accountCredit}</span>
                    </div>
                    <p className={`mt-1 text-xs leading-relaxed ${accountCredit > 0 ? "text-mesa-accent/80" : "text-brown-600"}`}>
                      {accountCredit > 0
                        ? "Applied automatically toward your next booking's total."
                        : "No credit on your account right now."}
                    </p>
                  </div>
                </div>

                {activePackage && (() => {
                  const remaining = activePackage.packageType - activePackage.sessionsUsed;
                  // The server sends the package's own window (calendar month
                  // or 30 days from purchase); fall back to its month for a
                  // response from before that field existed.
                  const win = { month_year: activePackage.monthYear, starts_on: activePackage.rolling ? activePackage.firstDay : null, expires_on: activePackage.rolling ? activePackage.lastDay : null };
                  const monthLabel = activePackage.rolling ? `${PACKAGE_DAYS}-day package` : packagePeriodLabel(win);
                  const countdown = packageCountdownText(win);
                  const daysLeft = packageDaysLeft(win);
                  const notStarted = packageFirstDay(win) > etTodayYmd();
                  return (
                    <div className="rounded-2xl bg-brown-900 p-5">
                      <h2 className="text-sm font-bold uppercase tracking-widest text-mesa-accent mb-3">Package</h2>
                      <p className="text-xs text-brown-400 mb-3">{monthLabel} &middot; {activePackage.packageType} sessions</p>
                      <div className="flex items-end justify-between mb-3">
                        <div>
                          <p className="text-3xl font-bold text-mesa-accent">{remaining}</p>
                          <p className="text-xs text-brown-400">session{remaining !== 1 ? "s" : ""} remaining</p>
                        </div>
                        <div className="text-right">
                          {notStarted ? (
                            <>
                              <p className="text-sm font-bold text-brown-200">Starts {formatYmdShort(packageFirstDay(win))}</p>
                              <p className="text-xs text-brown-400">{activePackage.sessionsUsed} used</p>
                            </>
                          ) : (
                            <>
                              <p className={`text-3xl font-bold ${daysLeft <= 3 ? "text-yellow-400" : "text-mesa-accent"}`}>{daysLeft}</p>
                              <p className="text-xs text-brown-400">day{daysLeft !== 1 ? "s" : ""} left</p>
                            </>
                          )}
                        </div>
                      </div>
                      <div className="h-2 rounded-full bg-brown-700">
                        <div
                          className="h-2 rounded-full bg-mesa-accent transition-all"
                          style={{ width: `${Math.min(100, (activePackage.sessionsUsed / activePackage.packageType) * 100)}%` }}
                        />
                      </div>
                      {remaining === 0 ? (
                        <p className="mt-3 text-xs text-yellow-400/80">All sessions used — you can buy a new package on the schedule page whenever you&apos;re ready.</p>
                      ) : (
                        <p className={`mt-3 text-xs ${daysLeft <= 3 ? "text-yellow-400/80" : "text-brown-500"}`}>{countdown} · {activePackage.sessionsUsed} used.</p>
                      )}

                      {showPackageCancelConfirm ? (
                        <div className="mt-4 rounded-lg border border-red-800/50 bg-red-900/10 p-3">
                          <p className="text-xs text-brown-300 mb-3">Cancel this package and refund the package price to your card? (The {`$${fmtMoney(calcServiceFee(activePackage.totalPrice ?? packagePrice(activePackage.packageType, normalizeTrainerTier(activePackage.trainerTier))))}`} service fee isn&apos;t refundable.)</p>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={handleCancelPackage}
                              disabled={cancellingPackage}
                              className="flex-1 rounded-lg bg-red-800 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                            >
                              {cancellingPackage ? "Cancelling..." : "Yes, cancel & refund"}
                            </button>
                            <button
                              type="button"
                              onClick={() => setShowPackageCancelConfirm(false)}
                              disabled={cancellingPackage}
                              className="flex-1 rounded-lg bg-brown-700 py-2 text-xs font-semibold text-white hover:bg-brown-600 disabled:opacity-50"
                            >
                              Never mind
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => activePackage.cancellable && setShowPackageCancelConfirm(true)}
                          disabled={!activePackage.cancellable}
                          title={activePackage.cancellable ? "" : "A session has already been booked against this package — it can no longer be cancelled."}
                          className={`mt-4 w-full rounded-lg py-2 text-xs font-semibold transition ${
                            activePackage.cancellable
                              ? "bg-brown-800 text-red-400 hover:bg-brown-700 border border-red-900/50"
                              : "bg-brown-800/50 text-brown-600 cursor-not-allowed"
                          }`}
                        >
                          Cancel Package
                        </button>
                      )}
                    </div>
                  );
                })()}

                {packageCancelResult && (
                  <div className={`rounded-2xl p-4 text-sm ${packageCancelResult.success ? "bg-green-900/20 border border-green-800/50 text-green-300" : "bg-red-900/20 border border-red-800/50 text-red-300"}`}>
                    {packageCancelResult.message}
                  </div>
                )}
            </div>

            {/* Main — bookings */}
            <div className="md:col-span-2">

        {bookings.length === 0 && (
          <div className="rounded-2xl bg-brown-900 p-6 text-center">
            <p className="text-brown-400">No bookings found for this account.</p>
          </div>
        )}

        {bookings.length > 0 && (() => {
          const now = new Date();
          const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

          // Parse a booking's session datetime (date + start time if
          // available). Session times are always America/New_York
          // wall-clock — resolved via etWallClockToMs so "upcoming" vs
          // "past" is correct no matter what timezone the viewer's own
          // browser is in. Same bug class confirmed live elsewhere in this
          // sweep (admin dashboard, public schedule page): this previously
          // used new Date(bookedDate) + d.setHours(...), which sets the
          // hour in the BROWSER's timezone rather than Eastern, silently
          // mis-sorting bookings for anyone outside US time zones.
          function sessionDateTime(b: BookingRecord): Date | null {
            if (!b.bookedDate) return null;
            const d = /^\d{4}-\d{2}-\d{2}$/.test(b.bookedDate)
              ? new Date(b.bookedDate + "T12:00:00")
              : new Date(b.bookedDate + " 12:00:00");
            if (isNaN(d.getTime())) return null;
            if (b.bookedStartTime) {
              const t = parseTimeOfDay(b.bookedStartTime);
              if (t) {
                return new Date(etWallClockToMs(d.getFullYear(), d.getMonth() + 1, d.getDate(), t.hours, t.mins));
              }
            }
            return d;
          }

          // Upcoming: confirmed only, future date (or no date)
          const upcoming = bookings
            .filter((b) => {
              if (b.status !== "confirmed") return false;
              const dt = sessionDateTime(b);
              return !dt || dt > now;
            })
            .sort((a, b) => {
              const da = sessionDateTime(a);
              const db = sessionDateTime(b);
              if (!da) return -1;
              if (!db) return 1;
              return da.getTime() - db.getTime();
            });

          // Past: anything with a past date OR any cancelled session — except
          // a booking whose payment was never actually completed. Those
          // never really happened (no session was ever secured), so they'd
          // just confuse a client scrolling their history rather than
          // informing them.
          const past = bookings
            .filter((b) => {
              if (b.status === "pending_payment" || b.status === "payment_abandoned") return false;
              if (b.status === "cancelled") return true;
              const dt = sessionDateTime(b);
              return dt !== null && dt <= now;
            })
            .sort((a, b) => {
              const da = sessionDateTime(a)?.getTime() ?? 0;
              const db = sessionDateTime(b)?.getTime() ?? 0;
              return db - da;
            });

          function renderCard(b: BookingRecord, isPast = false) {
            const isConfirmed = b.status === "confirmed";
            const isCancelled = b.status === "cancelled";
            const isPractice = b.type === "stpauls-practice";
            const isPending = isPractice && isConfirmed && !!b.practicePending;
            const isClickable = isConfirmed && !isPast && !isPractice;

            const typeLabel =
              b.type === "group-private" ? "Group Private"
              : b.type === "private" ? "Private"
              : b.type === "weekly" ? "Group Session"
              : b.type === "camp" ? "Camp"
              : isPractice ? "Team Practice"
              : b.type;

            const inner = (
              <>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-white">
                      {formatSessionDetails(b.sessionDetails, b.bookedDate)}
                    </p>
                    <div className="mt-2 space-y-1 text-sm">
                      <p className="text-brown-400">
                        <span className="text-brown-500">{isPractice ? "Team:" : "Players:"}</span> {b.kids}
                      </p>
                      <p className="text-brown-400">
                        <span className="text-brown-500">Type:</span> {typeLabel}
                      </p>
                      {b.bookedTrainer && !isPractice && (
                        <p className="text-brown-400">
                          <span className="text-brown-500">Trainer:</span> {b.bookedTrainer}
                        </p>
                      )}
                      {isPractice && (
                        <p className="text-brown-400">
                          <span className="text-brown-500">Trainer:</span> {isPending ? "To be confirmed" : `${b.bookedTrainer || "A Mesa Basketball trainer"} · $60 cash at practice`}
                        </p>
                      )}
                      {isPending && !isPast && (
                        <p className="rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-200">
                          Request sent — this practice is NOT confirmed yet. We&apos;ll email you once it&apos;s confirmed.
                        </p>
                      )}
                      {isPractice && isConfirmed && !isPast && (
                        <p className="text-brown-500 text-xs">To cancel or change, call or text Artemios at (631) 599-1280.</p>
                      )}
                      {b.cancellation && (
                        <CancellationLines b={b} />
                      )}
                      <p className="text-brown-500 text-xs">
                        Registered{" "}
                        {new Date(b.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-2 shrink-0">
                    {isPending && (
                      <span className="inline-block rounded-full bg-amber-500/20 px-3 py-1 text-xs font-semibold text-amber-300">{isPast ? "Not Confirmed" : "Pending"}</span>
                    )}
                    {isConfirmed && !isPending && !isPast && (
                      <span className="inline-block rounded-full bg-green-900/40 px-3 py-1 text-xs font-medium text-green-400">{isPractice ? "Confirmed" : "Scheduled"}</span>
                    )}
                    {isConfirmed && !isPending && isPast && (
                      <span className="inline-block rounded-full bg-brown-800 px-3 py-1 text-xs font-medium text-brown-400">Completed</span>
                    )}
                    {isCancelled && (
                      <span className="inline-block rounded-full bg-red-900/40 px-3 py-1 text-xs font-medium text-red-400">Cancelled</span>
                    )}
                    {!isConfirmed && !isCancelled && (
                      <span className="inline-block rounded-full bg-brown-700 px-3 py-1 text-xs font-medium text-brown-300">
                        {b.status === "no_show" ? "No-Show" : b.status}
                      </span>
                    )}
                  </div>
                </div>
                {isClickable && (
                  <p className="mt-4 text-sm font-medium text-mesa-accent">
                    Manage Booking &rarr;
                  </p>
                )}
              </>
            );

            const sharedClass = `block rounded-2xl border border-brown-700 bg-brown-800 p-5 transition ${
              isCancelled
                ? "opacity-50"
                : isClickable
                ? "hover:border-mesa-accent/50 cursor-pointer"
                : ""
            }`;

            if (isClickable) {
              return <a key={b.id} href={`/booking/${b.manageToken}`} className={sharedClass}>{inner}</a>;
            }
            return <div key={b.id} className={sharedClass}>{inner}</div>;
          }

          return (
            <div>
              <div className="flex gap-2 mb-6">
                <button
                  onClick={() => setActiveTab("upcoming")}
                  className={`px-5 py-2 rounded-lg text-sm font-semibold transition ${
                    activeTab === "upcoming"
                      ? "bg-mesa-accent text-white"
                      : "bg-brown-900 text-brown-400 hover:text-white"
                  }`}
                >
                  Upcoming {upcoming.length > 0 && `(${upcoming.length})`}
                </button>
                <button
                  onClick={() => setActiveTab("past")}
                  className={`px-5 py-2 rounded-lg text-sm font-semibold transition ${
                    activeTab === "past"
                      ? "bg-brown-700 text-white"
                      : "bg-brown-900 text-brown-400 hover:text-white"
                  }`}
                >
                  Past {past.length > 0 && `(${past.length})`}
                </button>
              </div>

              {activeTab === "upcoming" && (
                <div className="space-y-4">
                  {upcoming.length > 0 ? upcoming.map((b) => renderCard(b, false)) : (
                    <p className="text-brown-500 text-sm">No upcoming sessions.</p>
                  )}
                </div>
              )}
              {activeTab === "past" && (
                <div className="space-y-4">
                  {past.length > 0 ? past.map((b) => renderCard(b, true)) : (
                    <p className="text-brown-500 text-sm">No past sessions.</p>
                  )}
                </div>
              )}
            </div>
          );
        })()}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
