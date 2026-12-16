// Owner's rule (2026-12-17): a row deleted from the schedule sheet never
// cancels, refunds or messages anyone. Rows have been deleted by accident
// before, cancelling and refunding real bookings. Now the owner gets one
// text saying the sheet and the bookings don't match, and fixes it himself:
// puts the row back, or moves/cancels the bookings in the admin.
//
// One text per booking-and-time: not repeated on every sheet edit or daily
// run. Once it's fixed (row back, booking moved or cancelled) and the same
// mismatch happens again later, it texts again.
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { sendAdminSMS, formatDateWithDay } from "@/lib/sms";

let _sb: SupabaseClient | null = null;
function db(): SupabaseClient {
  if (!_sb) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) throw new Error("Supabase not configured");
    _sb = createClient(url, key, { auth: { persistSession: false } });
  }
  return _sb;
}

export interface MismatchBooking {
  id: string;
  type: string;
  booked_date: string | null;
  booked_start_time: string | null;
  booked_end_time?: string | null;
  booked_group?: string | null;
  booked_trainer?: string | null;
  session_details?: string | null;
  parent_name?: string | null;
  kids?: string | null;
}

export const mismatchKey = (r: MismatchBooking) => `${r.id}|${r.booked_date}|${r.booked_start_time}`;

function label(r: MismatchBooking): string {
  const what = r.type === "weekly" ? (r.booked_group || (r.session_details || "").split(" — ")[0].trim() || "Group") : "Private";
  const time = `${r.booked_start_time || "?"}${r.booked_end_time ? `-${r.booked_end_time}` : ""}`;
  const who = (r.kids || "").trim() || (r.parent_name || "").trim() || "a client";
  return `• ${r.booked_date ? formatDateWithDay(r.booked_date) : "?"} ${time} ${what}${r.booked_trainer ? ` (${r.booked_trainer})` : ""}: ${who}`;
}

// A text over 1,600 characters isn't delivered at all, so a long list (a
// whole week deleted by mistake) is cut short with a count.
const MAX_LINES = 12;
function lines<T>(rows: T[], fmt: (r: T) => string): string {
  const shown = rows.slice(0, MAX_LINES).map(fmt);
  if (rows.length > MAX_LINES) shown.push(`…and ${rows.length - MAX_LINES} more (see the admin)`);
  return shown.join("\n").slice(0, 1300);
}

export function mismatchText(rows: MismatchBooking[]): string {
  return `SHEET AND BOOKINGS DON'T MATCH:\n${rows.length === 1 ? "This booking's" : `These ${rows.length} bookings'`} session is no longer on the schedule sheet:\n${lines(rows, label)}\n` +
    `Nothing was cancelled, refunded or sent to anyone. Put the row back, or move/cancel ${rows.length === 1 ? "it" : "them"} in the admin.`;
}

/**
 * Texts the owner about bookings whose session row is gone from the sheet.
 * `complete` = this run read the sheet reliably enough to say which
 * mismatches are fixed; only then are old alerts cleared (so a flaky read
 * never causes a repeat text). Changes no booking. Never throws.
 */
export async function notifySheetMismatches(bookings: MismatchBooking[], opts: { complete: boolean }): Promise<{ texted: number }> {
  try {
    const sb = db();
    const { data: alerted, error } = await sb.from("sheet_mismatch_alerts").select("alert_key");
    // If the "already texted" list can't be read, text anyway (a repeat text
    // beats a missed one) and don't touch the list.
    if (error) {
      console.error("Sheet mismatch alerts unreadable; texting without the once-only check:", error.message);
      if (bookings.length) await sendAdminSMS(mismatchText(bookings));
      return { texted: bookings.length };
    }
    const already = new Set((alerted || []).map((a) => a.alert_key as string));
    const fresh: MismatchBooking[] = [];
    for (const r of bookings) {
      const key = mismatchKey(r);
      if (already.has(key)) continue;
      // Claim it first, so two runs at once send one text.
      const { error: insErr } = await sb.from("sheet_mismatch_alerts").insert({ alert_key: key });
      if (!insErr) fresh.push(r);
    }
    if (fresh.length) await sendAdminSMS(mismatchText(fresh));
    if (opts.complete) {
      const current = new Set(bookings.map(mismatchKey));
      const fixed = [...already].filter((k) => !k.startsWith(REVIEW_PREFIX) && !current.has(k));
      if (fixed.length) await sb.from("sheet_mismatch_alerts").delete().in("alert_key", fixed);
    }
    return { texted: fresh.length };
  } catch (err) {
    console.error("Sheet mismatch alert failed:", err);
    return { texted: 0 };
  }
}

const REVIEW_PREFIX = "review|";

/**
 * The sync's "needs manual review" text (bookings that don't match their
 * row and it isn't certain which row they belong to): sent once per case,
 * not on every sheet edit, same rule as above. Never throws.
 */
export async function notifySheetReview(items: { date: string; group: string; regCount: number }[], opts: { complete: boolean }): Promise<void> {
  const keyOf = (a: { date: string; group: string }) => `${REVIEW_PREFIX}${a.date}|${a.group}`;
  const text = (list: typeof items) => `NEEDS MANUAL REVIEW:\nThese bookings don't match their session's row on the sheet, and it isn't certain which row they belong to (or the row looks mid-edit or renamed):\n${lines(list, (a) => `• ${a.date} "${a.group}" — ${a.regCount} booking${a.regCount !== 1 ? "s" : ""}`)}\nNothing was cancelled, refunded or moved. Check them in the admin dashboard.`;
  try {
    const sb = db();
    const { data: alerted, error } = await sb.from("sheet_mismatch_alerts").select("alert_key");
    if (error) {
      if (items.length) await sendAdminSMS(text(items));
      return;
    }
    const already = new Set((alerted || []).map((a) => a.alert_key as string).filter((k) => k.startsWith(REVIEW_PREFIX)));
    const fresh: typeof items = [];
    for (const a of items) {
      if (already.has(keyOf(a))) continue;
      const { error: insErr } = await sb.from("sheet_mismatch_alerts").insert({ alert_key: keyOf(a) });
      if (!insErr) fresh.push(a);
    }
    if (fresh.length) await sendAdminSMS(text(fresh));
    if (opts.complete) {
      const current = new Set(items.map(keyOf));
      const fixed = [...already].filter((k) => !current.has(k));
      if (fixed.length) await sb.from("sheet_mismatch_alerts").delete().in("alert_key", fixed);
    }
  } catch (err) {
    console.error("Sheet review alert failed:", err);
  }
}
