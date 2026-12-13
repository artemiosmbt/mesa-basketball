/**
 * Runs the REAL client reschedule (PUT /api/booking/[token]) for package
 * sessions, with the database, Stripe, sheets, email/SMS and calendar faked.
 * Checks whether the moved session stays in its package (nothing charged) or
 * leaves it (sent to pay the regular price). Nothing real is touched.
 *
 *   npx tsx --test --experimental-test-module-mocks tools/test-client-reschedule-package.mjs
 *
 * 30-day packages (2026-12-13): a client may move a package session anywhere
 * inside the package's own dates; past them it's a regular paid session.
 * Calendar-month packages (bought before the change) keep the month rule.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const state = { reg: null, pkg: null, used: 0, added: [], checkouts: [], late: false };
const noop = async () => {};
mock.module("@/lib/supabase", { namedExports: {
  getRegistrationByToken: async () => (state.reg ? { ...state.reg } : null),
  cancelRegistration: noop, cancelFullCampByReferralCode: noop, getCampGroupByReferralCode: async () => [],
  addRegistration: async (d) => { state.added.push(d); return { manageToken: "new-token" }; },
  setPackageSessions: noop,
  countPackageSessionsUsed: async () => state.used,
  getPackageById: async () => (state.pkg ? { ...state.pkg } : null),
  updateRegistrationPlayers: noop, addReferralCredit: noop, getReferralCredits: async () => 0, decrementReferralCredit: async () => false,
  addAccountCredit: noop, deductAccountCredit: async () => true, attachStripeCheckoutSession: noop, logLateFeeEvent: noop,
  recordCampDayRefund: noop, hasConflictingPrivateBooking: async () => false, checkGroupSessionCapacity: async () => ({ available: true }),
  getSavedAthletesByEmail: async () => [], updateRegistrationsPricing: noop, claimBulkBatch: async () => "tok", releaseBulkBatch: noop,
} });
mock.module("@/lib/booking-finalize", { namedExports: {
  computeRescheduleMoney: () => ({ kind: "none", amount: 0, lateFeeCredited: 0, lateFeeCreditApplied: 0, creditCarriedForward: 0 }),
  issueStripeRefund: async () => ({ failed: false }),
  resolvedSessionPrice: (r) => (r.session_price ?? 0),
  describeMoneyOutcome: () => "",
  isLateAction: () => state.late,
  parseSessionDateTimeET: () => Date.now() + 7 * 864e5,
  computeLateFeeAmounts: () => ({}),
  computeBulkWeeklySettlement: async () => ({ siblingUpdates: [], refundOrCreditAmount: 0 }),
  fullPriceForWeeklyRow: async (r) => r.session_price,
  rescheduleDiscountPct: async () => 0,
  settleOldBookingForReschedule: async () => ({ cancelled: true }),
  computePlayerEditPricing: () => ({}),
  parseKidsList: (k) => String(k).split(",").filter(Boolean),
  expireStaleCheckouts: noop,
} });
mock.module("@/lib/stripe", { namedExports: { getStripe: () => ({ checkout: { sessions: { create: async (c) => { state.checkouts.push(c); return { id: "cs_test_x", url: "https://stripe/x" }; } } } }) } });
mock.module("@/lib/reschedule-grace", { namedExports: { issueOnTimeToken: () => "t", verifyOnTimeToken: () => false } });
mock.module("@/lib/email", { namedExports: { sendCancellationNotification: noop, sendRescheduleNotification: noop, sendPlayerUpdateNotification: noop } });
mock.module("@/lib/sheets", { namedExports: { getCurrentSheetLocation: async () => null, getWeeklySchedule: async () => [], isPrivateWindowOfferedByTrainer: async () => true } });
mock.module("@/lib/sms", { namedExports: { sendSMS: noop, sendAdminSMS: noop, formatDateWithDay: (d) => d, resolveLocationName: (l) => l } });
mock.module("@/lib/trainer-notify", { namedExports: { notifyTrainerOfCancellation: noop, notifyTrainerOfReschedule: noop, notifyTrainerOfNewBooking: noop } });
mock.module("@/lib/calendar", { namedExports: { addPrivateSessionToCalendar: noop, deletePrivateSessionFromCalendar: noop, upsertGroupSessionCalendarEvent: noop } });
mock.module("@/lib/auth", { namedExports: { TRAINER_ACCOUNTS: [], verifyAdmin: async () => false } });
mock.module("@/lib/new-gym-server", { namedExports: { newGymNotes: async () => ({ sms: "", html: "" }) } });

const { PUT } = await import("../src/app/api/booking/[token]/route.ts");

const SUB = "Coach Sub";
const reg = (o = {}) => ({
  id: "r1", status: "confirmed", type: "private", parent_name: "Parent", email: "p@example.com", phone: "1", kids: "Kid",
  session_details: "Private Session — 12/20/2026 5:00 PM-6:00 PM at Gym", booked_date: "12/20/2026", booked_start_time: "5:00 PM",
  booked_end_time: "6:00 PM", booked_location: "Gym", booked_trainer: SUB, total_participants: 1, session_price: 0,
  is_free: false, used_referral_credit: false, applied_account_credit: 0, stripe_payment_intent_id: null, is_paid: false,
  package_id: "pkg", manage_token: "tok", created_at: "2026-12-01T00:00:00Z", admin_change_at: null, ...o,
});
const THIRTY = { id: "pkg", trainer_tier: "other", package_type: 4, month_year: "2026-12", starts_on: "2026-12-15", expires_on: "2027-01-14" };
const DECEMBER = { id: "pkg", trainer_tier: "other", package_type: 4, month_year: "2026-12", starts_on: null, expires_on: null };

async function move(pkg, newDate, { used = 2 } = {}) {
  Object.assign(state, { reg: reg(), pkg, used, added: [], checkouts: [], late: false });
  const req = { json: async () => ({ bookedDate: newDate, bookedStartTime: "5:00 PM", bookedEndTime: "6:00 PM", bookedLocation: "Gym", bookedTrainer: SUB, kids: "Kid" }), headers: new Headers(), nextUrl: new URL("https://www.mesabasketballtraining.com/api/booking/tok") };
  const res = await PUT(req, { params: Promise.resolve({ token: "tok" }) });
  const body = await res.json();
  return { status: res.status, body, added: state.added, checkouts: state.checkouts };
}
const stayedInPackage = (r) => r.checkouts.length === 0 && r.added.some((a) => a.packageId === "pkg");
const sentToPay = (r) => r.checkouts.length === 1 || !!r.body.checkoutUrl;

test("30-day package: client moves a session into January, still inside the 30 days — stays covered", async () => {
  const r = await move(THIRTY, "1/10/2027");
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(stayedInPackage(r), JSON.stringify(r));
});

test("30-day package: moved to the last day (Jan 14) — stays covered", async () => {
  const r = await move(THIRTY, "1/14/2027");
  assert.ok(stayedInPackage(r), JSON.stringify(r));
});

test("30-day package: moved past the last day (Jan 15) — leaves the package, client pays the regular price", async () => {
  const r = await move(THIRTY, "1/15/2027");
  assert.ok(!stayedInPackage(r));
  assert.ok(sentToPay(r), JSON.stringify(r.body));
});

test("December package (old rule): moved within December — stays covered", async () => {
  const r = await move(DECEMBER, "12/31/2026");
  assert.ok(stayedInPackage(r), JSON.stringify(r));
});

test("December package (old rule): moved into January — leaves the package as before", async () => {
  const r = await move(DECEMBER, "1/2/2027");
  assert.ok(!stayedInPackage(r));
  assert.ok(sentToPay(r), JSON.stringify(r.body));
});

test("package with no sessions left besides this one still covers its own move", async () => {
  const r = await move(THIRTY, "1/5/2027", { used: 3 }); // 4 booked incl. this one; this one is excluded
  assert.ok(stayedInPackage(r), JSON.stringify(r));
});
