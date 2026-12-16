// Paired times (owner's rule, 2026-12-16): when the Google Sheet has a group
// session and an available private slot on the same date, start time, end
// time, location and trainer, the two are one "paired time". Whichever side
// is booked first takes it: a booked private removes every group at that
// time, and a group with at least one player removes the private. The other
// side comes back only when everyone on the taken side is cancelled, removed
// or moved away. Clients and trainers never see that a time is paired; only
// the owner does (admin "Paired times" tab and the "Paired" tag on cards).
//
// This file is pure (no database), so the admin page can use it too. The
// booking guard, the schedule filter and the clash text live in
// paired-times-server.ts.
import type { WeeklySession, PrivateSlot } from "@/lib/sheets";
import { normalizeTrainerNameForComparison, trainerNamesMatch, OWNER_TRAINER_NAME } from "@/lib/trainers";

export type PairSide = "group" | "private";

export interface PairedTime {
  key: string;
  date: string;       // as written in the sheet, e.g. "January 8, 2027" (bookings store the same text)
  startTime: string;
  endTime: string;
  location: string;
  trainer: string;
  groups: string[];   // every group at that time (double/triple groups count as one side)
}

export function timeToMins(t: string | null | undefined): number | null {
  const m = (t || "").match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (!m) return null;
  let h = parseInt(m[1]);
  if (m[3].toUpperCase() === "PM" && h !== 12) h += 12;
  if (m[3].toUpperCase() === "AM" && h === 12) h = 0;
  return h * 60 + parseInt(m[2]);
}

// "January 8, 2027" or "2027-01-08" → "2027-01-08"; null when unreadable.
export function dateToYmd(d: string | null | undefined): string | null {
  const s = (d || "").trim();
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  const parsed = new Date(`${s} 12:00:00`);
  if (!s || isNaN(parsed.getTime())) return null;
  return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, "0")}-${String(parsed.getDate()).padStart(2, "0")}`;
}

const norm = (s: string | null | undefined) => (s || "").toLowerCase().replace(/\s+/g, " ").trim();
const trainerOf = (t: string | null | undefined) => (t || "").trim() || OWNER_TRAINER_NAME;

export function slotKey(date: string, startTime: string, endTime: string, location: string, trainer: string): string | null {
  const ymd = dateToYmd(date), s = timeToMins(startTime), e = timeToMins(endTime);
  if (!ymd || s === null || e === null || e <= s || !norm(location)) return null;
  return `${ymd}|${s}|${e}|${norm(location)}|${normalizeTrainerNameForComparison(trainerOf(trainer))}`;
}

/** Every paired time in the sheets: a group and an available private slot matching on all five. */
export function findPairedTimes(weekly: WeeklySession[], privateSlots: PrivateSlot[]): PairedTime[] {
  const privateKeys = new Set<string>();
  for (const p of privateSlots) {
    if (!p.available) continue;
    const k = slotKey(p.date, p.startTime, p.endTime, p.location, p.trainer);
    if (k) privateKeys.add(k);
  }
  const pairs = new Map<string, PairedTime>();
  for (const w of weekly) {
    if (!w.group.trim()) continue;
    const k = slotKey(w.date, w.startTime, w.endTime, w.location, w.trainer || "");
    if (!k || !privateKeys.has(k)) continue;
    const existing = pairs.get(k);
    if (existing) { if (!existing.groups.includes(w.group)) existing.groups.push(w.group); continue; }
    pairs.set(k, { key: k, date: w.date, startTime: w.startTime, endTime: w.endTime, location: w.location, trainer: trainerOf(w.trainer), groups: [w.group] });
  }
  return [...pairs.values()];
}

/** The booking fields the pair rule looks at (a registrations row, or a booking being made). */
export interface SlotBooking {
  type: string;
  date: string | null | undefined;
  startTime: string | null | undefined;
  endTime?: string | null | undefined;
  trainer: string | null | undefined;
}

export const isPrivateBookingType = (type: string) => type === "private" || type === "group-private";

function sameDay(a: string | null | undefined, b: string | null | undefined) {
  const x = dateToYmd(a);
  return !!x && x === dateToYmd(b);
}

/** Which side of this pair a booking takes, or null when it isn't on the pair at all. */
export function sideOfBooking(pair: PairedTime, b: SlotBooking): PairSide | null {
  if (!sameDay(b.date, pair.date) || !trainerNamesMatch(trainerOf(b.trainer), pair.trainer)) return null;
  const ps = timeToMins(pair.startTime)!, pe = timeToMins(pair.endTime)!;
  if (b.type === "weekly") {
    // Any group of this trainer starting at the pair's time: the trainer can
    // only run one group hour at a time, so it is one of the pair's groups.
    return timeToMins(b.startTime) === ps ? "group" : null;
  }
  if (isPrivateBookingType(b.type)) {
    // A private window can cover several sheet slots (e.g. 3:00-5:00 over a
    // 4:00-5:00 pair): any overlap with the pair's hour takes it.
    const s = timeToMins(b.startTime), e = timeToMins(b.endTime);
    if (s === null || e === null) return null;
    return s < pe && e > ps ? "private" : null;
  }
  return null;
}

/** Pairs a booking would take, each with the side it takes. */
export function pairsTakenBy(pairs: PairedTime[], b: SlotBooking): { pair: PairedTime; side: PairSide }[] {
  const out: { pair: PairedTime; side: PairSide }[] = [];
  for (const pair of pairs) {
    const side = sideOfBooking(pair, b);
    if (side) out.push({ pair, side });
  }
  return out;
}

export interface PairRow extends SlotBooking { id: string; parentName?: string | null; kids?: string | null; players?: number | null }

export interface PairState {
  pair: PairedTime;
  groupRows: PairRow[];
  privateRows: PairRow[];
  status: "open" | "group" | "private" | "clash";
}

/** Who holds each pair, from the active bookings (confirmed, or held while someone is paying). */
export function pairStates(pairs: PairedTime[], activeRows: PairRow[]): PairState[] {
  return pairs.map((pair) => {
    const groupRows: PairRow[] = [], privateRows: PairRow[] = [];
    for (const r of activeRows) {
      const side = sideOfBooking(pair, r);
      if (side === "group") groupRows.push(r);
      else if (side === "private") privateRows.push(r);
    }
    const status = groupRows.length && privateRows.length ? "clash" : groupRows.length ? "group" : privateRows.length ? "private" : "open";
    return { pair, groupRows, privateRows, status };
  });
}

/**
 * The schedule with the taken side of each pair removed: a taken private
 * removes the pair's groups, a group with players removes the private slot.
 * Nothing else changes, so the page looks exactly as if the sheet only had
 * the side that's still open.
 */
export function hideTakenSides(weekly: WeeklySession[], privateSlots: PrivateSlot[], states: PairState[]): { weekly: WeeklySession[]; privateSlots: PrivateSlot[] } {
  const hideGroupsOf = states.filter((s) => s.privateRows.length > 0).map((s) => s.pair.key);
  const hidePrivateOf = new Set(states.filter((s) => s.groupRows.length > 0).map((s) => s.pair.key));
  const hideGroups = new Set(hideGroupsOf);
  return {
    weekly: hideGroups.size ? weekly.filter((w) => { const k = slotKey(w.date, w.startTime, w.endTime, w.location, w.trainer || ""); return !k || !hideGroups.has(k); }) : weekly,
    privateSlots: hidePrivateOf.size ? privateSlots.filter((p) => { const k = slotKey(p.date, p.startTime, p.endTime, p.location, p.trainer); return !k || !hidePrivateOf.has(k); }) : privateSlots,
  };
}

/** For the admin cards: is this booking on a paired time? */
export function isOnPairedTime(pairs: PairedTime[], b: SlotBooking): boolean {
  return pairs.some((p) => sideOfBooking(p, b) !== null);
}
