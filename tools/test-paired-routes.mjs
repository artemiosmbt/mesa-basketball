/**
 * Paired times through the REAL booking routes: /api/register (group, private,
 * multi-date private), /api/booking/[token] (client reschedule + cancel),
 * /api/admin/reschedule, /api/schedule. The routes, pricing, sheet reader and
 * pairing code all run unchanged; only the outside world is fake: the database
 * (an in-memory Supabase that behaves like PostgREST, unique keys included),
 * Stripe, Resend, Twilio and Google Sheets (CSV text served to fetch).
 * Nothing real is touched.
 *
 *   npx tsx --test --experimental-test-module-mocks tools/test-paired-routes.mjs
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// ============ fake database =================================================
const UNIQUE = {
  paired_time_claims: [["pair_key"]],
  paired_time_clash_alerts: [["pair_key"]],
  registrations: [["manage_token"]],
  referral_credit_awards: [["referrer_email", "referred_email"]],
};
// Column defaults the real tables fill in themselves.
const DEFAULTS = { registrations: () => ({ manage_token: randomUUID(), status: "confirmed" }) };
let tables = {};
let jitter = false;
const pause = () => new Promise((r) => (jitter ? setTimeout(r, Math.random() * 3) : setImmediate(r)));
const T = (name) => (tables[name] ||= []);

function cmp(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return a === b ? 0 : NaN;
  const na = Number(a), nb = Number(b);
  if (a !== "" && b !== "" && !isNaN(na) && !isNaN(nb) && typeof a !== "boolean") return na - nb;
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}
function lit(v) { return v === "null" ? null : v === "true" ? true : v === "false" ? false : v; }
function cond(col, op, val) {
  switch (op) {
    case "eq": if (val === undefined) throw new Error(`fake db: eq(${col}, undefined)`); return (r) => cmp(r[col], val) === 0 || (typeof val === "boolean" && r[col] === val);
    case "neq": return (r) => !(cmp(r[col], val) === 0);
    case "gt": return (r) => cmp(r[col], val) > 0;
    case "gte": return (r) => cmp(r[col], val) >= 0;
    case "lt": return (r) => cmp(r[col], val) < 0;
    case "lte": return (r) => cmp(r[col], val) <= 0;
    case "is": return (r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val);
    case "in": return (r) => val.some((v) => cmp(r[col], v) === 0);
    case "ilike": { const re = new RegExp("^" + String(val).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*") + "$", "i"); return (r) => re.test(String(r[col] ?? "")); }
    default: throw new Error(`fake db: op ${op}`);
  }
}
function splitTop(s) {
  const out = []; let depth = 0, cur = "";
  for (const ch of s) { if (ch === "(") depth++; if (ch === ")") depth--; if (ch === "," && depth === 0) { out.push(cur); cur = ""; } else cur += ch; }
  if (cur) out.push(cur); return out;
}
function parseOr(s) {
  const parts = splitTop(s).map((p) => {
    p = p.trim();
    if (p.startsWith("and(")) { const inner = parseAnd(p.slice(4, -1)); return inner; }
    const m = p.match(/^([a-z_]+)\.(not\.)?([a-z]+)\.(.*)$/);
    if (!m) throw new Error(`fake db: or ${p}`);
    let val = m[4];
    val = m[3] === "in" ? val.replace(/^\(|\)$/g, "").split(",").map(lit) : lit(val);
    const c = cond(m[1], m[3], val);
    return m[2] ? (r) => !c(r) : c;
  });
  return (r) => parts.some((f) => f(r));
}
function parseAnd(s) { const fs = splitTop(s).map((p) => parseOr(p)); return (r) => fs.every((f) => f(r)); }

function query(name) {
  const filters = [];
  let op = "select", payload = null, opts = {}, single = 0, ret = false, count = false, head = false, orderBy = [], lim = null, rng = null, onConflict = null;
  const q = {
    select(_c, o = {}) { if (op !== "select") ret = true; count = !!o.count; head = !!o.head; return q; },
    insert(v) { op = "insert"; payload = v; return q; },
    upsert(v, o = {}) { op = "upsert"; payload = v; onConflict = o.onConflict; return q; },
    update(v) { op = "update"; payload = v; return q; },
    delete() { op = "delete"; return q; },
    eq(c, v) { filters.push(cond(c, "eq", v)); return q; },
    neq(c, v) { filters.push(cond(c, "neq", v)); return q; },
    gt(c, v) { filters.push(cond(c, "gt", v)); return q; },
    gte(c, v) { filters.push(cond(c, "gte", v)); return q; },
    lt(c, v) { filters.push(cond(c, "lt", v)); return q; },
    lte(c, v) { filters.push(cond(c, "lte", v)); return q; },
    in(c, v) { filters.push(cond(c, "in", v)); return q; },
    is(c, v) { filters.push(cond(c, "is", v)); return q; },
    ilike(c, v) { filters.push(cond(c, "ilike", v)); return q; },
    not(c, o, v) { const f = cond(c, o, v); filters.push((r) => !f(r)); return q; },
    or(s) { filters.push(parseOr(s)); return q; },
    match(o) { for (const [k, v] of Object.entries(o)) filters.push(cond(k, "eq", v)); return q; },
    order(c, o = {}) { orderBy.push([c, o.ascending !== false]); return q; },
    limit(n) { lim = n; return q; },
    range(a, b) { rng = [a, b]; return q; },
    single() { single = 1; return q; },
    maybeSingle() { single = 2; return q; },
    then(res, rej) { return run().then(res, rej); },
  };
  const match = (r) => filters.every((f) => f(r));
  function violates(row, skip) {
    for (const cols of UNIQUE[name] || []) {
      if (cols.some((c) => row[c] === null || row[c] === undefined)) continue;
      if (T(name).some((o) => o !== skip && cols.every((c) => o[c] === row[c]))) return true;
    }
    return false;
  }
  async function run() {
    await pause();
    let data = null, error = null, cnt = null;
    if (op === "insert" || op === "upsert") {
      const rows = (Array.isArray(payload) ? payload : [payload]).map((v) => ({ id: randomUUID(), created_at: new Date().toISOString(), ...(DEFAULTS[name]?.() || {}), ...structuredClone(v) }));
      const done = [];
      for (const row of rows) {
        if (op === "upsert" && onConflict) {
          const cols = onConflict.split(",");
          const ex = T(name).find((o) => cols.every((c) => o[c] === row[c]));
          if (ex) { const { id, created_at, ...rest } = row; void id; void created_at; Object.assign(ex, rest); done.push(ex); continue; }
        }
        if (violates(row)) { error = { code: "23505", message: `duplicate key value violates unique constraint on ${name}` }; break; }
        T(name).push(row); done.push(row);
      }
      data = error ? null : done.map((r) => ({ ...r }));
    } else if (op === "update") {
      const hit = T(name).filter(match);
      for (const r of hit) { const next = { ...r, ...structuredClone(payload) }; if (violates(next, r)) { error = { code: "23505", message: "duplicate" }; break; } Object.assign(r, structuredClone(payload)); }
      data = error ? null : hit.map((r) => ({ ...r }));
    } else if (op === "delete") {
      const hit = new Set(T(name).filter(match)); tables[name] = T(name).filter((r) => !hit.has(r)); data = [...hit];
    } else {
      let rows = T(name).filter(match).map((r) => ({ ...r }));
      for (const [c, asc] of [...orderBy].reverse()) rows.sort((a, b) => (asc ? 1 : -1) * ((cmp(a[c], b[c]) || 0)));
      cnt = rows.length;
      if (rng) rows = rows.slice(rng[0], rng[1] + 1);
      if (lim !== null) rows = rows.slice(0, lim);
      data = head ? null : rows;
    }
    if (single && !error && op !== "delete") {
      const arr = Array.isArray(data) ? data : [];
      if (arr.length === 1) data = arr[0];
      else if (single === 2 && arr.length === 0) data = null;
      else { error = { code: "PGRST116", message: `expected one row, got ${arr.length}` }; data = null; }
    }
    if (op !== "select" && !ret && !single) data = null;
    await pause();
    return { data, error, count: count ? cnt : null, status: error ? 400 : 200 };
  }
  return q;
}
const ADMIN_TOKEN = "admin-token";
const TOKENS = { [ADMIN_TOKEN]: "artemios@mesabasketballtraining.com", "joe-token": "giftedtraining24@gmail.com", "zain-token": "786develops@gmail.com", "elevated-token": "ckaterinakis@hchc.edu" };
const fakeClient = {
  from: query,
  auth: { getUser: async (tok) => ({ data: { user: TOKENS[tok] ? { id: `u-${tok}`, email: TOKENS[tok] } : null }, error: TOKENS[tok] ? null : { message: "bad token" } }) },
  rpc: async (fn) => { throw new Error(`fake db: rpc ${fn}`); },
};
mock.module("@supabase/supabase-js", { exports: { createClient: () => fakeClient } });

// ============ fake Stripe / Resend / Twilio ===================================
const calls = { stripe: [], emails: [], sms: [] };
function recorder(path = []) {
  return new Proxy(function () {}, {
    get(_t, k) { if (k === "then") return undefined; return recorder([...path, String(k)]); },
    apply(_t, _this, args) {
      const name = path.join(".");
      calls.stripe.push({ name, args });
      const id = `fake_${name.replace(/\W/g, "_")}_${calls.stripe.length}`;
      return Promise.resolve({ id, url: `https://checkout.stripe.test/${id}`, status: "open", payment_status: "unpaid", data: [], amount: 0, client_secret: "x" });
    },
  });
}
class FakeStripe { constructor() { return recorder(); } }
mock.module("stripe", { defaultExport: FakeStripe });
class FakeResend { constructor() { this.emails = { send: async (m) => { calls.emails.push(m); return { data: { id: "e" }, error: null }; } }; } }
mock.module("resend", { exports: { Resend: FakeResend } });
const twilio = () => ({ messages: { create: async (m) => { calls.sms.push(m); return { sid: "s" }; } } });
mock.module("twilio", { defaultExport: twilio });

// ============ sheets served to fetch ============================================
const sheet = { weekly: [], private: [] };
const csvRow = (cells) => cells.map((c) => (String(c).includes(",") ? `"${c}"` : c)).join(",");
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u === "https://sheets.test/weekly") return new Response(["Group,Date,Start Time,End Time,Location,Max Spots,Price,Day,Trainer", ...sheet.weekly.map((w) => csvRow([w.group, w.date, w.start, w.end, w.location, w.max ?? 8, w.price ?? 50, "Day", w.trainer]))].join("\n"));
  if (u === "https://sheets.test/private") return new Response(["Date,Start Time,End Time,Location,Available,Day of Week,Trainer", ...sheet.private.map((p) => csvRow([p.date, p.start, p.end, p.location, p.available === false ? "FALSE" : "TRUE", "Day", p.trainer]))].join("\n"));
  if (u === "https://sheets.test/camps") return new Response("Name of Camp,Start Date\n");
  calls.stripe.push({ name: `fetch ${u}` });
  return new Response("{}", { status: 200 });
};
void realFetch;

Object.assign(process.env, {
  NEXT_PUBLIC_SUPABASE_URL: "https://db.test", SUPABASE_SERVICE_ROLE_KEY: "fake", NEXT_PUBLIC_SUPABASE_ANON_KEY: "fake",
  STRIPE_SECRET_KEY: "sk_test_fake", RESEND_API_KEY: "re_fake", TWILIO_ACCOUNT_SID: "AC", TWILIO_AUTH_TOKEN: "x", TWILIO_PHONE_NUMBER: "+15550000000", ADMIN_PHONE_NUMBER: "+15551111111",
  SHEET_CSV_WEEKLY_SCHEDULE: "https://sheets.test/weekly", SHEET_CSV_PRIVATE_SLOTS: "https://sheets.test/private", SHEET_CSV_CAMPS: "https://sheets.test/camps",
  NEXT_PUBLIC_SITE_URL: "https://site.test",
});

const { NextRequest } = await import("next/server");
const register = await import("../src/app/api/register/route.ts");
const booking = await import("../src/app/api/booking/[token]/route.ts");
const adminResched = await import("../src/app/api/admin/reschedule/route.ts");
const schedule = await import("../src/app/api/schedule/route.ts");
const adminData = await import("../src/app/api/admin/data/route.ts");

// ============ helpers ============================================================
const day = (n) => new Date(Date.now() + n * 864e5).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/New_York" });
const D = day(20);
const JOE = "Joseph Owens", LOC = "St. Paul's";
let ipN = 0;
function req(url, method, body, headers = {}) {
  return new NextRequest(`https://site.test${url}`, { method, body: body ? JSON.stringify(body) : undefined, headers: { "content-type": "application/json", "x-forwarded-for": `10.0.0.${++ipN % 250}`, ...headers } });
}
async function call(fn, r, params) { const res = await fn(r, params ? { params: Promise.resolve(params) } : undefined); return { status: res.status, body: await res.json() }; }
function reset({ weekly, priv } = {}) {
  tables = {}; jitter = false; calls.stripe.length = 0; calls.emails.length = 0; calls.sms.length = 0;
  sheet.weekly = weekly ?? [{ group: "HS Boys", date: D, start: "4:00 PM", end: "5:00 PM", location: LOC, trainer: JOE }, { group: "Other Group", date: D, start: "6:00 PM", end: "7:00 PM", location: LOC, trainer: JOE }];
  sheet.private = priv ?? [{ date: D, start: "3:00 PM", end: "4:00 PM", location: LOC, trainer: JOE }, { date: D, start: "4:00 PM", end: "5:00 PM", location: LOC, trainer: JOE }, { date: D, start: "5:00 PM", end: "6:00 PM", location: LOC, trainer: JOE }];
}
let who = 0;
const person = () => { who++; return { parentName: `Parent ${who}`, email: `p${who}@example.com`, phone: `55500${String(1000 + who).slice(-4)}`, kids: `Kid ${who} (Grade: 10)`, smsConsent: false }; };
const bookGroup = (group = "HS Boys", start = "4:00 PM", end = "5:00 PM") => call(register.POST, req("/api/register", "POST", {
  ...person(), type: "weekly", sessionDetails: `${group} — ${D}`, totalParticipants: 1,
  weeklySessions: [{ group, date: D, startTime: start, endTime: end, location: LOC, maxSpots: 8, price: 50, trainer: JOE }],
}));
const bookPrivate = (start = "4:00 PM", end = "5:00 PM") => call(register.POST, req("/api/register", "POST", {
  ...person(), type: "private", sessionDetails: `Private — ${D}`, totalParticipants: 1,
  bookedDate: D, bookedStartTime: start, bookedEndTime: end, bookedLocation: LOC, bookedTrainer: JOE,
}));
const bookPrivateMulti = (sessions) => call(register.POST, req("/api/register", "POST", {
  ...person(), type: "private", sessionDetails: `Private — ${D}`, totalParticipants: 1,
  privateSessions: sessions.map(([date, start, end]) => ({ date, startTime: start, endTime: end, location: LOC, trainer: JOE })),
}));
const regs = (f = () => true) => T("registrations").filter(f);
const live = (type) => regs((r) => r.type === type && (r.status === "confirmed" || r.status === "pending_payment"));
const confirmAll = () => regs().forEach((r) => { if (r.status === "pending_payment") { r.status = "confirmed"; r.stripe_payment_intent_id = `pi_${r.id}`; } });
const checkouts = () => calls.stripe.filter((c) => c.name === "checkout.sessions.create").length;
async function shown() {
  const r = await call(schedule.GET, req("/api/schedule", "GET"));
  assert.equal(r.body.demo, undefined, "schedule fell back to demo data");
  return { groups: r.body.weeklySchedule.filter((w) => w.date === D).map((w) => `${w.group}@${w.startTime}`), privates: r.body.privateSlots.filter((p) => p.date === D).map((p) => p.startTime) };
}

// ============ tests ==================================================================
test("sanity: a normal group and a normal private book through the real route", async () => {
  reset();
  const g = await bookGroup("Other Group", "6:00 PM", "7:00 PM");
  assert.equal(g.status, 200, JSON.stringify(g.body));
  assert.ok(g.body.checkoutUrl, "sent to Stripe");
  const p = await bookPrivate("3:00 PM", "4:00 PM");
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(live("weekly").length, 1); assert.equal(live("private").length, 1);
});

test("schedule: both sides shown while open", async () => {
  reset();
  assert.deepEqual(await shown(), { groups: ["HS Boys@4:00 PM", "Other Group@6:00 PM"], privates: ["3:00 PM", "4:00 PM", "5:00 PM"] });
});

test("private books first → group hidden and refused (still in checkout, and once paid)", async () => {
  reset();
  assert.equal((await bookPrivate()).status, 200);
  assert.deepEqual((await shown()).groups, ["Other Group@6:00 PM"], "hidden while the private is paying");
  const before = checkouts();
  const g = await bookGroup();
  assert.equal(g.status, 400); assert.match(g.body.error, /may have just been booked/);
  assert.equal(checkouts(), before, "no Stripe checkout for the refused group");
  assert.equal(live("weekly").length, 0, "no row written");
  confirmAll();
  assert.equal((await bookGroup()).status, 400, "still refused once paid");
  assert.equal((await bookGroup("Other Group", "6:00 PM", "7:00 PM")).status, 200, "other groups unaffected");
});

test("group books first → private hidden and refused; more group players still welcome", async () => {
  reset();
  assert.equal((await bookGroup()).status, 200);
  confirmAll();
  assert.deepEqual((await shown()).privates, ["3:00 PM", "5:00 PM"]);
  const p = await bookPrivate();
  assert.equal(p.status, 400);
  assert.equal((await bookPrivate("3:00 PM", "5:00 PM")).status, 400, "longer private over the hour refused");
  assert.equal((await bookPrivate("3:00 PM", "4:00 PM")).status, 200, "the hour before is fine");
  assert.equal((await bookGroup()).status, 200, "second group player");
  assert.equal(live("weekly").length, 2);
});

test("multi-date private: one date on a taken pair → whole request refused, nothing written", async () => {
  reset({ priv: [{ date: D, start: "4:00 PM", end: "5:00 PM", location: LOC, trainer: JOE }, { date: day(27), start: "4:00 PM", end: "5:00 PM", location: LOC, trainer: JOE }] });
  assert.equal((await bookGroup()).status, 200);
  const r = await bookPrivateMulti([[day(27), "4:00 PM", "5:00 PM"], [D, "4:00 PM", "5:00 PM"]]);
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(live("private").length, 0);
  assert.equal(T("paired_time_claims").length, 1, "only the group's claim remains");
});

test("backing out of Stripe frees the side (after the 2-minute claim)", async () => {
  reset();
  assert.equal((await bookPrivate()).status, 200);
  regs().forEach((r) => { r.status = "payment_abandoned"; });
  assert.deepEqual((await shown()).groups, ["HS Boys@4:00 PM", "Other Group@6:00 PM"], "group back on the page at once");
  T("paired_time_claims").forEach((c) => { c.claimed_at = new Date(Date.now() - 3 * 60000).toISOString(); });
  assert.equal((await bookGroup()).status, 200, "group can book once the claim is old");
});

test("private cancelled by the client → group reappears and can be booked", async () => {
  reset();
  assert.equal((await bookPrivate()).status, 200); confirmAll();
  const tok = regs()[0].manage_token;
  const c = await call(booking.DELETE, req(`/api/booking/${tok}`, "DELETE", {}), { token: tok });
  assert.ok(c.status < 300, `cancel: ${JSON.stringify(c.body)}`);
  assert.equal(regs()[0].status, "cancelled");
  assert.deepEqual((await shown()).groups, ["HS Boys@4:00 PM", "Other Group@6:00 PM"]);
  T("paired_time_claims").forEach((x) => { x.claimed_at = new Date(Date.now() - 3 * 60000).toISOString(); });
  assert.equal((await bookGroup()).status, 200);
});

test("client reschedule: a private can't move onto a pair whose group has a player", async () => {
  reset();
  assert.equal((await bookGroup()).status, 200);
  assert.equal((await bookPrivate("5:00 PM", "6:00 PM")).status, 200);
  confirmAll();
  const p = live("private")[0];
  const r = await call(booking.PUT, req(`/api/booking/${p.manage_token}`, "PUT", { bookedDate: D, bookedStartTime: "4:00 PM", bookedEndTime: "5:00 PM", bookedLocation: LOC, bookedTrainer: JOE, sessionType: "private" }), { token: p.manage_token });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(p.status, "confirmed"); assert.equal(p.booked_start_time, "5:00 PM", "untouched");
  assert.equal(live("private").length, 1, "no replacement row");
});

test("client reschedule: a group player can't move onto a group whose private is booked; moving off the pair reopens it", async () => {
  reset();
  assert.equal((await bookGroup("Other Group", "6:00 PM", "7:00 PM")).status, 200);
  assert.equal((await bookPrivate()).status, 200);
  confirmAll();
  const g = live("weekly")[0];
  const move = (group, start, end) => call(booking.PUT, req(`/api/booking/${g.manage_token}`, "PUT", { bookedDate: D, bookedStartTime: start, bookedEndTime: end, bookedLocation: LOC, sessionType: "weekly", sessionGroup: group }), { token: g.manage_token });
  const r = await move("HS Boys", "4:00 PM", "5:00 PM");
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(g.status, "confirmed");
  // The private moves away (client reschedule to 3-4) → the group reopens and the move goes through.
  const p = live("private")[0];
  const pm = await call(booking.PUT, req(`/api/booking/${p.manage_token}`, "PUT", { bookedDate: D, bookedStartTime: "3:00 PM", bookedEndTime: "4:00 PM", bookedLocation: LOC, bookedTrainer: JOE, sessionType: "private" }), { token: p.manage_token });
  assert.ok(pm.status < 300, `private move: ${JSON.stringify(pm.body)}`);
  assert.deepEqual((await shown()).groups, ["HS Boys@4:00 PM", "Other Group@6:00 PM"]);
  T("paired_time_claims").forEach((x) => { x.claimed_at = new Date(Date.now() - 3 * 60000).toISOString(); });
  const ok = await move("HS Boys", "4:00 PM", "5:00 PM");
  assert.ok(ok.status < 300, `group move: ${JSON.stringify(ok.body)}`);
});

test("client: editing kids on a booking that stays on its pair isn't blocked by itself", async () => {
  reset();
  assert.equal((await bookPrivate()).status, 200); confirmAll();
  const p = live("private")[0];
  const r = await call(booking.PUT, req(`/api/booking/${p.manage_token}`, "PUT", { bookedDate: D, bookedStartTime: "4:00 PM", bookedEndTime: "5:00 PM", bookedLocation: LOC, bookedTrainer: JOE, sessionType: "private", kids: "Kid A (Grade: 10)" }), { token: p.manage_token });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  assert.equal(live("private").length, 1);
});

test("admin reschedule: refused onto a taken pair with a plain reason, nothing changed, booking not left locked", async () => {
  reset();
  assert.equal((await bookGroup()).status, 200);
  assert.equal((await bookPrivate("5:00 PM", "6:00 PM")).status, 200);
  confirmAll();
  const p = live("private")[0];
  const r = await call(adminResched.POST, req("/api/admin/reschedule", "POST", { id: p.id, bookedDate: D, bookedStartTime: "4:00 PM", bookedEndTime: "5:00 PM", bookedLocation: LOC, bookedTrainer: JOE }, { authorization: `Bearer ${ADMIN_TOKEN}` }));
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.match(r.body.error, /paired time and its group is already booked/);
  assert.equal(p.booked_start_time, "5:00 PM");
  assert.equal(p.admin_action_claim_token ?? null, null, "row lock released");
  assert.equal(calls.stripe.filter((c) => /paymentIntents|refunds/.test(c.name)).length, 0, "no charge or refund");
});

test("admin reschedule: a group player onto the paired group when the private is booked → refused; elsewhere → fine", async () => {
  reset();
  assert.equal((await bookGroup("Other Group", "6:00 PM", "7:00 PM")).status, 200);
  assert.equal((await bookPrivate()).status, 200);
  confirmAll();
  const g = live("weekly")[0];
  const go = (start, end, group) => call(adminResched.POST, req("/api/admin/reschedule", "POST", { id: g.id, bookedDate: D, bookedStartTime: start, bookedEndTime: end, bookedLocation: LOC, bookedGroup: group, bookedTrainer: JOE, sessionLabelPrefix: group }, { authorization: `Bearer ${ADMIN_TOKEN}` }));
  const r = await go("4:00 PM", "5:00 PM", "HS Boys");
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.match(r.body.error, /private is already booked/);
  assert.equal(g.booked_start_time, "6:00 PM");
  assert.equal(g.admin_action_claim_token ?? null, null);
  // Admin moves the private off the pair → the group side opens → the same move now works.
  const p = live("private")[0];
  const pm = await call(adminResched.POST, req("/api/admin/reschedule", "POST", { id: p.id, bookedDate: D, bookedStartTime: "3:00 PM", bookedEndTime: "4:00 PM", bookedLocation: LOC, bookedTrainer: JOE }, { authorization: `Bearer ${ADMIN_TOKEN}` }));
  assert.ok(pm.status < 300, `private moved: ${JSON.stringify(pm.body)}`);
  assert.equal(p.booked_start_time, "3:00 PM");
  T("paired_time_claims").forEach((x) => { x.claimed_at = new Date(Date.now() - 3 * 60000).toISOString(); });
  const ok = await go("4:00 PM", "5:00 PM", "HS Boys");
  assert.ok(ok.status < 300, `group move: ${JSON.stringify(ok.body)}`);
  assert.equal(g.booked_start_time, "4:00 PM");
  assert.deepEqual((await shown()).privates, ["3:00 PM", "5:00 PM"], "4-5 private hidden (group has a player); 3-4 listed (the page marks it booked, as always)");
});

test("race through the real routes: private and group requested at the same instant, 60 runs → never both", async () => {
  let p = 0, g = 0;
  for (let i = 0; i < 60; i++) {
    reset(); jitter = true;
    const [a, b, c] = await Promise.all([bookPrivate(), bookGroup(), bookGroup()]);
    const priv = a.status === 200, grp = b.status === 200 || c.status === 200;
    assert.ok(!(priv && grp), `run ${i}: both sides booked`);
    assert.ok(priv || grp, `run ${i}: nobody booked (${a.body.error} / ${b.body.error})`);
    assert.equal(live("private").length + (grp ? 0 : 0), priv ? 1 : 0);
    if (priv) { p++; assert.equal(live("weekly").length, 0, `run ${i}: refused group left a row`); } else g++;
  }
  console.log(`      private won ${p}, group won ${g}`);
});

test("unpaired times behave exactly as before (no claims, no extra checks)", async () => {
  reset({ priv: [{ date: D, start: "1:00 PM", end: "2:00 PM", location: LOC, trainer: JOE }] });
  assert.equal((await bookGroup()).status, 200);
  assert.equal((await bookPrivate("1:00 PM", "2:00 PM")).status, 200);
  assert.equal(T("paired_time_claims").length, 0);
});

test("Paired Times tab: owner sees every trainer's pairs, a trainer only their own, the elevated account none", async () => {
  reset({
    weekly: [{ group: "HS Boys", date: D, start: "4:00 PM", end: "5:00 PM", location: LOC, trainer: JOE }, { group: "MS Girls", date: D, start: "4:00 PM", end: "5:00 PM", location: "Cherry Valley", trainer: "Zain Amjad" }],
    priv: [{ date: D, start: "4:00 PM", end: "5:00 PM", location: LOC, trainer: JOE }, { date: D, start: "4:00 PM", end: "5:00 PM", location: "Cherry Valley", trainer: "Zain Amjad" }],
  });
  const view = (tok) => call(adminData.GET, req("/api/admin/data?view=paired", "GET", undefined, { authorization: `Bearer ${tok}` }));
  const owner = await view(ADMIN_TOKEN);
  assert.equal(owner.status, 200);
  assert.deepEqual(owner.body.pairs.map((p) => p.trainer).sort(), ["Joseph Owens", "Zain Amjad"]);
  const joe = await view("joe-token");
  assert.equal(joe.status, 200);
  assert.deepEqual(joe.body.pairs.map((p) => p.trainer), ["Joseph Owens"]);
  assert.deepEqual(joe.body.upcoming.map((u) => u.pair.trainer), ["Joseph Owens"]);
  const zain = await view("zain-token");
  assert.deepEqual(zain.body.upcoming.map((u) => u.pair.trainer), ["Zain Amjad"]);
  assert.equal((await view("elevated-token")).status, 403);
  assert.equal((await view("nobody")).status, 401);
});
