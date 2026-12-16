// The parts of auto-opened privates (auto-private.ts) that the routes call:
// the booking check that counts an auto-opened private as offered, and
// starting the sheet write once the response has gone out.
import { after } from "next/server";
import { getWeeklySchedule, getPrivateSlots, isPrivateWindowOfferedByTrainer, type WeeklySession, type PrivateSlot } from "@/lib/sheets";
import { planAutoPrivates, asPrivateSlot, applyAutoPlan, sessionStartMs, AUTO_OPEN_BEFORE_MS, type AutoSlot } from "@/lib/auto-private";
import { activeRowsOn } from "@/lib/paired-db";
import { findPairedTimes, pairsTakenBy, sideOfBooking, type SlotBooking } from "@/lib/paired-times";
import { writeAutoPrivateRows } from "@/lib/auto-private-sheet";

/** Run the sheet write after the response (no wait for the visitor); outside a request, just start it. */
export function writeLater(slots: AutoSlot[]): void {
  if (!slots.length) return;
  try {
    after(() => writeAutoPrivateRows(slots));
  } catch {
    void writeAutoPrivateRows(slots);
  }
}

/**
 * The sheet's private slots plus the auto-opened ones, and (when asked) the
 * sheet rows that still need writing are queued for after the response.
 */
export async function privateSlotsForBooking(opts: { weekly?: WeeklySession[]; sheetSlots?: PrivateSlot[]; write?: boolean } = {}): Promise<PrivateSlot[]> {
  const [weekly, sheetSlots] = await Promise.all([
    opts.weekly ?? getWeeklySchedule({ noCache: true }),
    opts.sheetSlots ?? getPrivateSlots({ noCache: true }),
  ]);
  try {
    const plan = await planAutoPrivates(weekly, sheetSlots);
    if (opts.write) writeLater(plan.toWrite);
    return applyAutoPlan(sheetSlots, plan);
  } catch (err) {
    console.error("Auto privates: couldn't work them out; using the sheet's privates only:", err);
    return sheetSlots;
  }
}

/** isPrivateWindowOfferedByTrainer, with auto-opened privates counted as offered. */
export async function isPrivateWindowOffered(date: string, startTime: string, endTime: string, location: string, trainer: string, slots?: PrivateSlot[]): Promise<boolean> {
  return isPrivateWindowOfferedByTrainer(date, startTime, endTime, location, trainer, slots ?? await privateSlotsForBooking({ write: true }));
}

/** Daily sweep (and admin sync): write any rows still missing. Never throws. */
export async function writeMissingAutoPrivateRows(): Promise<void> {
  try {
    const [weekly, sheetSlots] = await Promise.all([getWeeklySchedule({ noCache: true }), getPrivateSlots({ noCache: true })]);
    const { toWrite } = await planAutoPrivates(weekly, sheetSlots);
    if (toWrite.length) await writeAutoPrivateRows(toWrite);
  } catch (err) {
    console.error("Auto privates: sweep failed:", err);
  }
}

/**
 * For the owner's "new booking" text: a line saying the booking closed the
 * other side of a paired time, when it was made inside the last 24 hours
 * before the session ("Booked within 24 hrs: group closed" / "private
 * closed"). Nothing for a booking made earlier, or one that didn't close
 * anything (a second group player, an unpaired time). Never throws.
 */
export async function closedSideNote(sessions: SlotBooking[], now = Date.now()): Promise<string> {
  try {
    const soon = sessions.filter((s) => {
      const start = sessionStartMs(s.date || "", s.startTime || "");
      return start !== null && start > now && start - now <= AUTO_OPEN_BEFORE_MS;
    });
    if (!soon.length) return "";
    const [weekly, sheetSlots] = await Promise.all([getWeeklySchedule({ noCache: true }), getPrivateSlots({ noCache: true })]);
    const rows = await activeRowsOn(soon.map((s) => s.date || ""));
    const lines: string[] = [];
    for (const s of soon) {
      if (s.type === "weekly") {
        // Only the first group player closes the private. With exactly one
        // player on the group (this booking), was a private open without it?
        const sheetPairs = findPairedTimes(weekly, sheetSlots);
        const probe = pairsTakenBy(sheetPairs, s)[0]?.pair
          ?? { key: "", date: s.date || "", startTime: s.startTime || "", endTime: s.endTime || "", location: "", trainer: s.trainer || "", groups: [] };
        const groupRows = rows.filter((r) => sideOfBooking(probe, r) === "group");
        if (groupRows.length !== 1 || rows.some((r) => sideOfBooking(probe, r) === "private")) continue;
        const auto = await planAutoPrivates(weekly, sheetSlots, now, [groupRows[0].id]);
        const pairs = findPairedTimes(weekly, [...sheetSlots, ...auto.offer.map(asPrivateSlot)]);
        if (pairsTakenBy(pairs, s).length) lines.push(`${s.date} ${s.startTime}: private closed`);
      } else {
        const pairs = findPairedTimes(weekly, await privateSlotsForBooking({ weekly, sheetSlots }));
        if (pairsTakenBy(pairs, s).some((t) => t.side === "private")) lines.push(`${s.date} ${s.startTime}: group closed`);
      }
    }
    if (!lines.length) return "";
    return lines.length === 1 && soon.length === 1
      ? `\nBooked within 24 hrs: ${lines[0].split(": ").pop()}`
      : `\nBooked within 24 hrs:\n${lines.join("\n")}`;
  } catch (err) {
    console.error("Closed-side note failed:", err);
    return "";
  }
}
