/**
 * 30-day packages (2026-12-13): runs the REAL package code in src/lib/supabase.ts,
 * src/lib/package-coverage.ts and src/lib/package-window.ts against an in-memory
 * fake database. Nothing real is touched.
 *
 *   npx tsx --test --experimental-test-module-mocks tools/test-package-30-day.mjs
 *
 * Rules checked:
 *  - every package bought before the change keeps its calendar month
 *    (December ends Dec 31; a January one bought ahead covers all of January);
 *  - a new package runs from its purchase day through purchase day + 30
 *    (bought Dec 15 → usable through Jan 14), stamped when payment lands;
 *  - a new package can be bought only once every package the client holds is
 *    used up or past its last day, and never while a checkout is unpaid.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ---- tiny fake of the Supabase query builder --------------------------------
const db = { monthly_packages: [], registrations: [], registration_topup_charges: [] };
let nextId = 1;
function matchOr(row, expr) {
  // Only the one `or` the package code uses (countPackageSessionsUsed).
  if (expr === "status.in.(confirmed,no_show),and(status.eq.cancelled,is_late_cancel.eq.true)") {
    return ["confirmed", "no_show"].includes(row.status) || (row.status === "cancelled" && row.is_late_cancel === true);
  }
  throw new Error("unexpected or(): " + expr);
}
function from(table) {
  const filters = [];
  let op = "select", vals = null, limitN = null, orderBy = null;
  const run = () => {
    let rows = db[table].filter((r) => filters.every((f) => f(r)));
    if (op === "update") { rows.forEach((r) => Object.assign(r, vals)); }
    if (op === "delete") { db[table] = db[table].filter((r) => !rows.includes(r)); }
    if (op === "insert") {
      const row = { id: `id${nextId++}`, created_at: new Date().toISOString(), ...vals };
      if (table === "monthly_packages" && row.status === "pending_payment" &&
          db.monthly_packages.some((p) => p.status === "pending_payment" && p.email.toLowerCase() === row.email.toLowerCase())) {
        return { data: null, error: { code: "23505" } };
      }
      db[table].push(row); rows = [row];
    }
    if (orderBy) rows = [...rows].sort((a, b) => (String(a[orderBy.col]) < String(b[orderBy.col]) ? -1 : 1) * (orderBy.asc ? 1 : -1));
    if (limitN != null) rows = rows.slice(0, limitN);
    return { data: rows.map((r) => ({ ...r })), error: null };
  };
  const api = {
    select() { return api; },
    insert(v) { op = "insert"; vals = v; return api; },
    update(v) { op = "update"; vals = v; return api; },
    delete() { op = "delete"; return api; },
    eq(c, v) { filters.push((r) => r[c] === v); return api; },
    neq(c, v) { filters.push((r) => r[c] !== v); return api; },
    ilike(c, v) { filters.push((r) => String(r[c] ?? "").toLowerCase() === String(v).toLowerCase()); return api; },
    in(c, vs) { filters.push((r) => vs.includes(r[c])); return api; },
    is(c, v) { filters.push((r) => (r[c] ?? null) === v); return api; },
    lt(c, v) { filters.push((r) => r[c] < v); return api; },
    or(expr) { filters.push((r) => matchOr(r, expr)); return api; },
    order(col, o = {}) { orderBy = { col, asc: o.ascending !== false }; return api; },
    limit(n) { limitN = n; return api; },
    single() { const r = run(); return Promise.resolve(r.error ? r : r.data.length === 1 ? { data: r.data[0], error: null } : { data: null, error: { code: "PGRST116" } }); },
    maybeSingle() { const r = run(); return Promise.resolve({ data: r.data[0] ?? null, error: r.error }); },
    then(res, rej) { return Promise.resolve(run()).then(res, rej); },
  };
  return api;
}
process.env.NEXT_PUBLIC_SUPABASE_URL = "http://fake";
process.env.SUPABASE_SERVICE_ROLE_KEY = "fake";
mock.module("@supabase/supabase-js", { namedExports: { createClient: () => ({ from }) } });
const adminTexts = [];
mock.module("@/lib/sms", { namedExports: { sendAdminSMS: async (m) => { adminTexts.push(m); }, sendSMS: async () => {}, formatDateWithDay: (d) => d } });

const reminders = [];
mock.module("@/lib/email", { namedExports: { sendPackageReminder: async (d) => { reminders.push(d); } } });
mock.module("@/lib/auth", { namedExports: { verifyCronSecret: () => true, TRAINER_ACCOUNTS: [] } });
const stripeSessions = {};
mock.module("@/lib/stripe", { namedExports: { getStripe: () => ({ checkout: { sessions: { retrieve: async (id) => stripeSessions[id] } } }) } });

const W = await import("../src/lib/package-window.ts");
const S = await import("../src/lib/supabase.ts");
const { allocatePackageCoverage } = await import("../src/lib/package-coverage.ts");

const EMAIL = "parent@example.com";
function reset() { db.monthly_packages = []; db.registrations = []; db.registration_topup_charges = []; adminTexts.length = 0; }
function pkg(o) {
  const row = { id: `p${nextId++}`, created_at: "2026-12-01T15:00:00Z", email: EMAIL, parent_name: "Parent", phone: "1", package_type: 4,
    month_year: "2026-12", starts_on: null, expires_on: null, sessions_used: 0, reminder_sent: false, status: "active", trainer_tier: "other",
    sms_consent: false, ...o };
  db.monthly_packages.push(row); return row;
}
function reg(o) {
  const row = { id: `r${nextId++}`, email: EMAIL, type: "private", status: "confirmed", is_late_cancel: false, package_id: null,
    booked_date: "December 20, 2026", booked_start_time: "5:00 PM", stripe_payment_intent_id: null, is_paid: false, ...o };
  db.registrations.push(row); return row;
}
const SUB = "Coach Sub"; // any non-Artemios trainer → "other" tier

// ---- the window rules (pure) -------------------------------------------------
test("calendar-month packages keep their month", () => {
  const dec = { month_year: "2026-12" };
  assert.equal(W.packageFirstDay(dec), "2026-12-01");
  assert.equal(W.packageLastDay(dec), "2026-12-31");
  assert.ok(W.packageCoversDate(dec, "December 31, 2026"));
  assert.ok(!W.packageCoversDate(dec, "January 1, 2027"));
  assert.ok(!W.packageCoversDate(dec, "November 30, 2026"));
  assert.equal(W.packagePeriodLabel(dec), "December 2026");
  const feb = { month_year: "2027-02" };
  assert.equal(W.packageLastDay(feb), "2027-02-28");
});

test("a 30-day package runs from purchase day through purchase day + 30", () => {
  const w = W.rollingWindowFromPurchase(new Date("2026-12-15T17:00:00Z")); // Dec 15, noon ET
  assert.deepEqual(w, { starts_on: "2026-12-15", expires_on: "2027-01-14", month_year: "2026-12" });
  assert.ok(W.packageCoversDate(w, "December 15, 2026"));
  assert.ok(W.packageCoversDate(w, "1/14/2027"));
  assert.ok(W.packageCoversDate(w, "2027-01-14"));
  assert.ok(!W.packageCoversDate(w, "January 15, 2027"));
  assert.ok(!W.packageCoversDate(w, "December 14, 2026"));
  assert.equal(W.packagePeriodLabel(w), "Dec 15, 2026 – Jan 14, 2027");
});

test("the purchase day follows New York, not UTC", () => {
  // 11:30 PM ET on Dec 15 is already Dec 16 in UTC.
  assert.equal(W.rollingWindowFromPurchase(new Date("2026-12-16T04:30:00Z")).starts_on, "2026-12-15");
  // Across the March clock change the count stays 30 calendar days.
  assert.equal(W.rollingWindowFromPurchase(new Date("2027-03-01T17:00:00Z")).expires_on, "2027-03-31");
});

test("countdown", () => {
  const w = { month_year: "2026-12", starts_on: "2026-12-15", expires_on: "2027-01-14" };
  assert.equal(W.packageDaysLeft(w, "2027-01-14"), 1);
  assert.equal(W.packageDaysLeft(w, "2027-01-15"), 0);
  assert.equal(W.packageDaysLeft(w, "2027-01-06"), 9);
  assert.equal(W.packageCountdownText(w, "2027-01-06"), "Expires Jan 14 · 9 days left");
  assert.equal(W.packageCountdownText(w, "2027-01-14"), "Last day today (Jan 14)");
  assert.equal(W.packageCountdownText(w, "2027-01-20"), "Expired Jan 14");
  assert.ok(!W.packageHasEnded(w, "2027-01-14"));
  assert.ok(W.packageHasEnded(w, "2027-01-15"));
});

// ---- buying ------------------------------------------------------------------
test("a new purchase gets the 30-day window; existing rows are left alone", async () => {
  reset();
  const dec = pkg({ month_year: "2026-12" });
  const { id } = await S.enrollInPackage({ email: "new@example.com", parentName: "N", phone: "1", packageType: 8, totalPrice: 900, trainerTier: "other" });
  const row = db.monthly_packages.find((p) => p.id === id);
  const today = W.etTodayYmd();
  assert.equal(row.starts_on, today);
  assert.equal(row.expires_on, W.addDaysYmd(today, 30));
  assert.equal(row.month_year, today.slice(0, 7));
  assert.equal(row.status, "pending_payment");
  assert.equal(dec.starts_on, null);
  assert.equal(dec.expires_on, null);
});

test("payment restamps a 30-day window from the payment day; an old-style checkout keeps its month", async () => {
  reset();
  const rolling = pkg({ status: "pending_payment", email: "a@example.com", starts_on: "2026-12-01", expires_on: "2026-12-31" });
  const legacy = pkg({ status: "pending_payment", email: "b@example.com", month_year: "2027-01" });
  const a = await S.finalizePaidPackage(rolling.id, "pi_a", null, false);
  const today = W.etTodayYmd();
  assert.equal(a.status, "active");
  assert.equal(a.starts_on, today);
  assert.equal(a.expires_on, W.addDaysYmd(today, 30));
  const b = await S.finalizePaidPackage(legacy.id, "pi_b", null, false);
  assert.equal(b.expires_on, null);
  assert.equal(b.month_year, "2027-01");
  // A duplicate webhook does nothing.
  assert.equal(await S.finalizePaidPackage(rolling.id, "pi_a", null, false), null);
});

test("one package at a time", async () => {
  reset();
  assert.equal(await S.packagePurchaseBlocker(EMAIL), null);

  // A running package with sessions left blocks a new one.
  const dec = pkg({ month_year: W.etTodayYmd().slice(0, 7) });
  assert.match(await S.packagePurchaseBlocker(EMAIL), /sessions left/);

  // Used up (4 confirmed sessions against it) → allowed.
  for (let i = 0; i < 4; i++) reg({ package_id: dec.id });
  assert.equal(await S.packagePurchaseBlocker(EMAIL), null);

  // A late cancel still counts as used; an on-time cancel frees the slot.
  db.registrations[0].status = "cancelled"; db.registrations[0].is_late_cancel = true;
  assert.equal(await S.packagePurchaseBlocker(EMAIL), null);
  db.registrations[0].is_late_cancel = false;
  assert.match(await S.packagePurchaseBlocker(EMAIL), /sessions left/);

  // An unpaid checkout blocks.
  reset();
  pkg({ status: "pending_payment", starts_on: W.etTodayYmd(), expires_on: W.addDaysYmd(W.etTodayYmd(), 30) });
  assert.match(await S.packagePurchaseBlocker(EMAIL), /checkout in progress/);

  // A package whose last day has passed doesn't block, even with sessions left.
  reset();
  pkg({ month_year: "2026-11" });
  pkg({ starts_on: "2026-10-01", expires_on: "2026-10-31", month_year: "2026-10" });
  assert.equal(await S.packagePurchaseBlocker(EMAIL), null);

  // A package bought ahead for a later month (old rule) with sessions left blocks.
  reset();
  pkg({ month_year: "2099-01" });
  assert.match(await S.packagePurchaseBlocker(EMAIL), /sessions left/);
});

test("two checkouts at once: the second insert loses", async () => {
  reset();
  await S.enrollInPackage({ email: EMAIL, parentName: "P", phone: "1", packageType: 4, totalPrice: 475, trainerTier: "other" });
  await assert.rejects(
    S.enrollInPackage({ email: EMAIL.toUpperCase(), parentName: "P", phone: "1", packageType: 4, totalPrice: 475, trainerTier: "other" }),
    /DUPLICATE_PACKAGE/,
  );
});

// ---- which package covers a session -------------------------------------------
test("December package (old rule) covers December only — unchanged", async () => {
  reset();
  const dec = pkg({ month_year: "2026-12" });
  const r = await allocatePackageCoverage(EMAIL, [
    { date: "December 28, 2026", trainer: SUB },
    { date: "December 31, 2026", trainer: SUB },
    { date: "January 2, 2027", trainer: SUB },
  ], 1);
  assert.deepEqual(r.map((x) => x.packageId), [dec.id, dec.id, null]);
});

test("pre-bought January package (old rule) covers all of January", async () => {
  reset();
  const jan = pkg({ month_year: "2027-01" });
  const r = await allocatePackageCoverage(EMAIL, [
    { date: "December 30, 2026", trainer: SUB },
    { date: "January 1, 2027", trainer: SUB },
    { date: "January 31, 2027", trainer: SUB },
    { date: "February 1, 2027", trainer: SUB },
  ], 1);
  assert.deepEqual(r.map((x) => x.packageId), [null, jan.id, jan.id, null]);
});

test("30-day package covers across the month line, and stops after day 30", async () => {
  reset();
  const p = pkg({ month_year: "2026-12", starts_on: "2026-12-15", expires_on: "2027-01-14" });
  const r = await allocatePackageCoverage(EMAIL, [
    { date: "December 14, 2026", trainer: SUB },
    { date: "December 15, 2026", trainer: SUB },
    { date: "January 3, 2027", trainer: SUB },
    { date: "January 14, 2027", trainer: SUB },
    { date: "January 15, 2027", trainer: SUB },
  ], 1);
  assert.deepEqual(r.map((x) => x.packageId), [null, p.id, p.id, p.id, null]);
});

test("capacity, players and trainer tier still apply", async () => {
  reset();
  const p = pkg({ starts_on: "2026-12-15", expires_on: "2027-01-14", package_type: 4 });
  for (let i = 0; i < 3; i++) reg({ package_id: p.id });
  const r = await allocatePackageCoverage(EMAIL, [
    { date: "December 20, 2026", trainer: SUB },
    { date: "December 21, 2026", trainer: SUB },
  ], 1);
  assert.deepEqual(r.map((x) => x.covered), [true, false]); // only 1 left
  assert.deepEqual((await allocatePackageCoverage(EMAIL, [{ date: "December 20, 2026", trainer: SUB }], 4)).map((x) => x.covered), [false]);
  assert.deepEqual((await allocatePackageCoverage(EMAIL, [{ date: "December 20, 2026", trainer: "Artemios Gavalas" }], 1)).map((x) => x.covered), [false]);
});

test("used-up December package + new 30-day package: December dates use the new one", async () => {
  reset();
  const dec = pkg({ month_year: "2026-12", created_at: "2026-12-01T00:00:00Z" });
  for (let i = 0; i < 4; i++) reg({ package_id: dec.id });
  const neu = pkg({ month_year: "2026-12", starts_on: "2026-12-20", expires_on: "2027-01-19", created_at: "2026-12-20T00:00:00Z" });
  const r = await allocatePackageCoverage(EMAIL, [
    { date: "December 22, 2026", trainer: SUB },
    { date: "January 10, 2027", trainer: SUB },
  ], 1);
  assert.deepEqual(r.map((x) => x.packageId), [neu.id, neu.id]);
});

test("when two packages with room cover a date, the one ending first is used first", async () => {
  reset();
  const dec = pkg({ month_year: "2026-12", package_type: 4 });
  const neu = pkg({ starts_on: "2026-12-20", expires_on: "2027-01-19", package_type: 4 });
  const r = await allocatePackageCoverage(EMAIL, [{ date: "December 22, 2026", trainer: SUB }], 1);
  assert.equal(r[0].packageId, dec.id);
  assert.notEqual(r[0].packageId, neu.id);
});

test("cancelled or unpaid packages never cover", async () => {
  reset();
  pkg({ status: "cancelled", starts_on: "2026-12-15", expires_on: "2027-01-14" });
  pkg({ status: "pending_payment", email: EMAIL, starts_on: "2026-12-15", expires_on: "2027-01-14" });
  const r = await allocatePackageCoverage(EMAIL, [{ date: "December 20, 2026", trainer: SUB }], 1);
  assert.equal(r[0].covered, false);
});

// ---- admin Packages page link-up -------------------------------------------------
test("backfill links only sessions inside the package's own dates", async () => {
  reset();
  const p = pkg({ starts_on: "2026-12-15", expires_on: "2027-01-14", package_type: 8 });
  const before = reg({ booked_date: "December 10, 2026" });
  const inside1 = reg({ booked_date: "December 28, 2026" });
  const inside2 = reg({ booked_date: "January 14, 2027" });
  const after = reg({ booked_date: "January 15, 2027" });
  const paid = reg({ booked_date: "January 2, 2027", stripe_payment_intent_id: "pi_x" });
  const total = await S.backfillPackageLinks(p);
  assert.equal(total, 2);
  assert.equal(inside1.package_id, p.id);
  assert.equal(inside2.package_id, p.id);
  assert.equal(before.package_id, null);
  assert.equal(after.package_id, null);
  assert.equal(paid.package_id, null);

  reset();
  const dec = pkg({ month_year: "2026-12" });
  const d1 = reg({ booked_date: "December 31, 2026" });
  const j1 = reg({ booked_date: "January 1, 2027" });
  assert.equal(await S.backfillPackageLinks(dec), 1);
  assert.equal(d1.package_id, dec.id);
  assert.equal(j1.package_id, null);
});

// ---- account view ----------------------------------------------------------------
test("the account shows the package with sessions left first", async () => {
  reset();
  const ym = W.etTodayYmd().slice(0, 7);
  pkg({ month_year: ym, sessions_used: 4, created_at: "2026-12-01T00:00:00Z" });
  const neu = pkg({ starts_on: W.etTodayYmd(), expires_on: W.addDaysYmd(W.etTodayYmd(), 30), sessions_used: 1, created_at: "2026-12-20T00:00:00Z" });
  assert.equal((await S.getCurrentPackage(EMAIL)).id, neu.id);
  reset();
  pkg({ month_year: "2026-10" }); // ended
  assert.equal(await S.getCurrentPackage(EMAIL), null);
});

// ---- reminder email: 3 days before the last day ---------------------------------
test("reminder goes 3 days before each package's own last day, only with sessions left", async () => {
  reset(); reminders.length = 0;
  const today = W.etTodayYmd();
  const lastIn3 = W.addDaysYmd(today, 3);
  const due = pkg({ starts_on: W.addDaysYmd(lastIn3, -30), expires_on: lastIn3 });
  const notYet = pkg({ email: "b@example.com", starts_on: W.addDaysYmd(today, -10), expires_on: W.addDaysYmd(today, 20) });
  const usedUp = pkg({ email: "c@example.com", starts_on: W.addDaysYmd(lastIn3, -30), expires_on: lastIn3, sessions_used: 0 });
  for (let i = 0; i < 4; i++) reg({ email: "c@example.com", package_id: usedUp.id });
  // A calendar-month package whose month ends in 3 days gets it too.
  const monthEndsIn3 = lastIn3.endsWith(W.packageLastDay({ month_year: lastIn3.slice(0, 7) }).slice(8)) ? pkg({ email: "d@example.com", month_year: lastIn3.slice(0, 7) }) : null;
  const { GET } = await import("../src/app/api/cron/package-reminders/route.ts");
  const res = await GET({ headers: new Headers() });
  const body = await res.json();
  const to = reminders.map((r) => r.email).sort();
  assert.ok(to.includes(EMAIL), "the 30-day package due in 3 days");
  assert.ok(!to.includes("b@example.com"), "not yet");
  assert.ok(!to.includes("c@example.com"), "used up — no reminder");
  if (monthEndsIn3) assert.ok(to.includes("d@example.com"));
  assert.equal(body.sent, reminders.length);
  assert.equal(due.reminder_sent, true);
  // Running again sends nothing twice.
  reminders.length = 0;
  await GET({ headers: new Headers() });
  assert.equal(reminders.length, 0);
  void notYet;
});

// ---- the green screen after paying ---------------------------------------------
test("payment-confirmed page gets the package's size and dates (no personal details)", async () => {
  reset();
  const p = pkg({ starts_on: "2026-12-13", expires_on: "2027-01-12", package_type: 8 });
  stripeSessions.cs_1 = { client_reference_id: p.id, metadata: { purpose: "package_enrollment" } };
  const { GET } = await import("../src/app/api/booking-confirmed-details/route.ts");
  const res = await GET({ nextUrl: new URL("https://x/api?session_id=cs_1") });
  const body = await res.json();
  assert.deepEqual(body.package, { packageType: 8, rolling: true, monthYear: "2026-12", firstDay: "2026-12-13", lastDay: "2027-01-12", active: true });
  assert.ok(!JSON.stringify(body).includes(EMAIL));
});

test("on Dec 28 the December packages (old rule) get their usual month-end reminder", async (t) => {
  reset(); reminders.length = 0;
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-28T15:00:00Z") });
  const dec = pkg({ month_year: "2026-12" });
  const jan = pkg({ email: "jan@example.com", month_year: "2027-01" });
  const thirtyDay = pkg({ email: "r@example.com", starts_on: "2026-12-01", expires_on: "2026-12-31" });
  const { GET } = await import("../src/app/api/cron/package-reminders/route.ts");
  await GET({ headers: new Headers() });
  const to = reminders.map((r) => r.email).sort();
  assert.deepEqual(to, [EMAIL, "r@example.com"].sort());
  assert.equal(dec.reminder_sent, true);
  assert.equal(jan.reminder_sent, false);
  void thirtyDay;
});
