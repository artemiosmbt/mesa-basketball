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
import { randomUUID, generateKeyPairSync } from "node:crypto";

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
const failTables = new Set(); // reading these returns a database error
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
    if (failTables.has(name)) { await pause(); return { data: null, error: { message: `fake outage on ${name}` }, count: null, status: 500 }; }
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

// ============ sheets served to fetch (CSV) and the Google Sheets API (writes) ====
const SHEET_ID = "1NgUdYGbI2f3J5oy6ELoDR3kyQ4kZrnJAXSTRJWqJnAA", PRIVATE_GID = 2145208119;
const PRIVATE_CSV = `https://docs.google.com/spreadsheets/d/${SHEET_ID}/export?format=csv&gid=${PRIVATE_GID}`;
const sheetWrites = [];
let googleDown = false;
function googleSheets(u, init = {}) {
  const json = (o) => new Response(JSON.stringify(o), { headers: { "content-type": "application/json" } });
  if (googleDown) return new Response(JSON.stringify({ error: { message: "The caller does not have permission" } }), { status: 403 });
  if (u.includes("?fields=")) return json({ sheets: [{ properties: { sheetId: PRIVATE_GID, title: "Private Slots" } }] });
  const asRow = (p) => [p.date, p.start, p.end, p.location, p.available === false ? "FALSE" : "TRUE", new Date(`${p.date} 12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }), p.trainer];
  if (u.includes("/values/")) return json({ values: [["Date", "Start Time", "End Time", "Location", "Available", "Day of Week", "Trainer"], ...sheet.private.map(asRow)] });
  if (u.endsWith(":batchUpdate")) {
    const { requests } = JSON.parse(init.body);
    sheetWrites.push(requests);
    const at = requests[0].insertDimension.range.startIndex;
    assert.ok(requests.length === 2 && requests[1].updateCells.start.rowIndex === at, "only insert one row + fill it");
    const v = requests[1].updateCells.rows[0].values.map((c) => c.userEnteredValue.stringValue ?? c.userEnteredValue.boolValue);
    sheet.private.splice(at - 1, 0, { date: v[0], start: v[1], end: v[2], location: v[3], available: v[4] !== "FALSE" && v[4] !== false, trainer: v[6] });
    return json({});
  }
  throw new Error(`unexpected Google call ${u}`);
}

const sheet = { weekly: [], private: [] };
const csvRow = (cells) => cells.map((c) => (String(c).includes(",") ? `"${c}"` : c)).join(",");
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u === "https://sheets.test/weekly") return new Response(["Group,Date,Start Time,End Time,Location,Max Spots,Price,Day,Trainer", ...sheet.weekly.map((w) => csvRow([w.group, w.date, w.start, w.end, w.location, w.max ?? 8, w.price ?? 50, "Day", w.trainer]))].join("\n"));
  if (u.startsWith("https://oauth2.googleapis.com/token")) return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }));
  if (u.startsWith(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}`)) return googleSheets(u, init);
  if (u === PRIVATE_CSV) return new Response(["Date,Start Time,End Time,Location,Available,Day of Week,Trainer", ...sheet.private.map((p) => csvRow([p.date, p.start, p.end, p.location, p.available === false ? "FALSE" : "TRUE", "Day", p.trainer]))].join("\n"));
  if (u === "https://sheets.test/camps") return new Response("Name of Camp,Start Date\n");
  calls.stripe.push({ name: `fetch ${u}` });
  return new Response("{}", { status: 200 });
};
void realFetch;

Object.assign(process.env, {
  NEXT_PUBLIC_SUPABASE_URL: "https://db.test", SUPABASE_SERVICE_ROLE_KEY: "fake", NEXT_PUBLIC_SUPABASE_ANON_KEY: "fake",
  STRIPE_SECRET_KEY: "sk_test_fake", RESEND_API_KEY: "re_fake", TWILIO_ACCOUNT_SID: "AC", TWILIO_AUTH_TOKEN: "x", TWILIO_PHONE_NUMBER: "+15550000000", ADMIN_PHONE_NUMBER: "+15551111111",
  SHEET_CSV_WEEKLY_SCHEDULE: "https://sheets.test/weekly", SHEET_CSV_PRIVATE_SLOTS: PRIVATE_CSV,
  GOOGLE_SERVICE_ACCOUNT_EMAIL: "mesa-calendar@mesa-basketball.iam.gserviceaccount.com", GOOGLE_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }), SHEET_CSV_CAMPS: "https://sheets.test/camps",
  NEXT_PUBLIC_SITE_URL: "https://site.test", CRON_SECRET: "cron-secret",
});

const { NextRequest } = await import("next/server");
const register = await import("../src/app/api/register/route.ts");
const booking = await import("../src/app/api/booking/[token]/route.ts");
const adminResched = await import("../src/app/api/admin/reschedule/route.ts");
const schedule = await import("../src/app/api/schedule/route.ts");
const adminData = await import("../src/app/api/admin/data/route.ts");
const autoServer = await import("../src/lib/auto-private-server.ts");
const cronSync = await import("../src/app/api/cron/detect-time-changes/route.ts");
const dashSync = await import("../src/app/api/admin/sync-time-changes/route.ts");
const adminCancel = await import("../src/app/api/admin/cancel/route.ts");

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
  tables = {}; failTables.clear(); jitter = false; googleDown = false; sheetWrites.length = 0; calls.stripe.length = 0; calls.emails.length = 0; calls.sms.length = 0;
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

// ============ auto-opened privates (group with no sign-ups 24 hours out) =============
// A date/time in Eastern time, some hours from now, on the hour.
function etAt(hoursFromNow) {
  const ms = Math.floor((Date.now() + hoursFromNow * 36e5) / 36e5) * 36e5;
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true }).formatToParts(new Date(ms));
  const get = (t) => p.find((x) => x.type === t).value;
  return { date: `${get("month")} ${get("day")}, ${get("year")}`, time: `${get("hour")}:${get("minute")} ${get("dayPeriod")}` };
}
const settle = () => new Promise((r) => setTimeout(r, 60)); // the after-response sheet write
function soonGroup(hours, trainer = JOE) {
  const s = etAt(hours), e = etAt(hours + 1);
  return { group: "HS Boys", date: s.date, start: s.time, end: e.time, location: LOC, trainer };
}
async function shownOn(date) {
  const r = await call(schedule.GET, req("/api/schedule", "GET"));
  return { groups: r.body.weeklySchedule.filter((w) => w.date === date).map((w) => w.startTime), privates: r.body.privateSlots.filter((p) => p.date === date).map((p) => p.startTime) };
}
const bookAt = (g, type) => type === "weekly"
  ? call(register.POST, req("/api/register", "POST", { ...person(), type: "weekly", sessionDetails: "x", totalParticipants: 1, weeklySessions: [{ group: g.group, date: g.date, startTime: g.start, endTime: g.end, location: LOC, maxSpots: 8, price: 50, trainer: g.trainer }] }))
  : call(register.POST, req("/api/register", "POST", { ...person(), type: "private", sessionDetails: "x", totalParticipants: 1, bookedDate: g.date, bookedStartTime: g.start, bookedEndTime: g.end, bookedLocation: LOC, bookedTrainer: g.trainer }));

test("auto: a group with no sign-ups 20 hours out offers a private at once, and its sheet row is added once, in order", async () => {
  const g = soonGroup(20);
  reset({ weekly: [g], priv: [{ date: g.date, start: etAt(18).time, end: etAt(19).time, location: LOC, trainer: JOE }] });
  const first = await shownOn(g.date);
  assert.ok(first.privates.includes(g.start), "private offered on the very first load");
  assert.deepEqual(first.groups, [g.start], "group still offered too");
  await settle();
  assert.equal(sheetWrites.length, 1, "row written once");
  assert.deepEqual(sheet.private.map((p) => p.start), [etAt(18).time, g.start], "inserted after the earlier row");
  for (let i = 0; i < 5; i++) assert.equal((await shownOn(g.date)).privates.filter((t) => t === g.start).length, 1, "never shown twice");
  await settle();
  assert.equal(sheetWrites.length, 1, "never written again");
});

test("auto: not before 24 hours; not when the group has a sign-up", async () => {
  const far = soonGroup(30);
  reset({ weekly: [far], priv: [] });
  assert.deepEqual((await shownOn(far.date)).privates, []);
  const g = soonGroup(20);
  reset({ weekly: [g], priv: [] });
  assert.equal((await bookAt(g, "weekly")).status, 200);
  assert.deepEqual((await shownOn(g.date)).privates, [], "a group with a player opens no private");
  await settle(); assert.equal(sheetWrites.length, 0);
});

test("auto: private booked → group gone and refused; then cancelled (late) → both open again", async () => {
  const g = soonGroup(20);
  reset({ weekly: [g], priv: [] });
  await shownOn(g.date); await settle();
  const p = await bookAt(g, "private");
  assert.equal(p.status, 200, JSON.stringify(p.body));
  confirmAll();
  assert.deepEqual((await shownOn(g.date)).groups, [], "group hidden");
  assert.equal((await bookAt(g, "weekly")).status, 400, "group refused");
  assert.match(await autoServer.closedSideNote([{ type: "private", date: g.date, startTime: g.start, endTime: g.end, trainer: JOE }]), /Booked within 24 hrs: group closed/);
  const tok = live("private")[0].manage_token;
  const c = await call(booking.DELETE, req(`/api/booking/${tok}`, "DELETE", {}), { token: tok });
  assert.ok(c.status < 300, JSON.stringify(c.body));
  const after = await shownOn(g.date);
  assert.deepEqual(after.groups, [g.start]); assert.ok(after.privates.includes(g.start));
});

test("auto: a group sign-up after the private opened takes it; the private goes away", async () => {
  const g = soonGroup(20);
  reset({ weekly: [g], priv: [] });
  await shownOn(g.date); await settle();
  assert.equal((await bookAt(g, "weekly")).status, 200);
  confirmAll();
  assert.ok(!(await shownOn(g.date)).privates.includes(g.start), "private hidden (its row stays in the sheet as a record)");
  assert.equal(sheet.private.length, 1, "row kept");
  T("paired_time_claims").forEach((x) => { x.claimed_at = new Date(Date.now() - 3 * 60000).toISOString(); });
  assert.equal((await bookAt(g, "private")).status, 400, "private refused");
  assert.match(await autoServer.closedSideNote([{ type: "weekly", date: g.date, startTime: g.start, endTime: g.end, trainer: JOE }]), /private closed/);
  assert.equal((await bookAt(g, "weekly")).status, 200, "second player welcome");
  confirmAll();
  assert.equal(await autoServer.closedSideNote([{ type: "weekly", date: g.date, startTime: g.start, endTime: g.end, trainer: JOE }]), "", "the second player closed nothing");
});

test("auto: the owner deletes the row or marks it FALSE → gone from the site, never added back", async () => {
  const g = soonGroup(20);
  reset({ weekly: [g], priv: [] });
  await shownOn(g.date); await settle();
  sheet.private.splice(0, 1); // owner deletes it
  T("auto_private_slots").forEach((m) => { m.written_at = new Date(Date.now() - 15 * 60000).toISOString(); });
  assert.deepEqual((await shownOn(g.date)).privates, []);
  assert.equal((await bookAt(g, "private")).status, 400);
  await settle(); assert.equal(sheetWrites.length, 1, "not re-added");
  const g2 = soonGroup(21);
  reset({ weekly: [g2], priv: [] });
  await shownOn(g2.date); await settle();
  sheet.private[0].available = false; // owner unticks it
  assert.deepEqual((await shownOn(g2.date)).privates, []);
});

test("auto: a booking made more than 24 hours ahead gets no note", async () => {
  const g = soonGroup(40);
  reset({ weekly: [g], priv: [{ date: g.date, start: g.start, end: g.end, location: LOC, trainer: JOE }] });
  assert.equal((await bookAt(g, "private")).status, 200);
  confirmAll();
  assert.equal(await autoServer.closedSideNote([{ type: "private", date: g.date, startTime: g.start, endTime: g.end, trainer: JOE }]), "");
});

test("auto: private and group booked at the same instant on an auto-opened time → never both (40 runs)", async () => {
  for (let i = 0; i < 40; i++) {
    const g = soonGroup(20);
    reset({ weekly: [g], priv: [] }); jitter = true;
    const [a, b] = await Promise.all([bookAt(g, "private"), bookAt(g, "weekly")]);
    assert.ok(!(a.status === 200 && b.status === 200), `run ${i}: both booked`);
    assert.ok(a.status === 200 || b.status === 200, `run ${i}: nobody booked (${a.body.error} / ${b.body.error})`);
    jitter = false; await settle();
  }
});

test("auto: Google can't be written to (e.g. sheet not shared yet) → the private is still offered and bookable; one text to the owner", async () => {
  const g = soonGroup(20);
  reset({ weekly: [g], priv: [] });
  googleDown = true;
  assert.ok((await shownOn(g.date)).privates.includes(g.start));
  await settle();
  assert.equal(sheet.private.length, 0, "nothing written");
  assert.equal(T("auto_private_slots")[0]?.state, "failed");
  const p = await bookAt(g, "private");
  assert.equal(p.status, 200, JSON.stringify(p.body));
  confirmAll();
  assert.equal((await bookAt(g, "weekly")).status, 400, "group refused");
  assert.equal(calls.sms.filter((m) => /share the schedule sheet/.test(m.body)).length, 1);
});

// ---- the schedule syncs (daily job + dashboard) must never cancel or hand off a private booked on an auto-opened hour ----
async function bookedAutoPrivate({ written }) {
  const g = soonGroup(20);
  // Zain also has a private slot at that hour: a careless sync would hand the booking to him.
  reset({ weekly: [g], priv: [{ date: g.date, start: g.start, end: g.end, location: "Cherry Valley", trainer: "Zain Amjad" }] });
  googleDown = !written;
  await shownOn(g.date); await settle();
  // (Zain's row overlaps Joe's hour? no: different trainer, so Joe's group still auto-opens)
  const p = await bookAt(g, "private");
  assert.equal(p.status, 200, JSON.stringify(p.body));
  confirmAll();
  return { g, reg: live("private")[0] };
}
const runSyncs = async () => {
  const c = await call(cronSync.GET, req("/api/cron/detect-time-changes", "GET", undefined, { authorization: "Bearer cron-secret" }));
  assert.ok(c.status < 300, `cron: ${JSON.stringify(c.body)}`);
  const d = await call(dashSync.POST, req("/api/admin/sync-time-changes", "POST", {}, { authorization: `Bearer ${ADMIN_TOKEN}` }));
  assert.ok(d.status < 300, `dashboard sync: ${JSON.stringify(d.body)}`);
};

test("syncs: a private booked on an auto-opened hour whose row never reached the sheet (Google refusing) stays booked, same trainer, same place", async () => {
  const { reg } = await bookedAutoPrivate({ written: false });
  assert.equal(sheet.private.filter((p) => p.trainer === JOE).length, 0, "no row in the sheet");
  await runSyncs();
  assert.equal(reg.status, "confirmed", "not cancelled");
  assert.equal(reg.booked_trainer, JOE, "not handed to another trainer");
  assert.equal(reg.booked_location, LOC);
  assert.equal(calls.stripe.filter((c) => /refunds/.test(c.name)).length, 0, "no refund");
});

test("syncs: same once the row is in the sheet", async () => {
  const { reg } = await bookedAutoPrivate({ written: true });
  assert.equal(sheet.private.filter((p) => p.trainer === JOE).length, 1);
  await runSyncs();
  assert.equal(reg.status, "confirmed"); assert.equal(reg.booked_trainer, JOE);
});

test("syncs: if the auto-private list can't be read, private bookings are left alone", async () => {
  const { reg } = await bookedAutoPrivate({ written: false });
  failTables.add("auto_private_slots"); // the list can't be read
  await runSyncs();
  failTables.clear();
  assert.equal(reg.status, "confirmed"); assert.equal(reg.booked_trainer, JOE);
});

test("syncs: a booked auto-opened private with its list row missing is still covered", async () => {
  const { reg } = await bookedAutoPrivate({ written: false });
  tables.auto_private_slots = []; // its list row gone
  await runSyncs();
  assert.equal(reg.status, "confirmed"); assert.equal(reg.booked_trainer, JOE);
});

test("syncs: the sheet is slow to show a booked auto-opened private's row (>10 min) → the booking is never cancelled", async () => {
  const { reg } = await bookedAutoPrivate({ written: true });
  sheet.private = sheet.private.filter((p) => p.trainer !== JOE); // the export hasn't shown it (or it was removed)
  T("auto_private_slots").forEach((m) => { m.written_at = new Date(Date.now() - 30 * 60000).toISOString(); });
  await runSyncs();
  assert.equal(reg.status, "confirmed"); assert.equal(reg.booked_trainer, JOE);
});

test("guard: if auto-opened privates can't be worked out, a group booking on a time that may be paired is refused, not made unguarded", async () => {
  const g = soonGroup(20);
  reset({ weekly: [g], priv: [] });
  failTables.add("auto_private_slots");
  const r = await bookAt(g, "weekly");
  failTables.clear();
  assert.equal(r.status, 400);
  assert.equal(live("weekly").length, 0);
  assert.equal((await bookAt(g, "weekly")).status, 200, "works again once readable");
});

test("auto: the owner deletes or moves the group after its private auto-opened → the private stays open (owner's rule)", async () => {
  const g = soonGroup(20);
  reset({ weekly: [g], priv: [] });
  await shownOn(g.date); await settle();
  assert.equal(sheet.private.length, 1, "auto row written");
  sheet.weekly = []; // owner deletes the group
  const v = await shownOn(g.date);
  assert.deepEqual(v.groups, [], "group gone, not brought back");
  assert.ok(v.privates.includes(g.start), "private still offered");
  assert.equal((await bookAt(g, "private")).status, 200, "and bookable");
  await settle();
  assert.equal(sheetWrites.length, 1, "nothing added to the sheet");
});

test("auto: the owner deletes the private but keeps the group → group stays, private never comes back", async () => {
  const g = soonGroup(20);
  reset({ weekly: [g], priv: [] });
  await shownOn(g.date); await settle();
  sheet.private = [];
  T("auto_private_slots").forEach((m) => { m.written_at = new Date(Date.now() - 15 * 60000).toISOString(); });
  const v = await shownOn(g.date);
  assert.deepEqual(v.groups, [g.start]);
  assert.deepEqual(v.privates, []);
  await settle();
  assert.equal(sheetWrites.length, 1, "never re-added");
});

test("auto: a private booked on an auto row stays a real slot even if its group is later moved", async () => {
  const g = soonGroup(20);
  reset({ weekly: [g], priv: [] });
  await shownOn(g.date); await settle();
  assert.equal((await bookAt(g, "private")).status, 200); confirmAll();
  sheet.weekly = [soonGroup(22)];
  await runSyncs();
  assert.equal(live("private")[0].status, "confirmed");
});

test("auto: the owner already typed a private for the group's time → nothing added, nothing doubled; it's simply a paired time", async () => {
  const g = soonGroup(20);
  reset({ weekly: [g], priv: [{ date: g.date, start: g.start, end: g.end, location: LOC, trainer: JOE }] });
  for (let i = 0; i < 3; i++) assert.deepEqual((await shownOn(g.date)).privates.filter((t) => t === g.start), [g.start], "shown once");
  await settle();
  assert.equal(sheetWrites.length, 0, "no row added");
  assert.equal(sheet.private.length, 1, "only the owner's row");
  assert.equal(T("auto_private_slots").length, 0, "not treated as auto-opened");
  assert.equal((await bookAt(g, "private")).status, 200, "books like any private");
  confirmAll();
  assert.deepEqual((await shownOn(g.date)).groups, [], "group hidden: normal paired-time rule");
});

test("auto: the owner types the same private in while the site is about to add it → still only one row", async () => {
  const g = soonGroup(20);
  reset({ weekly: [g], priv: [] });
  sheet.private.push({ date: g.date, start: g.start, end: g.end, location: LOC, trainer: JOE }); // typed in just now
  await shownOn(g.date); await settle();
  assert.equal(sheet.private.length, 1);
  assert.equal(sheetWrites.length, 0);
});

// ---- owner's rule: a row deleted from the sheet never cancels, refunds or messages anyone ----
const adminTexts = () => calls.sms.filter((m) => m.to === "+15551111111").map((m) => m.body);
const clientTexts = () => calls.sms.filter((m) => m.to !== "+15551111111");
const refunds = () => calls.stripe.filter((c) => /refunds\.create/.test(c.name));
const runCron = async () => {
  const c = await call(cronSync.GET, req("/api/cron/detect-time-changes", "GET", undefined, { authorization: "Bearer cron-secret" }));
  assert.ok(c.status < 300, `cron: ${JSON.stringify(c.body)}`);
  return c.body;
};

test("deleted group row: players keep their booking, nobody refunded or messaged, owner texted once; again only if it comes back after being fixed", async () => {
  reset({ weekly: [{ group: "Other Group", date: D, start: "6:00 PM", end: "7:00 PM", location: LOC, trainer: JOE }, { group: "HS Boys", date: day(27), start: "4:00 PM", end: "5:00 PM", location: LOC, trainer: JOE }] });
  assert.equal((await bookGroup("Other Group", "6:00 PM", "7:00 PM")).status, 200);
  assert.equal((await bookGroup("Other Group", "6:00 PM", "7:00 PM")).status, 200);
  confirmAll();
  const kept = sheet.weekly.find((w) => w.group === "Other Group");
  sheet.weekly = sheet.weekly.filter((w) => w !== kept); // owner deletes the row (by accident)
  calls.sms.length = 0; calls.emails.length = 0; const r0 = refunds().length;
  const out = await runCron();
  assert.equal(out.sheetMismatches, 2);
  assert.deepEqual(live("weekly").map((r) => r.status), ["confirmed", "confirmed"], "still booked");
  assert.equal(refunds().length, r0, "no refund");
  assert.equal(clientTexts().length, 0, "no client text");
  assert.equal(calls.emails.length, 0, "no email to anyone");
  assert.equal(adminTexts().filter((t) => /SHEET AND BOOKINGS DON'T MATCH/.test(t)).length, 1, "one text to the owner");
  assert.match(adminTexts().find((t) => /DON'T MATCH/.test(t)), /Other Group[\s\S]*Nothing was cancelled, refunded or sent to anyone/);
  await runCron(); await runCron();
  assert.equal(adminTexts().filter((t) => /DON'T MATCH/.test(t)).length, 1, "not repeated on every sheet edit");
  sheet.weekly.push(kept); // owner puts the row back
  await runCron();
  assert.equal(T("sheet_mismatch_alerts").length, 0, "fixed → cleared");
  sheet.weekly = sheet.weekly.filter((w) => w !== kept);
  await runCron();
  assert.equal(adminTexts().filter((t) => /DON'T MATCH/.test(t)).length, 2, "happens again later → texted again");
});

test("deleted private row: the private keeps its booking, nobody refunded or messaged, owner texted", async () => {
  reset();
  assert.equal((await bookPrivate("3:00 PM", "4:00 PM")).status, 200);
  confirmAll();
  sheet.private = sheet.private.filter((p) => p.start !== "3:00 PM");
  calls.sms.length = 0; calls.emails.length = 0; const r0 = refunds().length;
  await runCron();
  assert.equal(live("private")[0].status, "confirmed");
  assert.equal(live("private")[0].booked_trainer, JOE, "not handed to anyone");
  assert.equal(refunds().length, r0); assert.equal(clientTexts().length, 0); assert.equal(calls.emails.length, 0);
  assert.equal(adminTexts().filter((t) => /DON'T MATCH/.test(t) && /Private/.test(t)).length, 1);
});

test("…and the owner fixes it from the admin: cancel with refund works on a booking whose row is gone", async () => {
  reset();
  assert.equal((await bookGroup("Other Group", "6:00 PM", "7:00 PM")).status, 200);
  confirmAll();
  sheet.weekly = sheet.weekly.filter((w) => w.group !== "Other Group");
  await runCron();
  const g = live("weekly")[0];
  const r0 = refunds().length;
  const c = await call(adminCancel.POST, req("/api/admin/cancel", "POST", { id: g.id, feeChoice: "waive" }, { authorization: `Bearer ${ADMIN_TOKEN}` }));
  assert.ok(c.status < 300, JSON.stringify(c.body));
  assert.equal(g.status, "cancelled");
  assert.equal(refunds().length, r0 + 1, "refunded through Stripe, by the owner's choice");
  await runCron();
  assert.equal(T("sheet_mismatch_alerts").length, 0, "nothing left mismatched");
});

test("…or moves them to another session from the admin", async () => {
  reset();
  assert.equal((await bookGroup("Other Group", "6:00 PM", "7:00 PM")).status, 200);
  confirmAll();
  sheet.weekly = sheet.weekly.filter((w) => w.group !== "Other Group");
  sheet.weekly.push({ group: "Other Group", date: day(27), start: "6:00 PM", end: "7:00 PM", location: LOC, trainer: JOE });
  await runCron();
  const g = live("weekly")[0];
  assert.equal(g.status, "confirmed");
  const m = await call(adminResched.POST, req("/api/admin/reschedule", "POST", { id: g.id, bookedDate: day(27), bookedStartTime: "6:00 PM", bookedEndTime: "7:00 PM", bookedLocation: LOC, bookedGroup: "Other Group", bookedTrainer: JOE, sessionLabelPrefix: "Other Group" }, { authorization: `Bearer ${ADMIN_TOKEN}` }));
  assert.ok(m.status < 300, JSON.stringify(m.body));
  assert.equal(g.booked_date, day(27));
  await runCron();
  assert.equal(T("sheet_mismatch_alerts").length, 0);
});

test("unclear sheet edit (booked row gone and another group that day): nothing cancelled or moved, the review text is sent once, not on every edit", async () => {
  reset();
  assert.equal((await bookGroup("Other Group", "6:00 PM", "7:00 PM")).status, 200);
  confirmAll();
  sheet.weekly = sheet.weekly.filter((w) => w.group !== "Other Group"); // HS Boys (unbooked) is still on that day
  calls.sms.length = 0; const r0 = refunds().length;
  await runCron(); await runCron(); await runCron();
  assert.equal(live("weekly")[0].status, "confirmed");
  assert.equal(live("weekly")[0].booked_start_time, "6:00 PM", "not moved");
  assert.equal(refunds().length, r0); assert.equal(clientTexts().length, 0);
  assert.equal(adminTexts().filter((t) => /NEEDS MANUAL REVIEW/.test(t)).length, 1, "once");
});

test("a whole week deleted by mistake: one text, short enough to be delivered, everyone still booked", async () => {
  const days = [20, 21, 22, 23, 24, 25, 26].map((n) => day(n));
  reset({ weekly: days.map((d) => ({ group: "Other Group", date: d, start: "6:00 PM", end: "7:00 PM", location: LOC, trainer: JOE })), priv: [] });
  for (const d of days) for (let k = 0; k < 3; k++) {
    const r = await call(register.POST, req("/api/register", "POST", { ...person(), type: "weekly", sessionDetails: "x", totalParticipants: 1, weeklySessions: [{ group: "Other Group", date: d, startTime: "6:00 PM", endTime: "7:00 PM", location: LOC, maxSpots: 8, price: 50, trainer: JOE }] }));
    assert.equal(r.status, 200);
  }
  confirmAll();
  sheet.weekly = [{ group: "HS Boys", date: day(40), start: "4:00 PM", end: "5:00 PM", location: LOC, trainer: JOE }]; // the rest of the sheet
  calls.sms.length = 0;
  await runCron();
  assert.equal(live("weekly").length, 21);
  const t = adminTexts().filter((x) => /DON'T MATCH/.test(x));
  assert.equal(t.length, 1);
  assert.ok(t[0].length < 1600, `text is ${t[0].length} characters`);
  assert.match(t[0], /These 21 bookings'[\s\S]*and 9 more/);
});

// ---- owner's list (2026-12-17): only time, location and trainer changes act; anything else just texts ----
async function bookedGroupOnSheet() {
  reset({ weekly: [{ group: "Other Group", date: D, start: "6:00 PM", end: "7:00 PM", location: LOC, trainer: JOE }, { group: "HS Boys", date: day(40), start: "4:00 PM", end: "5:00 PM", location: LOC, trainer: JOE }], priv: [] });
  assert.equal((await bookGroup("Other Group", "6:00 PM", "7:00 PM")).status, 200);
  confirmAll();
  calls.sms.length = 0; calls.emails.length = 0;
  return { reg: live("weekly")[0], row: sheet.weekly[0] };
}
const untouched = (reg) => { assert.equal(reg.status, "confirmed"); assert.equal(reg.booked_date, D); assert.equal(reg.booked_start_time, "6:00 PM"); assert.equal(reg.booked_location, LOC); assert.equal(reg.booked_trainer, JOE); };

test("date changed by mistake: booking untouched, nobody messaged, owner texted", async () => {
  const { reg, row } = await bookedGroupOnSheet();
  row.date = day(21);
  await runCron();
  untouched(reg);
  assert.equal(clientTexts().length, 0); assert.equal(calls.emails.length, 0);
  assert.equal(adminTexts().filter((t) => /DON'T MATCH|NEEDS MANUAL REVIEW/.test(t)).length, 1);
});

test("group name mistyped: booking untouched, nobody messaged, owner texted", async () => {
  const { reg, row } = await bookedGroupOnSheet();
  row.group = "Other Grou";
  await runCron();
  untouched(reg);
  assert.equal(clientTexts().length, 0); assert.equal(calls.emails.length, 0);
  assert.equal(adminTexts().filter((t) => /DON'T MATCH|NEEDS MANUAL REVIEW/.test(t)).length, 1);
});

test("time changed: players moved and told, owner told", async () => {
  const { reg, row } = await bookedGroupOnSheet();
  row.start = "6:30 PM"; row.end = "7:30 PM";
  await runCron();
  assert.equal(reg.status, "confirmed"); assert.equal(reg.booked_start_time, "6:30 PM");
  assert.ok(calls.emails.length + clientTexts().length >= 1, "client told");
  assert.ok(adminTexts().some((t) => /TIME CHANGE/.test(t)));
});

test("location changed: players moved and told", async () => {
  const { reg, row } = await bookedGroupOnSheet();
  row.location = "Cherry Valley";
  await runCron();
  assert.equal(reg.status, "confirmed"); assert.equal(reg.booked_location, "Cherry Valley");
  assert.ok(calls.emails.length + clientTexts().length >= 1, "client told");
});

test("trainer changed: booking follows the new trainer, owner told", async () => {
  const { reg, row } = await bookedGroupOnSheet();
  row.trainer = "Zain Amjad";
  await runCron();
  assert.equal(reg.status, "confirmed"); assert.equal(reg.booked_trainer, "Zain Amjad");
  assert.ok(adminTexts().some((t) => /TRAINER REASSIGNED/.test(t)));
});

test("private row's time changed: booking untouched (no cancel, refund or message), owner texted", async () => {
  reset({ priv: [{ date: D, start: "3:00 PM", end: "4:00 PM", location: LOC, trainer: JOE }] });
  assert.equal((await bookPrivate("3:00 PM", "4:00 PM")).status, 200);
  confirmAll();
  const p = live("private")[0];
  calls.sms.length = 0; calls.emails.length = 0; const r0 = refunds().length;
  sheet.private[0].start = "5:00 PM"; sheet.private[0].end = "6:00 PM";
  await runCron();
  assert.equal(p.status, "confirmed"); assert.equal(p.booked_start_time, "3:00 PM"); assert.equal(p.booked_trainer, JOE);
  assert.equal(refunds().length, r0); assert.equal(clientTexts().length, 0); assert.equal(calls.emails.length, 0);
  assert.equal(adminTexts().filter((t) => /DON'T MATCH/.test(t)).length, 1);
});
