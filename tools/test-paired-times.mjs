/**
 * Paired times (src/lib/paired-times.ts, paired-times-server.ts): a group and a
 * private at the same date, time, trainer and location — whichever is booked
 * first takes the time.
 *
 * Runs the real code against an in-memory database and sheet (nothing real is
 * touched):
 *   node --import tsx --test --experimental-test-module-mocks tools/test-paired-times.mjs
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ---- in-memory database -------------------------------------------------
const db = { registrations: [], paired_time_claims: [], paired_time_clash_alerts: [] };
const ACTIVE = "ACTIVE_FILTER";
let jitter = false;
const pause = () => new Promise((r) => (jitter ? setTimeout(r, Math.random() * 3) : setImmediate(r)));
const PK = { paired_time_claims: "pair_key", paired_time_clash_alerts: "pair_key", registrations: "id" };

function query(table) {
  const filters = [];
  let op = "select", payload = null, single = false, returning = false, range = null;
  const rows = () => db[table].filter((r) => filters.every((f) => f(r)));
  const q = {
    select() { if (op !== "select") returning = true; return q; },
    insert(obj) { op = "insert"; payload = obj; return q; },
    update(obj) { op = "update"; payload = obj; return q; },
    delete() { op = "delete"; return q; },
    eq(c, v) { filters.push((r) => r[c] === v); return q; },
    in(c, vs) { filters.push((r) => vs.includes(r[c])); return q; },
    or(s) {
      assert.equal(s, ACTIVE);
      filters.push((r) => r.status === "confirmed" || (r.status === "pending_payment" && Date.now() - new Date(r.created_at).getTime() < 35 * 60000));
      return q;
    },
    order() { return q; },
    range(a, b) { range = [a, b]; return q; },
    maybeSingle() { single = true; return q; },
    // Like a real round trip: the request travels (pause), the database acts
    // at one instant, the answer travels back (pause). Reads are snapshots, so
    // two requests can both read "nobody booked" before either writes.
    async then(res, rej) {
      try {
        await pause();
        let result;
        if (op === "insert") {
          const k = PK[table];
          if (db[table].some((r) => r[k] === payload[k])) result = { data: null, error: { code: "23505", message: "duplicate key" } };
          else { db[table].push({ ...payload, claimed_at: payload.claimed_at ?? new Date().toISOString() }); result = { data: null, error: null }; }
        } else if (op === "update") { const hit = rows(); hit.forEach((r) => Object.assign(r, payload)); result = { data: returning ? hit.map((r) => ({ ...r })) : null, error: null }; }
        else if (op === "delete") { const hit = new Set(rows()); db[table] = db[table].filter((r) => !hit.has(r)); result = { data: null, error: null }; }
        else {
          let out = rows().map((r) => ({ ...r }));
          if (range) out = out.slice(range[0], range[1] + 1);
          result = { data: single ? out[0] ?? null : out, error: null };
        }
        await pause();
        return res(result);
      } catch (e) { rej(e); }
    },
  };
  return q;
}
mock.module("@supabase/supabase-js", { namedExports: { createClient: () => ({ from: query }) } });

// ---- sheet, texts --------------------------------------------------------
const sheet = { weekly: [], privateSlots: [] };
const texts = [];
const src = (p) => new URL(`../src/lib/${p}`, import.meta.url).href;
mock.module(src("sheets.ts"), { namedExports: {
  getWeeklySchedule: async () => sheet.weekly.map((x) => ({ ...x })),
  getPrivateSlots: async () => sheet.privateSlots.map((x) => ({ ...x })),
} });
mock.module(src("supabase.ts"), { namedExports: { pendingPaymentGraceFilter: () => ACTIVE } });
mock.module(src("sms.ts"), { namedExports: { sendAdminSMS: async (m) => { texts.push(m); } } });
process.env.NEXT_PUBLIC_SUPABASE_URL = "http://fake"; process.env.SUPABASE_SERVICE_ROLE_KEY = "fake";

const P = await import("../src/lib/paired-times.ts");
const S = await import("../src/lib/paired-times-server.ts");

// ---- fixtures --------------------------------------------------------------
const D = "January 8, 2099";
const group = (g, start = "4:00 PM", end = "5:00 PM", extra = {}) => ({ group: g, date: D, startTime: start, endTime: end, location: "St. Paul's", maxSpots: 8, price: 50, trainer: "Joseph Owens", ...extra });
const slot = (start = "4:00 PM", end = "5:00 PM", extra = {}) => ({ id: "s", date: D, startTime: start, endTime: end, location: "St. Paul's", available: true, trainer: "Joseph Owens", ...extra });
let n = 0;
const reg = (type, start, end, extra = {}) => {
  const r = { id: `r${++n}`, type, status: "confirmed", created_at: new Date().toISOString(), booked_date: D, booked_start_time: start, booked_end_time: end, booked_trainer: "Joseph Owens", parent_name: `Parent ${n}`, kids: `Kid ${n}`, total_participants: 1, ...extra };
  db.registrations.push(r); return r;
};
const G = (trainer = "Joseph Owens") => ({ type: "weekly", date: D, startTime: "4:00 PM", endTime: "5:00 PM", trainer });
const PRV = (start = "4:00 PM", end = "5:00 PM") => ({ type: "private", date: D, startTime: start, endTime: end, trainer: "Joseph Owens" });
function reset(weekly = [group("HS Boys")], privateSlots = [slot()]) {
  db.registrations = []; db.paired_time_claims = []; db.paired_time_clash_alerts = []; texts.length = 0; n = 0; jitter = false;
  sheet.weekly = weekly; sheet.privateSlots = privateSlots;
}
const ok = null;

// ---- which rows are pairs -------------------------------------------------
test("pairs need all five to match; unavailable private slots don't pair", () => {
  const pairs = (w, p) => P.findPairedTimes(w, p).map((x) => `${x.startTime} ${x.groups.join("+")}`);
  assert.deepEqual(pairs([group("HS Boys")], [slot()]), ["4:00 PM HS Boys"]);
  assert.deepEqual(pairs([group("HS Boys", "4:00 PM", "5:30 PM")], [slot()]), [], "different end time");
  assert.deepEqual(pairs([group("HS Boys", "4:00 PM", "5:00 PM", { location: "Cherry Valley" })], [slot()]), [], "different location");
  assert.deepEqual(pairs([group("HS Boys", "4:00 PM", "5:00 PM", { trainer: "Artemios Gavalas" })], [slot()]), [], "different trainer");
  assert.deepEqual(pairs([group("HS Boys", "4:00 PM", "5:00 PM", { date: "January 9, 2099" })], [slot()]), [], "different date");
  assert.deepEqual(pairs([group("HS Boys")], [slot("4:00 PM", "5:00 PM", { available: false })]), [], "private marked unavailable");
  assert.deepEqual(pairs([group("HS Boys")], [slot("4:00 PM", "5:00 PM", { location: "st. paul's ", trainer: " joseph owens" })]), ["4:00 PM HS Boys"], "spacing and capitals don't matter");
  assert.deepEqual(pairs([group("HS Boys"), group("MS Boys"), group("HS Girls")], [slot()]), ["4:00 PM HS Boys+MS Boys+HS Girls"], "double/triple group is one side");
  assert.deepEqual(pairs([group("HS Boys", "4:00 PM", "5:00 PM", { trainer: "" })], [slot("4:00 PM", "5:00 PM", { trainer: "" })]), ["4:00 PM HS Boys"], "blank trainer = Artemios on both sheets");
});

test("which side a booking takes", () => {
  const [pair] = P.findPairedTimes([group("HS Boys")], [slot()]);
  assert.equal(P.sideOfBooking(pair, G()), "group");
  assert.equal(P.sideOfBooking(pair, G("Artemios Gavalas")), null, "another trainer's group at that time");
  assert.equal(P.sideOfBooking(pair, PRV()), "private");
  assert.equal(P.sideOfBooking(pair, PRV("3:00 PM", "5:00 PM")), "private", "a longer private covering the hour");
  assert.equal(P.sideOfBooking(pair, PRV("3:30 PM", "4:30 PM")), "private", "partial overlap");
  assert.equal(P.sideOfBooking(pair, PRV("3:00 PM", "4:00 PM")), null, "ends as the pair starts");
  assert.equal(P.sideOfBooking(pair, PRV("5:00 PM", "6:00 PM")), null, "starts as the pair ends");
  assert.equal(P.sideOfBooking(pair, { ...PRV(), type: "group-private" }), "private", "4+ kid private counts as private");
  assert.equal(P.sideOfBooking(pair, { ...G(), type: "camp" }), null);
});

// ---- the schedule the site shows --------------------------------------------
test("site: both open → both shown; private booked → groups gone; group booked → private gone", async () => {
  reset([group("HS Boys"), group("MS Boys"), group("Other", "6:00 PM", "7:00 PM")], [slot(), slot("5:00 PM", "6:00 PM")]);
  let v = await S.pairedScheduleFilter(sheet.weekly, sheet.privateSlots);
  assert.equal(v.weekly.length, 3); assert.equal(v.privateSlots.length, 2);
  const p = reg("private", "4:00 PM", "5:00 PM");
  v = await S.pairedScheduleFilter(sheet.weekly, sheet.privateSlots);
  assert.deepEqual(v.weekly.map((w) => w.group), ["Other"], "both paired groups hidden, unrelated group stays");
  assert.equal(v.privateSlots.length, 2, "private slots untouched (the booked one is hidden by the page as booked)");
  p.status = "cancelled";
  reg("weekly", "4:00 PM", "5:00 PM", { booked_group: "MS Boys" });
  v = await S.pairedScheduleFilter(sheet.weekly, sheet.privateSlots);
  assert.equal(v.weekly.length, 3, "groups back (private cancelled), still open for more players");
  assert.deepEqual(v.privateSlots.map((s) => s.startTime), ["5:00 PM"], "paired private hidden; the 5-6 slot stays");
});

test("site: someone paying holds the side; a checkout older than 35 minutes doesn't", async () => {
  reset();
  const r = reg("private", "4:00 PM", "5:00 PM", { status: "pending_payment" });
  assert.equal((await S.pairedScheduleFilter(sheet.weekly, sheet.privateSlots)).weekly.length, 0);
  r.created_at = new Date(Date.now() - 40 * 60000).toISOString();
  assert.equal((await S.pairedScheduleFilter(sheet.weekly, sheet.privateSlots)).weekly.length, 1);
});

// ---- the booking guard --------------------------------------------------------
test("guard: blocks the other side, allows the same side, ignores unpaired times", async () => {
  reset();
  reg("weekly", "4:00 PM", "5:00 PM");
  assert.notEqual(await S.guardPairedBooking([PRV()]), ok, "private blocked by a group player");
  assert.notEqual(await S.guardPairedBooking([PRV("3:00 PM", "5:00 PM")]), ok, "a longer private over the hour blocked too");
  assert.equal(await S.guardPairedBooking([PRV("2:00 PM", "3:00 PM")]), ok, "unpaired time");
  assert.equal(await S.guardPairedBooking([G()]), ok, "another group player");
  reset();
  reg("private", "4:00 PM", "5:00 PM");
  assert.notEqual(await S.guardPairedBooking([G()]), ok, "group blocked by a booked private");
  assert.equal(await S.guardPairedBooking([G("Artemios Gavalas")]), ok, "another trainer's group isn't on the pair");
});

test("guard: bookings from before this feature (no claim row) still block", async () => {
  reset();
  reg("weekly", "4:00 PM", "5:00 PM");
  assert.equal(db.paired_time_claims.length, 0);
  assert.notEqual(await S.guardPairedBooking([PRV()]), ok);
  assert.equal(db.paired_time_claims.length, 0, "its failed claim was released");
});

test("guard: other side reopens only once everyone on the taken side is gone", async () => {
  reset();
  const a = reg("weekly", "4:00 PM", "5:00 PM"), b = reg("weekly", "4:00 PM", "5:00 PM");
  assert.equal(await S.guardPairedBooking([G()]), ok); // a group claim now exists
  a.status = "cancelled";
  db.paired_time_claims[0].claimed_at = new Date(Date.now() - 5 * 60000).toISOString();
  assert.notEqual(await S.guardPairedBooking([PRV()]), ok, "one group player left");
  b.status = "cancelled";
  assert.equal(await S.guardPairedBooking([PRV()]), ok, "last group player gone: private takes over the claim");
  assert.equal(db.paired_time_claims[0].side, "private");
});

test("guard: a fresh claim (booking being written right now) blocks the other side", async () => {
  reset();
  assert.equal(await S.guardPairedBooking([G()]), ok);
  assert.notEqual(await S.guardPairedBooking([PRV()]), ok, "group claimed seconds ago, row not written yet");
});

test("guard: moving a booking never counts against itself", async () => {
  reset();
  const own = reg("private", "4:00 PM", "5:00 PM");
  // The only private on the pair is the one being moved: a group kid can't use that, but the private itself can
  // move to another window that still covers the pair (same side) without blocking itself.
  assert.equal(await S.guardPairedBooking([PRV("4:00 PM", "5:00 PM")], { excludeRegistrationId: own.id }), ok);
  reset();
  reg("weekly", "4:00 PM", "5:00 PM");
  const p = reg("private", "2:00 PM", "3:00 PM");
  assert.notEqual(await S.guardPairedBooking([PRV("3:30 PM", "4:30 PM")], { excludeRegistrationId: p.id }), ok, "reschedule onto the taken pair");
  assert.equal(await S.guardPairedBooking([PRV("1:00 PM", "2:00 PM")], { excludeRegistrationId: p.id }), ok, "reschedule elsewhere");
});

test("guard: one request with both sides of a pair is refused; a refused request leaves no claims", async () => {
  reset([group("HS Boys"), group("Late", "6:00 PM", "7:00 PM")], [slot(), slot("6:00 PM", "7:00 PM")]);
  assert.notEqual(await S.guardPairedBooking([G(), PRV()]), ok);
  reg("private", "6:00 PM", "7:00 PM");
  const late = { type: "weekly", date: D, startTime: "6:00 PM", endTime: "7:00 PM", trainer: "Joseph Owens" };
  assert.notEqual(await S.guardPairedBooking([G(), late]), ok, "second session's pair is taken");
  assert.equal(db.paired_time_claims.length, 0, "the first session's claim was released");
});

test("guard: admin gets a plain reason, clients the usual 'may have just been booked'", async () => {
  reset();
  reg("private", "4:00 PM", "5:00 PM");
  assert.match(await S.guardPairedBooking([G()], { admin: true }), /paired time and its private is already booked/);
  assert.match(await S.guardPairedBooking([G()]), /may have just been booked/);
});

test("guard: can't read bookings → throws (callers refuse the booking)", async () => {
  reset();
  const orig = query;
  db.registrations = null; // makes the read blow up
  await assert.rejects(S.guardPairedBooking([PRV()]));
  db.registrations = [];
  void orig;
});

test("race: a private and a group booked at the same instant — exactly one wins (500 runs, random timing)", async () => {
  let privateWins = 0, groupWins = 0;
  for (let i = 0; i < 500; i++) {
    reset(); jitter = true;
    // Each request: guard, then (if allowed) write its booking row, like the routes do.
    const book = async (b, type) => {
      const block = await S.guardPairedBooking([b]).catch(() => "error");
      if (block) return false;
      await pause(); // the route does other work, then writes the row
      reg(type, b.startTime, b.endTime);
      return true;
    };
    const extraGroup = Math.random() < 0.5;
    const results = await Promise.all([book(PRV(), "private"), book(G(), "weekly"), ...(extraGroup ? [book(G(), "weekly")] : [])]);
    const p = results[0], g = results.slice(1).some(Boolean);
    assert.ok(!(p && g), `run ${i}: both sides booked`);
    assert.ok(p || g, `run ${i}: nobody got it`);
    if (p) privateWins++; else groupWins++;
  }
  console.log(`      private won ${privateWins}, group won ${groupWins}`);
});

test("race: private vs group while a stale claim is being taken over (300 runs)", async () => {
  for (let i = 0; i < 300; i++) {
    reset();
    const old = reg("weekly", "4:00 PM", "5:00 PM");
    await S.guardPairedBooking([G()]);
    old.status = "cancelled";
    db.paired_time_claims[0].claimed_at = new Date(Date.now() - 5 * 60000).toISOString();
    jitter = true;
    const book = async (b, type) => { const block = await S.guardPairedBooking([b]).catch(() => "error"); if (block) return false; await pause(); reg(type, b.startTime, b.endTime); return true; };
    const [p, g] = await Promise.all([book(PRV(), "private"), book(G(), "weekly")]);
    assert.ok(!(p && g), `run ${i}: both sides booked`);
  }
});

test("race: same, with an old private claim being taken over (300 runs)", async () => {
  for (let i = 0; i < 300; i++) {
    reset();
    const old = reg("private", "4:00 PM", "5:00 PM");
    await S.guardPairedBooking([PRV()]);
    old.status = "cancelled";
    db.paired_time_claims[0].claimed_at = new Date(Date.now() - 5 * 60000).toISOString();
    jitter = true;
    const book = async (b, type) => { const block = await S.guardPairedBooking([b]).catch(() => "error"); if (block) return false; await pause(); reg(type, b.startTime, b.endTime); return true; };
    const [p, g1, g2] = await Promise.all([book(PRV(), "private"), book(G(), "weekly"), book(G(), "weekly")]);
    assert.ok(!(p && (g1 || g2)), `run ${i}: both sides booked`);
  }
});

// ---- clash texts ---------------------------------------------------------------
test("clash: one text, nothing changed; again only after it clears and comes back", async () => {
  reset();
  reg("private", "4:00 PM", "5:00 PM", { kids: "Jake R." });
  const g = reg("weekly", "4:00 PM", "5:00 PM", { kids: "Ava, Ben", total_participants: 2 });
  const before = JSON.stringify(db.registrations);
  assert.deepEqual(await S.checkPairedTimeClashes(), { clashes: 1, texted: 1 });
  assert.match(texts[0], /Paired time clash: January 8, 2099, 4:00 PM-5:00 PM, .*St\. Paul's\. The private \(Jake R\.\) and the group \(2 players: Ava, Ben\) are both booked/);
  assert.match(texts[0], /Nothing was cancelled or changed/);
  assert.equal(JSON.stringify(db.registrations), before, "no booking touched");
  assert.deepEqual(await S.checkPairedTimeClashes(), { clashes: 1, texted: 0 }, "no repeat text");
  g.status = "cancelled";
  await S.checkPairedTimeClashes();
  assert.equal(db.paired_time_clash_alerts.length, 0, "cleared");
  g.status = "confirmed";
  assert.deepEqual(await S.checkPairedTimeClashes(), { clashes: 1, texted: 1 }, "comes back → texts again");
});

test("clash: two syncs at once send one text", async () => {
  reset();
  reg("private", "4:00 PM", "5:00 PM"); reg("weekly", "4:00 PM", "5:00 PM");
  jitter = true;
  await Promise.all([S.checkPairedTimeClashes(), S.checkPairedTimeClashes(), S.checkPairedTimeClashes()]);
  assert.equal(texts.length, 1);
});

test("clash: past pairs are ignored", async () => {
  reset([group("HS Boys", "4:00 PM", "5:00 PM", { date: "January 8, 2020" })], [slot("4:00 PM", "5:00 PM", { date: "January 8, 2020" })]);
  db.registrations.push({ id: "x", type: "private", status: "confirmed", booked_date: "January 8, 2020", booked_start_time: "4:00 PM", booked_end_time: "5:00 PM", booked_trainer: "Joseph Owens" });
  db.registrations.push({ id: "y", type: "weekly", status: "confirmed", booked_date: "January 8, 2020", booked_start_time: "4:00 PM", booked_end_time: "5:00 PM", booked_trainer: "Joseph Owens" });
  assert.deepEqual(await S.checkPairedTimeClashes(), { clashes: 0, texted: 0 });
});

// ---- reminders / blasts / calendar ---------------------------------------------
test("reminder emails and blasts skip a group whose private is booked; calendar keeps it unless it's empty", async () => {
  reset([group("HS Boys"), group("Other", "6:00 PM", "7:00 PM")], [slot()]);
  reg("private", "4:00 PM", "5:00 PM");
  assert.deepEqual((await S.groupsStillOffered(sheet.weekly, "announce")).map((w) => w.group), ["Other"]);
  assert.deepEqual((await S.groupsStillOffered(sheet.weekly, "calendar")).map((w) => w.group), ["Other"], "empty group, private booked: no event");
  reg("weekly", "4:00 PM", "5:00 PM"); // clash: the group has a player
  assert.deepEqual((await S.groupsStillOffered(sheet.weekly, "calendar")).map((w) => w.group), ["HS Boys", "Other"], "group with a player keeps its event");
  db.registrations = null;
  assert.deepEqual((await S.groupsStillOffered(sheet.weekly, "announce")).map((w) => w.group), ["Other"], "can't read bookings: don't advertise paired groups");
  assert.equal((await S.groupsStillOffered(sheet.weekly, "calendar")).length, 2, "can't read bookings: calendar unchanged");
  db.registrations = [];
});

test("admin cards: Paired tag", () => {
  const pairs = P.findPairedTimes([group("HS Boys")], [slot()]);
  const card = (type, start, end, trainer = "Joseph Owens") => P.isOnPairedTime(pairs, { type, date: D, startTime: start, endTime: end, trainer });
  assert.equal(card("weekly", "4:00 PM", "5:00 PM"), true);
  assert.equal(card("private", "4:00 PM", "5:00 PM"), true);
  assert.equal(card("weekly", "6:00 PM", "7:00 PM"), false);
  assert.equal(card("camp", "4:00 PM", "5:00 PM"), false);
});

test("admin Past: counts sessions that happened (confirmed or no-show), not cancelled ones", async () => {
  const PD = "January 8, 2020";
  reset([group("HS Boys", "4:00 PM", "5:00 PM", { date: PD })], [slot("4:00 PM", "5:00 PM", { date: PD })]);
  const pairs = P.findPairedTimes(sheet.weekly, sheet.privateSlots);
  assert.equal(S.isUpcomingPair(pairs[0]), false);
  const add = (type, status) => db.registrations.push({ id: `p${db.registrations.length}`, type, status, booked_date: PD, booked_start_time: "4:00 PM", booked_end_time: "5:00 PM", booked_trainer: "Joseph Owens", total_participants: 1 });
  assert.equal((await S.getPairStates(pairs, { past: true }))[0].status, "open");
  add("private", "cancelled");
  assert.equal((await S.getPairStates(pairs, { past: true }))[0].status, "open", "cancelled private didn't take it");
  add("weekly", "no_show");
  assert.equal((await S.getPairStates(pairs, { past: true }))[0].status, "group", "a no-show still took the time");
  add("private", "pending_payment");
  assert.equal((await S.getPairStates(pairs, { past: true }))[0].status, "group", "an unpaid checkout never happened");
});
