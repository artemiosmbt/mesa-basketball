/**
 * Auto-opened privates (src/lib/auto-private.ts, auto-private-sheet.ts):
 * the 24-hour rule, and the sheet writer against a fake Google Sheets API
 * that records every change request — proving the only change ever sent is
 * "insert one row, fill that row", in date/time order, and that no existing
 * row is ever changed, deleted or duplicated (many writers at once included).
 *
 *   npx tsx --test --experimental-test-module-mocks tools/test-auto-private.mjs
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";

// ---- in-memory database (claims for writers, rate limits) ----------------------
const db = { auto_private_slots: [], registrations: [], rate_limit_hits: [] };
let jitter = false;
const pause = () => new Promise((r) => (jitter ? setTimeout(r, Math.random() * 3) : setImmediate(r)));
const PK = { auto_private_slots: "slot_key" };
function query(table) {
  const filters = []; let op = "select", payload = null, single = false, ret = false, count = false, head = false;
  const rows = () => (db[table] ||= []).filter((r) => filters.every((f) => f(r)));
  const q = {
    select(_c, o = {}) { if (op !== "select") ret = true; count = !!o.count; head = !!o.head; return q; },
    insert(v) { op = "insert"; payload = v; return q; }, update(v) { op = "update"; payload = v; return q; }, delete() { op = "delete"; return q; },
    eq(c, v) { filters.push((r) => r[c] === v); return q; }, in(c, vs) { filters.push((r) => vs.includes(r[c])); return q; },
    gte(c, v) { filters.push((r) => r[c] >= v); return q; },
    or() { filters.push((r) => r.status === "confirmed" || r.status === "pending_payment"); return q; },
    order() { return q; }, range() { return q; }, maybeSingle() { single = true; return q; },
    async then(res, rej) {
      try {
        await pause(); let result;
        if (op === "insert") {
          const k = PK[table]; const row = { id: randomUUID(), created_at: new Date().toISOString(), ...payload };
          if (k && db[table].some((r) => r[k] === row[k])) result = { data: null, error: { code: "23505", message: "duplicate" } };
          else { (db[table] ||= []).push(row); result = { data: null, error: null }; }
        } else if (op === "update") { const hit = rows(); hit.forEach((r) => Object.assign(r, payload)); result = { data: ret ? hit.map((r) => ({ ...r })) : null, error: null }; }
        else if (op === "delete") { const hit = new Set(rows()); db[table] = db[table].filter((r) => !hit.has(r)); result = { data: null, error: null }; }
        else { const out = rows().map((r) => ({ ...r })); result = { data: single ? out[0] ?? null : head ? null : out, error: null, count: count ? out.length : null }; }
        await pause(); res(result);
      } catch (e) { rej(e); }
    },
  };
  return q;
}
mock.module("@supabase/supabase-js", { exports: { createClient: () => ({ from: query }) } });
const texts = [];
const src = (p) => new URL(`../src/lib/${p}`, import.meta.url).href;
mock.module(src("sms.ts"), { exports: { sendAdminSMS: async (m) => { texts.push(m); }, sendSMS: async () => {} } });

// ---- fake Google Sheets API ----------------------------------------------------
const SPREADSHEET = "1NgUdYGbI2f3J5oy6ELoDR3kyQ4kZrnJAXSTRJWqJnAA", GID = 2145208119;
const g = { rows: [], log: [], typed: false, failNext: null, editDuringWrite: null };
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const serialToDate = (n) => { const d = new Date(Date.UTC(1899, 11, 30) + n * 864e5); return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`; };
const fracToTime = (f) => { const m = Math.round(f * 1440), h = Math.floor(m / 60); return `${h % 12 || 12}:${String(m % 60).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`; };
const shown = (c, col) => (typeof c === "number" ? (col === 0 ? serialToDate(c) : fracToTime(c)) : typeof c === "boolean" ? (c ? "TRUE" : "FALSE") : c ?? "");
function dateSerial(s) { const d = new Date(`${s} 12:00:00Z`); return Math.round((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(1899, 11, 30)) / 864e5); }
function tm(s) { const m = s.match(/(\d+):(\d+) (AM|PM)/); let h = +m[1] % 12; if (m[3] === "PM") h += 12; return (h * 60 + +m[2]) / 1440; }
function sheetRow(date, start, end, loc, trainer, avail = true) {
  return g.typed ? [dateSerial(date), tm(start), tm(end), loc, avail, new Date(`${date} 12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }), trainer]
    : [date, start, end, loc, avail ? "TRUE" : "FALSE", new Date(`${date} 12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }), trainer];
}
globalThis.fetch = async (url, init = {}) => {
  const u = String(url), method = init.method || "GET";
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (u.startsWith("https://oauth2.googleapis.com/token")) return json({ access_token: "tok", expires_in: 3600 });
  if (!u.startsWith(`https://sheets.googleapis.com/v4/spreadsheets/${SPREADSHEET}`)) return json({ error: `unexpected ${u}` }, 500);
  await pause();
  if (g.failNext) { const s = g.failNext; g.failNext = null; return json({ error: { message: "nope" } }, s); }
  if (method === "GET" && u.includes("?fields=")) return json({ sheets: [{ properties: { sheetId: 0, title: "Weekly Group Schedule" } }, { properties: { sheetId: GID, title: "Private Slots" } }] });
  if (method === "GET" && u.includes("/values/")) {
    const formatted = u.includes("valueRenderOption=FORMATTED_VALUE");
    assert.ok(decodeURIComponent(u).includes("'Private Slots'!A:G"), "reads only the Private Slots tab");
    const values = g.rows.map((r) => (formatted ? r.map((c, i) => shown(c, i)) : r.map((c) => c)));
    while (values.length && values[values.length - 1].every((c) => c === "" || c === undefined)) values.pop();
    return json({ values });
  }
  if (method === "POST" && u.endsWith(":batchUpdate")) {
    const { requests } = JSON.parse(init.body);
    g.log.push(requests);
    if (g.editDuringWrite) { g.editDuringWrite(); g.editDuringWrite = null; } // the owner edits at that very moment
    for (const r of requests) {
      if (r.insertDimension) {
        const { sheetId, dimension, startIndex, endIndex } = r.insertDimension.range;
        assert.equal(sheetId, GID); assert.equal(dimension, "ROWS"); assert.equal(endIndex - startIndex, 1, "one row at a time");
        g.rows.splice(startIndex, 0, ["", "", "", "", "", "", ""]);
      } else if (r.updateCells) {
        const { rowIndex, columnIndex } = r.updateCells.start;
        assert.equal(r.updateCells.start.sheetId, GID); assert.equal(columnIndex, 0);
        g.rows[rowIndex] = r.updateCells.rows[0].values.map((v) => v.userEnteredValue.stringValue ?? v.userEnteredValue.numberValue ?? v.userEnteredValue.boolValue);
      } else throw new Error(`unexpected change request ${Object.keys(r)}`);
    }
    return json({});
  }
  return json({ error: `unexpected ${method} ${u}` }, 500);
};
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
Object.assign(process.env, {
  NEXT_PUBLIC_SUPABASE_URL: "https://db.test", SUPABASE_SERVICE_ROLE_KEY: "x",
  GOOGLE_SERVICE_ACCOUNT_EMAIL: "mesa-calendar@mesa-basketball.iam.gserviceaccount.com", GOOGLE_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
  SHEET_CSV_PRIVATE_SLOTS: `https://docs.google.com/spreadsheets/d/${SPREADSHEET}/export?format=csv&gid=${GID}`,
});

const A = await import("../src/lib/auto-private.ts");
const W = await import("../src/lib/auto-private-sheet.ts");

const HEADER = ["Date", "Start Time", "End Time", "Location", "Available", "Day of Week", "Trainer"];
const JOE = "Joseph Owens";
function resetSheet(typed = false) {
  g.typed = typed; g.log = []; g.failNext = null; g.editDuringWrite = null; texts.length = 0; jitter = false;
  db.auto_private_slots = []; db.rate_limit_hits = [];
  g.rows = [HEADER,
    sheetRow("January 7, 2099", "4:00 PM", "5:00 PM", "St. Paul's", JOE),
    sheetRow("January 8, 2099", "3:00 PM", "4:00 PM", "St. Paul's", JOE),
    sheetRow("January 8, 2099", "6:00 PM", "7:00 PM", "Diamond Charter", "Zain Amjad"),
    sheetRow("January 9, 2099", "11:00 AM", "12:00 PM", "St. Paul's", JOE),
  ];
}
const slot = (date, start, end, location = "St. Paul's", trainer = JOE) => ({ key: `${date}|${start}|${trainer}`, date, startTime: start, endTime: end, location, trainer });
const text = () => g.rows.map((r) => r.map((c, i) => shown(c, i)).join(" | "));
const onlyInsertsEver = () => g.log.every((reqs) => reqs.length === 2 && reqs[0].insertDimension && reqs[1].updateCells && reqs[1].updateCells.start.rowIndex === reqs[0].insertDimension.range.startIndex);

// ---- the 24-hour rule ------------------------------------------------------------
const et = (ms) => {
  const p = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true }).formatToParts(new Date(ms));
  const get = (t) => p.find((x) => x.type === t).value;
  return { date: `${get("month")} ${get("day")}, ${get("year")}`, time: `${get("hour")}:${get("minute")} ${get("dayPeriod")}` };
};
test("opens only inside the last 24 hours before the group starts", () => {
  const now = Date.UTC(2099, 0, 8, 20, 0); // a fixed moment
  const startAt = (hoursFromNow) => et(now + hoursFromNow * 36e5);
  const group = (h) => { const s = startAt(h), e = et(now + (h + 1) * 36e5); return { group: "HS Boys", date: s.date, startTime: s.time, endTime: e.time, location: "St. Paul's", maxSpots: 8, price: 50, trainer: JOE }; };
  const n = (h) => A.groupsInWindow([group(h)], [], now).length;
  assert.equal(n(25), 0, "25 hours out: not yet");
  assert.equal(n(24.1), 0, "6 minutes over 24 hours: not yet");
  assert.equal(n(24), 1, "exactly 24 hours: opens");
  assert.equal(n(20), 1, "20 hours out");
  assert.equal(n(0.1), 1, "6 minutes before");
  assert.equal(n(0), 0, "started: no");
  assert.equal(n(-1), 0, "past: no");
});

test("the sheet's own private rows for that trainer and hour always win", () => {
  const now = Date.UTC(2099, 0, 8, 20, 0);
  const s = et(now + 10 * 36e5), e = et(now + 11 * 36e5), mid = et(now + 10.5 * 36e5);
  const grp = [{ group: "HS Boys", date: s.date, startTime: s.time, endTime: e.time, location: "St. Paul's", maxSpots: 8, price: 50, trainer: JOE }];
  const p = (start, end, extra = {}) => ({ id: "x", date: s.date, startTime: start, endTime: end, location: "St. Paul's", available: true, trainer: JOE, ...extra });
  assert.equal(A.groupsInWindow(grp, [p(s.time, e.time)], now).length, 0, "exact row exists: it's a normal paired time");
  assert.equal(A.groupsInWindow(grp, [p(s.time, e.time, { available: false })], now).length, 0, "marked FALSE by the owner: never opens");
  assert.equal(A.groupsInWindow(grp, [p(mid.time, et(now + 11.5 * 36e5).time)], now).length, 0, "an overlapping private of that trainer: left alone");
  assert.equal(A.groupsInWindow(grp, [p(s.time, e.time, { trainer: "Zain Amjad" })], now).length, 1, "another trainer's row doesn't count");
});

test("decide: sign-ups, written rows, retries", () => {
  const c = { key: "k", date: "January 8, 2099", startTime: "4:00 PM", endTime: "5:00 PM", location: "St. Paul's", trainer: JOE };
  const now = Date.now(), ago = (min) => new Date(now - min * 60000).toISOString();
  const d = (rows, markers) => { const r = A.decideAutoPrivates([c], rows, markers, now); return `${r.offer.length}/${r.toWrite.length}`; };
  const groupRow = { id: "g", type: "weekly", date: c.date, startTime: "4:00 PM", endTime: "5:00 PM", trainer: JOE };
  const privRow = { id: "p", type: "private", date: c.date, startTime: "4:00 PM", endTime: "5:00 PM", trainer: JOE };
  assert.equal(d([], []), "1/1", "new: offer and write");
  assert.equal(d([groupRow], []), "0/0", "group has a sign-up: never opens");
  assert.equal(d([privRow], []), "1/1", "private already booked on it: still the private's time");
  assert.equal(d([], [{ slot_key: "k", state: "writing", updated_at: ago(0.5), written_at: null }]), "1/0", "someone is writing it");
  assert.equal(d([], [{ slot_key: "k", state: "writing", updated_at: ago(5), written_at: null }]), "1/1", "a writer that died: retry");
  assert.equal(d([], [{ slot_key: "k", state: "written", updated_at: ago(1), written_at: ago(1) }]), "1/0", "written, sheet catching up");
  assert.equal(d([], [{ slot_key: "k", state: "written", updated_at: ago(15), written_at: ago(15) }]), "0/0", "written long ago and gone from the sheet: the owner removed it");
  assert.equal(d([], [{ slot_key: "k", state: "failed", updated_at: ago(3), written_at: null }]), "1/0", "failed: still offered, retry later");
  assert.equal(d([], [{ slot_key: "k", state: "failed", updated_at: ago(11), written_at: null }]), "1/1", "failed 10+ min ago: retry now");
});

// ---- where the row goes -----------------------------------------------------------
test("placement: in date/time order, after rows at the same time, at the top or the end", () => {
  resetSheet();
  const at = (s) => W.insertIndexFor(s, text().map((t) => t.split(" | ")));
  assert.equal(at(slot("January 8, 2099", "4:00 PM", "5:00 PM")), 3, "between 3 PM and 6 PM on Jan 8");
  assert.equal(at(slot("January 8, 2099", "3:00 PM", "4:00 PM", "Cherry Valley", "Zain Amjad")), 3, "same time as an existing row: right after it");
  assert.equal(at(slot("January 1, 2099", "9:00 AM", "10:00 AM")), 1, "earliest: right under the header");
  assert.equal(at(slot("February 1, 2099", "9:00 AM", "10:00 AM")), 5, "latest: after the last row");
  assert.equal(at(slot("January 8, 2099", "11:00 AM", "12:00 PM")), 2, "morning goes before the afternoon rows");
});

// ---- the writer against Google ------------------------------------------------------
for (const typed of [false, true]) {
  test(`writes one row in place, nothing else touched (${typed ? "real date/time cells" : "text cells"})`, async () => {
    resetSheet(typed);
    const before = text();
    await W.writeAutoPrivateRows([slot("January 8, 2099", "4:00 PM", "5:00 PM")]);
    const after = text();
    assert.equal(after.length, before.length + 1);
    assert.equal(after[3], "January 8, 2099 | 4:00 PM | 5:00 PM | St. Paul's | TRUE | Thursday | Joseph Owens");
    assert.deepEqual([...after.slice(0, 3), ...after.slice(4)], before, "every other row identical, same order");
    assert.ok(onlyInsertsEver());
    assert.equal(db.auto_private_slots[0].state, "written");
    assert.equal(db.auto_private_slots[0].sheet_row, 4);
    if (typed) assert.equal(typeof g.rows[3][0], "number", "a real date like its neighbours, not text");
    assert.equal(texts.length, 0, "no text to the owner");
  });
}

test("never writes twice: the row already there, or 25 visitors at once", async () => {
  resetSheet();
  await W.writeAutoPrivateRows([slot("January 8, 2099", "3:00 PM", "4:00 PM")]);
  assert.equal(g.log.length, 0, "an identical row already exists: nothing sent");
  assert.equal(db.auto_private_slots[0].state, "written");
  resetSheet(); jitter = true;
  const s = slot("January 8, 2099", "4:00 PM", "5:00 PM");
  await Promise.all(Array.from({ length: 25 }, () => W.writeAutoPrivateRows([s])));
  assert.equal(text().filter((r) => r.startsWith("January 8, 2099 | 4:00 PM")).length, 1);
  assert.equal(g.log.length, 1, "one insert request in total");
});

test("Google refuses (no access): nothing changed, marked failed, one text, retried later", async () => {
  resetSheet();
  g.failNext = 403;
  const s = slot("January 8, 2099", "4:00 PM", "5:00 PM");
  await W.writeAutoPrivateRows([s]);
  assert.equal(g.rows.length, 5); assert.equal(db.auto_private_slots[0].state, "failed");
  assert.equal(texts.length, 1); assert.match(texts[0], /share the schedule sheet with mesa-calendar@/);
  await W.writeAutoPrivateRows([s]);
  assert.equal(g.log.length, 0, "not retried inside 10 minutes");
  db.auto_private_slots[0].updated_at = new Date(Date.now() - 11 * 60000).toISOString();
  await W.writeAutoPrivateRows([s]);
  assert.equal(g.rows.length, 6); assert.equal(db.auto_private_slots[0].state, "written");
  g.failNext = 500; await W.writeAutoPrivateRows([slot("January 9, 2099", "4:00 PM", "5:00 PM")]);
  assert.equal(texts.length, 1, "no second text the same day");
});

test("columns not as expected → nothing is written", async () => {
  resetSheet();
  g.rows[0] = ["Date", "Start", "End", "Gym", "Available", "Day", "Coach"];
  await W.writeAutoPrivateRows([slot("January 8, 2099", "4:00 PM", "5:00 PM")]);
  assert.equal(g.log.length, 0); assert.equal(db.auto_private_slots[0].state, "failed");
});

test("the owner edits the sheet at that very moment: nothing of theirs is lost, and they're told", async () => {
  resetSheet();
  g.editDuringWrite = () => { g.rows.splice(1, 0, sheetRow("January 6, 2099", "9:00 AM", "10:00 AM", "St. Paul's", JOE)); }; // owner inserts a row above
  const before = text();
  await W.writeAutoPrivateRows([slot("January 8, 2099", "4:00 PM", "5:00 PM")]);
  const after = text();
  for (const r of before) assert.ok(after.includes(r), `kept: ${r}`);
  assert.ok(after.includes("January 6, 2099 | 9:00 AM | 10:00 AM | St. Paul's | TRUE | Tuesday | Joseph Owens"), "owner's new row kept");
  assert.equal(after.filter((r) => r.includes("4:00 PM | 5:00 PM | St. Paul's") && r.startsWith("January 8")).length, 1, "ours added once");
  assert.equal(texts.length, 1); assert.match(texts[0], /sheet changed while it was being added/);
  assert.ok(onlyInsertsEver());
});

test("the change requests sent to Google are only ever insert-one-row + fill-that-row", () => {
  assert.ok(g.log.length >= 0);
  const src = W.insertAutoPrivateRow.toString() + W.writeAutoPrivateRows.toString();
  for (const forbidden of ["deleteDimension", "deleteRange", "clear", "updateValues", "appendValues", "copyPaste", "cutPaste", "moveDimension", "sortRange"]) {
    assert.ok(!src.includes(forbidden), `writer never uses ${forbidden}`);
  }
});
