// Adds an auto-opened private (auto-private.ts) to the Private Slots tab of
// the schedule spreadsheet, in its date/time place — the way the owner does
// it by hand: a new row inserted between the rows before and after it.
//
// Promise to the owner (2026-12-17): no existing row is ever deleted or
// changed. Only ONE kind of change is ever sent to Google: insert one new,
// empty row and fill that new row — both in a single request, so nothing can
// land in between (if the sheet changed under it, the whole request lands on
// the new row only). Afterwards every other row is read back and compared
// with before; any difference (the owner editing at that very moment) is
// texted to the owner, never "fixed".
import { db } from "@/lib/paired-db";
import { getSheetMeta, getValuesRendered, batchUpdate, a1Quote } from "@/lib/sheets-write";
import { sendAdminSMS } from "@/lib/sms";
import { isRateLimited } from "@/lib/supabase";
import { dateToYmd, timeToMins } from "@/lib/paired-times";
import { trainerNamesMatch } from "@/lib/trainers";
import { formatTrainerForDisplay } from "@/lib/trainers";
import type { AutoSlot, AutoMarker } from "@/lib/auto-private";
import { WRITE_RETRY_MS, WRITE_STALE_MS } from "@/lib/auto-private";

export const EXPECTED_HEADER = ["Date", "Start Time", "End Time", "Location", "Available", "Day of Week", "Trainer"];
const COLS = EXPECTED_HEADER.length;

/** The schedule spreadsheet and the Private Slots tab, from the CSV link the site already reads. */
export function privateSlotsSheetIds(): { spreadsheetId: string; sheetId: number } | null {
  const url = process.env.SHEET_CSV_PRIVATE_SLOTS || "";
  const id = url.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/)?.[1];
  const gid = url.match(/[?&#]gid=(\d+)/)?.[1];
  return id && gid !== undefined ? { spreadsheetId: id, sheetId: Number(gid) } : null;
}

const norm = (v: unknown) => String(v ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const rowKey = (r: unknown[]) => {
  const ymd = dateToYmd(String(r[0] ?? "")), s = timeToMins(String(r[1] ?? ""));
  return ymd && s !== null ? `${ymd}|${String(s).padStart(4, "0")}` : null;
};
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// Google's date serial: days since Dec 30, 1899. Times are fractions of a day.
function dateSerial(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000);
}

type Cell = { userEnteredValue: { stringValue?: string; numberValue?: number; boolValue?: boolean } };

/**
 * The new row's cells, each the same KIND of value as the row it's placed
 * next to: a real date cell gets a date, text gets the same text the owner
 * types, a checkbox gets true. Formatting comes from that row too (insert
 * inherits it), so the new row looks like the owner's own.
 */
export function buildCells(slot: AutoSlot, template: unknown[]): Cell[] {
  const ymd = dateToYmd(slot.date)!;
  const [y, m, d] = ymd.split("-").map(Number);
  const day = DAY_NAMES[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  const text = [slot.date, slot.startTime, slot.endTime, slot.location, "TRUE", day, slot.trainer];
  const numbers: (number | null)[] = [dateSerial(ymd), timeToMins(slot.startTime)! / 1440, timeToMins(slot.endTime)! / 1440, null, null, null, null];
  return text.map((t, i) => {
    const kind = typeof template[i];
    if (i === 4 && kind === "boolean") return { userEnteredValue: { boolValue: true } };
    if (kind === "number" && numbers[i] !== null) return { userEnteredValue: { numberValue: numbers[i]! } };
    return { userEnteredValue: { stringValue: t } };
  });
}

/** Where the new row goes: right after the last row dated at or before it (0-based sheet row index). */
export function insertIndexFor(slot: AutoSlot, rows: unknown[][]): number {
  const want = rowKey([slot.date, slot.startTime])!;
  let last = 0; // header row
  for (let i = 1; i < rows.length; i++) {
    const k = rowKey(rows[i] || []);
    if (k && k <= want) last = i;
  }
  return last + 1;
}

export function findExisting(slot: AutoSlot, rows: unknown[][]): number {
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i] || [];
    if (dateToYmd(String(r[0] ?? "")) === dateToYmd(slot.date) && timeToMins(String(r[1] ?? "")) === timeToMins(slot.startTime)
      && timeToMins(String(r[2] ?? "")) === timeToMins(slot.endTime) && norm(r[3]) === norm(slot.location)
      && trainerNamesMatch(String(r[6] ?? ""), slot.trainer)) return i;
  }
  return -1;
}

const sameRow = (a: unknown[] = [], b: unknown[] = []) => {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) if (String(a[i] ?? "") !== String(b[i] ?? "")) return false;
  return true;
};

/** Every row other than the inserted one is exactly as before, just moved down one if it was below. */
export function othersUnchanged(before: unknown[][], after: unknown[][], at: number): boolean {
  // Our row is never blank, so the sheet has exactly one more row than before.
  if (after.length !== before.length + 1) return false;
  for (let i = 0; i < before.length; i++) {
    if (!sameRow(before[i], after[i < at ? i : i + 1])) return false;
  }
  return true;
}

export async function insertAutoPrivateRow(slot: AutoSlot): Promise<{ row: number; already: boolean; verified: boolean }> {
  const ids = privateSlotsSheetIds();
  if (!ids) throw new Error("Can't tell which spreadsheet the Private Slots tab is in (SHEET_CSV_PRIVATE_SLOTS)");
  const tab = (await getSheetMeta(ids.spreadsheetId)).find((t) => t.sheetId === ids.sheetId);
  if (!tab) throw new Error("The Private Slots tab wasn't found in the schedule spreadsheet");
  const range = `${a1Quote(tab.title)}!A:${String.fromCharCode(64 + COLS)}`;
  const [shown, raw] = await Promise.all([
    getValuesRendered(ids.spreadsheetId, range, "FORMATTED_VALUE"),
    getValuesRendered(ids.spreadsheetId, range, "UNFORMATTED_VALUE"),
  ]);
  const header = (shown[0] || []).map((h) => String(h ?? "").trim());
  if (EXPECTED_HEADER.some((h, i) => norm(header[i]) !== norm(h))) {
    throw new Error(`The Private Slots columns aren't the expected ones (${header.join(", ")}); nothing was added`);
  }
  const existing = findExisting(slot, shown);
  if (existing >= 0) return { row: existing + 1, already: true, verified: true };

  const at = insertIndexFor(slot, shown);
  const template = raw[at - 1 >= 1 ? at - 1 : at] || raw[1] || [];
  await batchUpdate(ids.spreadsheetId, [
    // A brand-new empty row; everything at or below `at` moves down by one, untouched.
    { insertDimension: { range: { sheetId: ids.sheetId, dimension: "ROWS", startIndex: at, endIndex: at + 1 }, inheritFromBefore: at > 1 } },
    // Fill ONLY that new row.
    { updateCells: { start: { sheetId: ids.sheetId, rowIndex: at, columnIndex: 0 }, rows: [{ values: buildCells(slot, template) }], fields: "userEnteredValue" } },
  ]);

  const after = await getValuesRendered(ids.spreadsheetId, range, "FORMATTED_VALUE");
  const ours = after[at] || [];
  const placed = dateToYmd(String(ours[0] ?? "")) === dateToYmd(slot.date) && timeToMins(String(ours[1] ?? "")) === timeToMins(slot.startTime)
    && norm(ours[3]) === norm(slot.location) && trainerNamesMatch(String(ours[6] ?? ""), slot.trainer);
  return { row: at + 1, already: false, verified: placed && othersUnchanged(shown, after, at) };
}

/**
 * Writes the rows that still need writing. Each one is claimed first in the
 * database, so with many visitors at once exactly one of them writes it.
 * Never throws (runs after the page has answered).
 */
export async function writeAutoPrivateRows(slots: AutoSlot[]): Promise<void> {
  const sb = db();
  for (const slot of slots) {
    try {
      const token = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const fresh = { slot_key: slot.key, slot_date: slot.date, start_time: slot.startTime, end_time: slot.endTime, location: slot.location, trainer: slot.trainer, state: "writing", claim_token: token, updated_at: nowIso };
      const ins = await sb.from("auto_private_slots").insert(fresh);
      if (ins.error) {
        if (ins.error.code !== "23505") throw new Error(ins.error.message);
        const { data: m } = await sb.from("auto_private_slots").select("slot_key, state, claim_token, updated_at, written_at").eq("slot_key", slot.key).maybeSingle();
        const marker = m as AutoMarker | null;
        if (!marker) continue;
        const age = Date.now() - new Date(marker.updated_at).getTime();
        const retake = (marker.state === "failed" && age >= WRITE_RETRY_MS) || (marker.state === "writing" && age >= WRITE_STALE_MS);
        if (!retake) continue;
        const { data: took } = await sb.from("auto_private_slots").update({ state: "writing", claim_token: token, updated_at: nowIso })
          .eq("slot_key", slot.key).eq("claim_token", marker.claim_token).select("slot_key");
        if (!took || took.length === 0) continue;
      }
      try {
        const r = await insertAutoPrivateRow(slot);
        await sb.from("auto_private_slots").update({ state: "written", written_at: new Date().toISOString(), updated_at: new Date().toISOString(), sheet_row: r.row, last_error: null })
          .eq("slot_key", slot.key).eq("claim_token", token);
        if (!r.verified) {
          await sendAdminSMS(`Auto-opened private added to the Private Slots sheet at row ${r.row} (${slot.date} ${slot.startTime}-${slot.endTime}, ${formatTrainerForDisplay(slot.trainer)}, ${slot.location}), but the sheet changed while it was being added (were you editing it?). Nothing was removed; please check that spot.`).catch(() => {});
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await sb.from("auto_private_slots").update({ state: "failed", updated_at: new Date().toISOString(), last_error: message.slice(0, 500) })
          .eq("slot_key", slot.key).eq("claim_token", token);
        console.error("Auto private: couldn't add the sheet row:", message);
        // At most one text a day about this, however many privates hit it.
        if (!(await isRateLimited("auto-private-sheet-failed", 1, 24 * 60 * 60 * 1000).catch(() => true))) {
          const shareHint = /\b403\b|permission/i.test(message) ? " The site's Google account needs edit access: share the schedule sheet with mesa-calendar@mesa-basketball.iam.gserviceaccount.com." : "";
          await sendAdminSMS(`Couldn't add an auto-opened private to the Private Slots sheet (${slot.date} ${slot.startTime}, ${formatTrainerForDisplay(slot.trainer)}). It's still offered on the site; the site will keep trying.${shareHint}`).catch(() => {});
        }
      }
    } catch (err) {
      console.error("Auto private: write step failed:", err);
    }
  }
}
