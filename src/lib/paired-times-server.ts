// Server side of paired times (see paired-times.ts for the rule itself).
//
// Three jobs:
// 1. guardPairedBooking — called by every path that puts a booking ONTO a
//    time (new booking, client reschedule, admin reschedule) right after its
//    own "is it still free" checks. It takes the pair's lock row
//    (paired_time_claims) for its side and then re-checks the real bookings
//    while holding it, so two people booking the two sides at the same moment
//    can never both succeed, and a booking made before this feature existed
//    still blocks the other side.
// 2. pairedScheduleFilter — /api/schedule hides the taken side, for clients
//    and for the admin reschedule picker alike.
// 3. checkPairedTimeClashes — a sheet edit can still move people onto both
//    sides (the sheet always wins and nothing is ever cancelled for it); the
//    owner gets one text per clash.
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { getWeeklySchedule, getPrivateSlots, type WeeklySession, type PrivateSlot } from "@/lib/sheets";
import { pendingPaymentGraceFilter } from "@/lib/supabase";
import { fetchAllRows } from "@/lib/fetch-all";
import { sendAdminSMS } from "@/lib/sms";
import { todayET } from "@/lib/et-time";
import { formatTrainerForDisplay } from "@/lib/trainers";
import {
  findPairedTimes, pairStates, pairsTakenBy, sideOfBooking, hideTakenSides, dateToYmd,
  type PairedTime, type PairRow, type PairSide, type PairState, type SlotBooking,
} from "@/lib/paired-times";

let _sb: SupabaseClient | null = null;
function db(): SupabaseClient {
  if (!_sb) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) throw new Error("Supabase not configured");
    _sb = createClient(url, key, { auth: { persistSession: false } });
  }
  return _sb;
}

// How long a fresh claim counts on its own, before its booking row exists.
// The booking row is written within seconds of the claim in the same request.
export const CLAIM_FRESH_MS = 2 * 60 * 1000;

export async function loadPairedTimes(sheets?: { weekly?: WeeklySession[]; privateSlots?: PrivateSlot[] }): Promise<PairedTime[]> {
  const [weekly, privateSlots] = await Promise.all([
    sheets?.weekly ?? getWeeklySchedule({ noCache: true }),
    sheets?.privateSlots ?? getPrivateSlots({ noCache: true }),
  ]);
  return findPairedTimes(weekly, privateSlots);
}

/**
 * Active bookings (confirmed, or held while someone is paying) on the given
 * sheet dates. For past dates ("past"): the sessions that took place —
 * confirmed or no-show (a no-show still took the time).
 */
async function activeRowsOn(dates: string[], past = false): Promise<PairRow[]> {
  const unique = [...new Set(dates)];
  if (!unique.length) return [];
  const sb = db();
  const { data, error } = await fetchAllRows(() => {
    const q = sb
      .from("registrations")
      .select("id, type, booked_date, booked_start_time, booked_end_time, booked_trainer, parent_name, kids, total_participants")
      .in("type", ["weekly", "private", "group-private"])
      .in("booked_date", unique);
    return past ? q.in("status", ["confirmed", "no_show"]) : q.or(pendingPaymentGraceFilter());
  });
  // Fail closed: the guard and the schedule filter would otherwise treat an
  // unreadable database as "nobody booked", which opens both sides.
  if (error) throw new Error(`Paired times: couldn't read bookings (${error.message})`);
  return (data || []).map((r) => ({
    id: r.id as string,
    type: r.type as string,
    date: r.booked_date as string,
    startTime: r.booked_start_time as string,
    endTime: r.booked_end_time as string,
    trainer: r.booked_trainer as string,
    parentName: r.parent_name as string,
    kids: r.kids as string,
    players: r.total_participants as number,
  }));
}

export async function getPairStates(pairs: PairedTime[], opts: { past?: boolean } = {}): Promise<PairState[]> {
  if (!pairs.length) return [];
  return pairStates(pairs, await activeRowsOn(pairs.map((p) => p.date), !!opts.past));
}

async function sideIsBooked(pair: PairedTime, side: PairSide, excludeId?: string): Promise<boolean> {
  const rows = await activeRowsOn([pair.date]);
  return rows.some((r) => r.id !== excludeId && sideOfBooking(pair, r) === side);
}

type Claim = { pair: PairedTime; token: string; inserted: boolean };

async function claimSide(pair: PairedTime, side: PairSide, excludeId?: string): Promise<Claim | null> {
  const sb = db();
  const other: PairSide = side === "group" ? "private" : "group";
  for (let attempt = 0; attempt < 4; attempt++) {
    let held: Claim | null = null;
    const token = crypto.randomUUID();
    const ins = await sb.from("paired_time_claims").insert({ pair_key: pair.key, side, claim_token: token, claimed_at: new Date().toISOString() });
    if (!ins.error) {
      held = { pair, token, inserted: true };
    } else if (ins.error.code === "23505") {
      const { data: row, error } = await sb.from("paired_time_claims").select("side, claim_token, claimed_at").eq("pair_key", pair.key).maybeSingle();
      if (error) throw new Error(`Paired times: couldn't read the claim (${error.message})`);
      if (!row) continue; // released between our insert and read: try again
      if (row.side === side) {
        // Same side (more group sign-ups): refresh it under a NEW token, but
        // only if it's still the same claim. The new token matters: a request
        // for the other side that read this claim as stale a moment ago
        // deletes by the old token, so after this refresh its delete misses
        // and it reads the claim again (fresh now) instead of taking it over.
        const { data: upd } = await sb.from("paired_time_claims").update({ claim_token: token, claimed_at: new Date().toISOString() })
          .eq("pair_key", pair.key).eq("claim_token", row.claim_token).select("pair_key");
        if (!upd || upd.length === 0) continue;
        held = { pair, token, inserted: false };
      } else {
        const fresh = Date.now() - new Date(row.claimed_at as string).getTime() < CLAIM_FRESH_MS;
        if (fresh || await sideIsBooked(pair, other, excludeId)) return null;
        // The other side's claim has nothing behind it any more: take it over.
        await sb.from("paired_time_claims").delete().eq("pair_key", pair.key).eq("claim_token", row.claim_token);
        continue;
      }
    } else {
      throw new Error(`Paired times: couldn't claim (${ins.error.message})`);
    }
    // Holding the claim, nobody can add a booking to the other side now, so
    // this re-check against the real bookings is final.
    if (await sideIsBooked(pair, other, excludeId)) {
      if (held.inserted) await sb.from("paired_time_claims").delete().eq("pair_key", pair.key).eq("claim_token", held.token);
      return null;
    }
    return held;
  }
  return null;
}

async function releaseClaims(claims: Claim[]) {
  const sb = db();
  for (const c of claims) if (c.inserted) await sb.from("paired_time_claims").delete().eq("pair_key", c.pair.key).eq("claim_token", c.token);
}

/**
 * Null when the bookings may go ahead, otherwise the reason they can't.
 * `excludeRegistrationId` is the booking being moved (it never blocks itself).
 * Throws when the check can't be completed; callers treat that as "not available".
 */
export async function guardPairedBooking(
  bookings: SlotBooking[],
  opts: { excludeRegistrationId?: string; pairs?: PairedTime[]; admin?: boolean } = {}
): Promise<string | null> {
  const pairs = opts.pairs ?? await loadPairedTimes();
  if (!pairs.length) return null;
  const wanted = new Map<string, { pair: PairedTime; side: PairSide }>();
  for (const b of bookings) {
    for (const t of pairsTakenBy(pairs, b)) {
      const seen = wanted.get(t.pair.key);
      if (seen && seen.side !== t.side) return opts.admin
        ? `${t.pair.date} ${t.pair.startTime}-${t.pair.endTime} is a paired time: its group and private can't both be booked.`
        : "This session may have just been booked. Please refresh the page and try again.";
      wanted.set(t.pair.key, t);
    }
  }
  const held: Claim[] = [];
  for (const { pair, side } of wanted.values()) {
    const c = await claimSide(pair, side, opts.excludeRegistrationId);
    if (!c) {
      await releaseClaims(held);
      return opts.admin
        ? `${pair.date} ${pair.startTime}-${pair.endTime} is a paired time and its ${side === "group" ? "private" : "group"} is already booked, so the ${side} isn't available. It opens again if that booking is cancelled or moved.`
        : "This session may have just been booked. Please refresh the page and try again.";
    }
    held.push(c);
  }
  return null;
}

/** /api/schedule: the sheet rows minus the taken side of each paired time. */
export async function pairedScheduleFilter(weekly: WeeklySession[], privateSlots: PrivateSlot[]): Promise<{ weekly: WeeklySession[]; privateSlots: PrivateSlot[] }> {
  // Yesterday onward: the schedule (and the admin picker's one-day lookback) never shows older dates.
  const t = todayET(), y = new Date(Date.UTC(t.year, t.month - 1, t.day - 1));
  const fromYmd = y.toISOString().slice(0, 10);
  const pairs = findPairedTimes(weekly, privateSlots).filter((p) => (dateToYmd(p.date) || "") >= fromYmd);
  if (!pairs.length) return { weekly, privateSlots };
  return hideTakenSides(weekly, privateSlots, await getPairStates(pairs));
}

function todayYmd(): string {
  const t = todayET();
  return `${t.year}-${String(t.month).padStart(2, "0")}-${String(t.day).padStart(2, "0")}`;
}

export function isUpcomingPair(pair: PairedTime): boolean {
  const ymd = dateToYmd(pair.date);
  return !!ymd && ymd >= todayYmd();
}

function who(rows: PairRow[]): string {
  return rows.map((r) => (r.kids || "").trim() || (r.parentName || "").trim() || "someone").join(", ");
}

/**
 * Texts the owner once for each upcoming paired time where both sides are
 * booked. Changes no booking. Run after every schedule sync.
 */
export async function checkPairedTimeClashes(): Promise<{ clashes: number; texted: number }> {
  const pairs = (await loadPairedTimes()).filter(isUpcomingPair);
  const states = await getPairStates(pairs);
  const clashes = states.filter((s) => s.status === "clash");
  const sb = db();
  const { data: alerted, error } = await sb.from("paired_time_clash_alerts").select("pair_key");
  if (error) throw new Error(`Paired times: couldn't read clash alerts (${error.message})`);
  const already = new Set((alerted || []).map((a) => a.pair_key as string));
  let texted = 0;
  for (const s of clashes) {
    if (already.has(s.pair.key)) continue;
    // Claim the alert first, so two syncs running together send one text.
    const { error: insErr } = await sb.from("paired_time_clash_alerts").insert({ pair_key: s.pair.key });
    if (insErr) continue;
    const groupPlayers = s.groupRows.reduce((n, r) => n + (r.players || 1), 0);
    await sendAdminSMS(
      `⚠️ Paired time clash: ${s.pair.date}, ${s.pair.startTime}-${s.pair.endTime}, ${formatTrainerForDisplay(s.pair.trainer)}, ${s.pair.location}. ` +
      `The private (${who(s.privateRows)}) and the group (${groupPlayers} player${groupPlayers === 1 ? "" : "s"}: ${who(s.groupRows)}) are both booked, ` +
      `most likely from a Google Sheet edit. Nothing was cancelled or changed. Fix it in the sheet or admin if needed.`
    ).catch((e) => console.error("Paired time clash text failed:", e));
    texted++;
  }
  // A clash that's gone may text again if it ever comes back.
  const stillClashing = new Set(clashes.map((s) => s.pair.key));
  const cleared = [...already].filter((k) => !stillClashing.has(k));
  if (cleared.length) await sb.from("paired_time_clash_alerts").delete().in("pair_key", cleared);
  return { clashes: clashes.length, texted };
}

/**
 * Group sessions minus the ones a booked private has taken, for anything that
 * reads the sheet's groups on its own: the "spots open" reminder emails and
 * text blasts ("announce": if bookings can't be read, every paired group is
 * left out rather than advertised), and the Google Calendar sync ("calendar":
 * only an empty group whose private is booked is left out, and nothing is left
 * out if bookings can't be read, so no calendar event is removed by mistake).
 */
export async function groupsStillOffered(weekly: WeeklySession[], mode: "announce" | "calendar"): Promise<WeeklySession[]> {
  try {
    const privateSlots = await getPrivateSlots({ noCache: true });
    const pairs = findPairedTimes(weekly, privateSlots).filter(isUpcomingPair);
    if (!pairs.length) return weekly;
    const states = await getPairStates(pairs);
    const hide = states.filter((s) => (mode === "calendar" ? s.status === "private" : s.privateRows.length > 0));
    return hideTakenSides(weekly, [], hide).weekly;
  } catch (err) {
    console.error(`Paired times (${mode}): couldn't check bookings:`, err);
    if (mode === "calendar") return weekly;
    const pairs = findPairedTimes(weekly, await getPrivateSlots({ noCache: true }).catch(() => []));
    const all = pairs.map((pair) => ({ pair, groupRows: [], privateRows: [{ id: "?", type: "private", date: pair.date, startTime: pair.startTime, endTime: pair.endTime, trainer: pair.trainer }], status: "private" as const }));
    return hideTakenSides(weekly, [], all).weekly;
  }
}
