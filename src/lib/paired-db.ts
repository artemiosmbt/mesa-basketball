// Database access shared by paired times (paired-times-server.ts) and
// auto-opened privates (auto-private.ts), kept apart so neither imports the other's module.
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { pendingPaymentGraceFilter } from "@/lib/supabase";
import { fetchAllRows } from "@/lib/fetch-all";
import type { PairRow } from "@/lib/paired-times";

let _sb: SupabaseClient | null = null;
export function db(): SupabaseClient {
  if (!_sb) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) throw new Error("Supabase not configured");
    _sb = createClient(url, key, { auth: { persistSession: false } });
  }
  return _sb;
}

/**
 * Active bookings (confirmed, or held while someone is paying) on the given
 * sheet dates. For past dates ("past"): the sessions that took place —
 * confirmed or no-show (a no-show still took the time).
 */
export async function activeRowsOn(dates: string[], past = false): Promise<PairRow[]> {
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
