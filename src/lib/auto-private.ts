// Auto-opened privates (owner's rule, 2026-12-17): when a group has no
// sign-ups 24 hours before it starts, a private opens at the same date,
// start and end time, location and trainer. It pairs with the group like any
// paired time (paired-times.ts): whichever is booked first takes the hour.
//
// How it stays exact with no lag:
// - The site works out the private itself, from the sheet's groups and the
//   live sign-up counts, on every schedule load and every booking check. So
//   it's offered the moment the group is inside 24 hours with nobody signed
//   up, and never waits on Google.
// - The row is also added to the Private Slots tab (auto-private-sheet.ts),
//   after the page has answered. Only ever INSERTED in date/time order; no
//   existing row is ever changed, moved by hand or deleted.
// - Once that row is in the sheet, the sheet row is what counts (as for any
//   private). If the owner deletes it or marks it Available FALSE, it's gone
//   from the site and the site never adds it back.
// - A database row per auto-opened private (auto_private_slots) makes sure
//   only one request ever writes it, even with many visitors at once.
import type { WeeklySession, PrivateSlot } from "@/lib/sheets";
import { db, activeRowsOn } from "@/lib/paired-db";
import { dateToYmd, timeToMins, slotKey, sideOfBooking, type PairedTime } from "@/lib/paired-times";
import { trainerNamesMatch, OWNER_TRAINER_NAME } from "@/lib/trainers";
import { etWallClockToMs } from "@/lib/et-time";

export const AUTO_OPEN_BEFORE_MS = 24 * 60 * 60 * 1000;
// After the row is written, the published sheet can take a minute or two to
// show it; until then the site keeps offering the private itself. If the row
// still isn't in the sheet after this, the owner removed it: stop.
export const SHEET_CATCH_UP_MS = 10 * 60 * 1000;
// A writer that started but never finished (the server stopped) is retried after this.
export const WRITE_STALE_MS = 2 * 60 * 1000;
// A failed write is retried no sooner than this.
export const WRITE_RETRY_MS = 10 * 60 * 1000;

export interface AutoSlot {
  key: string;
  date: string;
  startTime: string;
  endTime: string;
  location: string;
  trainer: string;
}

export interface AutoMarker {
  slot_key: string;
  state: "writing" | "written" | "failed";
  claim_token: string;
  updated_at: string;
  written_at: string | null;
}

export function sessionStartMs(date: string, startTime: string): number | null {
  const ymd = dateToYmd(date), mins = timeToMins(startTime);
  if (!ymd || mins === null) return null;
  const [y, m, d] = ymd.split("-").map(Number);
  return etWallClockToMs(y, m, d, Math.floor(mins / 60), mins % 60);
}

/**
 * Groups that are inside their last 24 hours and whose time has no private
 * row of that trainer in the sheet at all (an exact one already makes it a
 * paired time; an overlapping one, or one marked unavailable, is the owner's
 * own plan for that hour and is left alone). Sign-ups are checked separately.
 */
export function groupsInWindow(weekly: WeeklySession[], sheetSlots: PrivateSlot[], now: number): AutoSlot[] {
  const out = new Map<string, AutoSlot>();
  for (const w of weekly) {
    if (!w.group.trim()) continue;
    const start = sessionStartMs(w.date, w.startTime);
    if (start === null || now < start - AUTO_OPEN_BEFORE_MS || now >= start) continue;
    const trainer = (w.trainer || "").trim() || OWNER_TRAINER_NAME;
    const key = slotKey(w.date, w.startTime, w.endTime, w.location, trainer);
    if (!key || out.has(key)) continue;
    const s = timeToMins(w.startTime)!, e = timeToMins(w.endTime)!;
    const ymd = dateToYmd(w.date);
    const sheetHasOne = sheetSlots.some((p) => {
      if (dateToYmd(p.date) !== ymd || !trainerNamesMatch((p.trainer || "").trim() || OWNER_TRAINER_NAME, trainer)) return false;
      const ps = timeToMins(p.startTime), pe = timeToMins(p.endTime);
      return ps !== null && pe !== null && ps < e && pe > s;
    });
    if (sheetHasOne) continue;
    out.set(key, { key, date: w.date, startTime: w.startTime, endTime: w.endTime, location: w.location, trainer });
  }
  return [...out.values()];
}

/** Pure decision, given the active bookings and the markers: which to offer now, and which still need their sheet row. */
export function decideAutoPrivates(
  candidates: AutoSlot[],
  activeRows: Parameters<typeof sideOfBooking>[1][],
  markers: AutoMarker[],
  now: number
): { offer: AutoSlot[]; toWrite: AutoSlot[] } {
  const byKey = new Map(markers.map((m) => [m.slot_key, m]));
  const offer: AutoSlot[] = [], toWrite: AutoSlot[] = [];
  for (const c of candidates) {
    const asPair: PairedTime = { key: c.key, date: c.date, startTime: c.startTime, endTime: c.endTime, location: c.location, trainer: c.trainer, groups: [] };
    // A group with anyone signed up (or paying) never opens a private —
    // unless a private is already booked on it (both sides booked after a
    // sheet edit): the private's time stays a real slot, so nothing treats
    // that booking as deleted and the clash is reported.
    const hasGroup = activeRows.some((r) => sideOfBooking(asPair, r) === "group");
    const hasPrivate = activeRows.some((r) => sideOfBooking(asPair, r) === "private");
    if (hasGroup && !hasPrivate) continue;
    const m = byKey.get(c.key);
    const age = (t: string | null) => (t ? now - new Date(t).getTime() : Infinity);
    // Written a while ago and still not in the sheet: the owner removed it.
    // Except while a private is booked on it — a paid booking is never
    // treated as gone because of its auto row (if the sheet is just slow to
    // show the row, that would cancel it). The owner can still cancel it.
    if (m?.state === "written" && age(m.written_at) >= SHEET_CATCH_UP_MS && !hasPrivate) continue;
    offer.push(c);
    if (!m || (m.state === "failed" && age(m.updated_at) >= WRITE_RETRY_MS) || (m.state === "writing" && age(m.updated_at) >= WRITE_STALE_MS)) toWrite.push(c);
  }
  return { offer, toWrite };
}

export function asPrivateSlot(a: AutoSlot): PrivateSlot {
  return { id: `auto-${a.key}`, date: a.date, startTime: a.startTime, endTime: a.endTime, location: a.location, available: true, trainer: a.trainer };
}

/**
 * Sheet private rows the site itself added whose group is no longer at that
 * exact time (the owner moved, retimed, reassigned or deleted it). The row
 * stays in the sheet as a record — nothing is ever deleted — but it isn't
 * offered, unless a private is already booked on it.
 */
export function orphanedAutoRows(weekly: WeeklySession[], sheetSlots: PrivateSlot[], autoKeys: Set<string>, activeRows: Parameters<typeof sideOfBooking>[1][]): Set<string> {
  const groupKeys = new Set(weekly.filter((w) => w.group.trim()).map((w) => slotKey(w.date, w.startTime, w.endTime, w.location, (w.trainer || "").trim() || OWNER_TRAINER_NAME)));
  const out = new Set<string>();
  for (const p of sheetSlots) {
    const key = slotKey(p.date, p.startTime, p.endTime, p.location, (p.trainer || "").trim() || OWNER_TRAINER_NAME);
    if (!key || !autoKeys.has(key) || groupKeys.has(key)) continue;
    const asPair: PairedTime = { key, date: p.date, startTime: p.startTime, endTime: p.endTime, location: p.location, trainer: p.trainer, groups: [] };
    if (activeRows.some((r) => sideOfBooking(asPair, r) === "private")) continue;
    out.add(key);
  }
  return out;
}

export async function planAutoPrivates(weekly: WeeklySession[], sheetSlots: PrivateSlot[], now = Date.now(), excludeRowIds: string[] = []): Promise<{ offer: AutoSlot[]; toWrite: AutoSlot[]; orphaned: Set<string> }> {
  const candidates = groupsInWindow(weekly, sheetSlots, now);
  // Sheet rows within the window the site may have added itself (auto rows
  // only ever exist for sessions within 24 hours of when they were added).
  const soonSheet = sheetSlots.filter((p) => {
    const start = sessionStartMs(p.date, p.startTime);
    return start !== null && start > now && start - now <= AUTO_OPEN_BEFORE_MS;
  });
  const soonKeys = soonSheet.map((p) => slotKey(p.date, p.startTime, p.endTime, p.location, (p.trainer || "").trim() || OWNER_TRAINER_NAME)).filter((k): k is string => !!k);
  if (!candidates.length && !soonKeys.length) return { offer: [], toWrite: [], orphaned: new Set() };
  const keys = [...new Set([...candidates.map((c) => c.key), ...soonKeys])];
  const [rows, markers] = await Promise.all([
    activeRowsOn([...candidates.map((c) => c.date), ...soonSheet.map((p) => p.date)]).then((rs) => rs.filter((r) => !excludeRowIds.includes(r.id))),
    (async () => {
      const { data, error } = await db().from("auto_private_slots").select("slot_key, state, claim_token, updated_at, written_at").in("slot_key", keys);
      if (error) throw new Error(`Auto privates: couldn't read markers (${error.message})`);
      return (data || []) as AutoMarker[];
    })(),
  ]);
  const orphaned = orphanedAutoRows(weekly, soonSheet, new Set(markers.map((m) => m.slot_key)), rows);
  return { ...decideAutoPrivates(candidates, rows, markers, now), orphaned };
}

/** The final private slots: the sheet's minus orphaned auto rows, plus auto-opened ones. */
export function applyAutoPlan(sheetSlots: PrivateSlot[], plan: { offer: AutoSlot[]; orphaned: Set<string> }): PrivateSlot[] {
  const kept = plan.orphaned.size
    ? sheetSlots.filter((p) => !plan.orphaned.has(slotKey(p.date, p.startTime, p.endTime, p.location, (p.trainer || "").trim() || OWNER_TRAINER_NAME) || ""))
    : sheetSlots;
  return plan.offer.length ? [...kept, ...plan.offer.map(asPrivateSlot)] : kept;
}

/**
 * The sheet's private slots plus the auto-opened ones. If anything can't be
 * read, just the sheet's (an auto private is an extra offer; leaving it out
 * for a moment is the safe side).
 */
export async function privateSlotsWithAuto(weekly: WeeklySession[], sheetSlots: PrivateSlot[], now = Date.now()): Promise<PrivateSlot[]> {
  try {
    return applyAutoPlan(sheetSlots, await planAutoPrivates(weekly, sheetSlots, now));
  } catch (err) {
    console.error("Auto privates: couldn't work them out; showing the sheet's privates only:", err);
    return sheetSlots;
  }
}

/**
 * For the schedule syncs (time changes, trainer swaps, deleted sessions):
 * every auto-opened private that counts as a real slot even though its sheet
 * row may not be there yet — written but not yet showing, still being
 * written, or not writable (sheet not shared). Without these, a private
 * booked on one would look deleted from the sheet and be cancelled, or be
 * handed to another trainer. Throws if the list can't be read; the syncs
 * then leave private bookings alone that run.
 */
export async function autoSlotsForSync(weekly: WeeklySession[], sheetSlots: PrivateSlot[], now = Date.now()): Promise<PrivateSlot[]> {
  const { data, error } = await db().from("auto_private_slots").select("slot_key, slot_date, start_time, end_time, location, trainer, state, written_at");
  if (error) throw new Error(`Auto privates: couldn't read the list (${error.message})`);
  const fromList = (data || [])
    .filter((m) => m.state !== "written" || (m.written_at && now - new Date(m.written_at as string).getTime() < SHEET_CATCH_UP_MS))
    .map((m) => ({ key: m.slot_key as string, date: m.slot_date as string, startTime: m.start_time as string, endTime: m.end_time as string, location: m.location as string, trainer: m.trainer as string }));
  // Also worked out afresh from the schedule and bookings, so a private
  // booked on one is covered even if its list row is missing.
  const { offer } = await planAutoPrivates(weekly, sheetSlots, now);
  const byKey = new Map([...fromList, ...offer].map((a) => [a.key, a]));
  return [...byKey.values()].map(asPrivateSlot);
}
