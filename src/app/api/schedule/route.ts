import { NextResponse } from "next/server";
import { privateSlotsForBooking } from "@/lib/auto-private-server";
import { getWeeklySchedule, getCamps, getPrivateSlots } from "@/lib/sheets";
import { getBookedSlots, getGroupSessionEnrollment } from "@/lib/supabase";
import { pairedScheduleFilter } from "@/lib/paired-times-server";
import { findPairedTimes, hideTakenSides, dateToYmd, timeToMins } from "@/lib/paired-times";

import {
  demoWeeklySchedule,
  demoCamps,
  demoPrivateSlots,
} from "@/lib/demo-data";

export const dynamic = "force-dynamic";

// Returns current time components in Eastern Time (runs server-side, always correct).
function getNowET() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", hour12: false,
  }).formatToParts(now);
  const get = (t: string) => parseInt(parts.find(p => p.type === t)?.value ?? "0");
  const hour = get("hour") % 24;
  return { year: get("year"), month: get("month"), day: get("day"), totalMins: hour * 60 + get("minute") };
}

function parseTimeMins(t: string): number {
  const m = t.match(/(\d+):(\d+)\s*(AM|PM)/i);
  if (!m) return 0;
  let h = parseInt(m[1]);
  const min = parseInt(m[2]);
  const period = m[3].toUpperCase();
  if (period === "PM" && h !== 12) h += 12;
  if (period === "AM" && h === 12) h = 0;
  return h * 60 + min;
}

// Is this session (date + startTime) in the future relative to ET now?
// Date strings from the sheet can be "June 15, 2026" or "2026-06-15".
// Server runs in UTC so "June 15, 2026 12:00:00" parses as UTC noon → correct date components.
function isUpcoming(dateStr: string, startTime: string, et: ReturnType<typeof getNowET>): boolean {
  const iso = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  let sy: number, sm: number, sd: number;
  if (iso) {
    sy = parseInt(iso[1]); sm = parseInt(iso[2]); sd = parseInt(iso[3]);
  } else {
    const d = new Date(dateStr + " 12:00:00"); // noon UTC on server
    if (isNaN(d.getTime())) return false;
    sy = d.getUTCFullYear(); sm = d.getUTCMonth() + 1; sd = d.getUTCDate();
  }
  if (sy !== et.year || sm !== et.month || sd !== et.day) {
    return new Date(sy, sm - 1, sd) > new Date(et.year, et.month - 1, et.day);
  }
  return parseTimeMins(startTime) > et.totalMins;
}

// Is this session's calendar date today or yesterday (ET), regardless of
// its start time? Used for the admin reschedule picker's one-day lookback —
// deliberately not "any past date ever in the sheet", just enough to cover
// a session that already started today, or moving one back one day.
function isWithinOneDayLookback(dateStr: string, et: ReturnType<typeof getNowET>): boolean {
  const iso = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  let sy: number, sm: number, sd: number;
  if (iso) {
    sy = parseInt(iso[1]); sm = parseInt(iso[2]); sd = parseInt(iso[3]);
  } else {
    const d = new Date(dateStr + " 12:00:00");
    if (isNaN(d.getTime())) return false;
    sy = d.getUTCFullYear(); sm = d.getUTCMonth() + 1; sd = d.getUTCDate();
  }
  const sessionDate = new Date(sy, sm - 1, sd);
  const yesterday = new Date(et.year, et.month - 1, et.day - 1);
  return sessionDate.getTime() === yesterday.getTime() || sessionDate.getTime() === new Date(et.year, et.month - 1, et.day).getTime();
}

export async function GET(request: Request) {
  // Admin's reschedule picker gets a one-day lookback on top of the normal
  // upcoming filter: today's sessions even if their start time already
  // passed, and yesterday's — not the sheet's entire past history. The
  // default upcoming-only filter still applies otherwise, so parents can't
  // book into the past on the public schedule/booking pages.
  const withLookback = new URL(request.url).searchParams.get("scope") === "all";

  const hasSheets =
    process.env.SHEET_CSV_WEEKLY_SCHEDULE ||
    process.env.SHEET_CSV_CAMPS ||
    process.env.SHEET_CSV_PRIVATE_SLOTS;

  if (!hasSheets) {
    return NextResponse.json({
      weeklySchedule: demoWeeklySchedule,
      camps: demoCamps,
      privateSlots: demoPrivateSlots,
      bookedSlots: [],
      groupEnrollment: {},
      demo: true,
    });
  }

  try {
    // Always fresh, never the 60s-cached default — this is what clients see
    // on the booking form right before they submit, so it needs to match
    // what /api/register will independently re-verify and actually charge
    // moments later, not a copy that could still be showing last minute's
    // price if the sheet just changed.
    const [weeklySchedule, camps, privateSlots, bookedSlots, groupEnrollment] =
      await Promise.all([
        getWeeklySchedule({ noCache: true }),
        getCamps({ noCache: true }),
        getPrivateSlots({ noCache: true }),
        getBookedSlots().catch(() => []),
        getGroupSessionEnrollment().catch(() => ({})),
      ]);

    const et = getNowET();

    // Auto-opened privates: a group with no sign-ups 24 hours before it
    // starts offers a private at the same time (auto-private.ts). Added to
    // the sheet's privates here; its sheet row is written after this
    // response goes out, so the page never waits on Google.
    const sheetPrivateSlots = privateSlots;
    const privateSlotsAll = await privateSlotsForBooking({ weekly: weeklySchedule, sheetSlots: sheetPrivateSlots, write: true });

    // Paired times: the taken side of each pair is removed, for clients and
    // the admin reschedule picker alike (see paired-times.ts). If bookings
    // can't be read, both sides of every pair are hidden rather than risk
    // showing one that's taken.
    let shown: { weekly: typeof weeklySchedule; privateSlots: typeof privateSlots };
    try {
      shown = await pairedScheduleFilter(weeklySchedule, privateSlotsAll);
    } catch (err) {
      console.error("Paired times filter failed; hiding every paired time:", err);
      const all = findPairedTimes(weeklySchedule, privateSlotsAll).map((pair) => ({ pair, groupRows: [{ id: "?", type: "weekly", date: pair.date, startTime: pair.startTime, trainer: pair.trainer }], privateRows: [{ id: "?", type: "private", date: pair.date, startTime: pair.startTime, endTime: pair.endTime, trainer: pair.trainer }], status: "clash" as const }));
      shown = hideTakenSides(weeklySchedule, privateSlotsAll, all);
    }

    return NextResponse.json({
      weeklySchedule: shown.weekly.filter(s => isUpcoming(s.date, s.startTime, et) || (withLookback && isWithinOneDayLookback(s.date, et))),
      camps,
      // Date/time order (the sheet's own order; auto-opened privates slot into it).
      privateSlots: shown.privateSlots.filter(s => s.available && (isUpcoming(s.date, s.startTime, et) || (withLookback && isWithinOneDayLookback(s.date, et))))
        .sort((a, b) => (dateToYmd(a.date) || "").localeCompare(dateToYmd(b.date) || "") || (timeToMins(a.startTime) ?? 0) - (timeToMins(b.startTime) ?? 0)),
      bookedSlots,
      groupEnrollment,
    });
  } catch (error) {
    console.error("Error fetching schedule:", error);
    return NextResponse.json({
      weeklySchedule: demoWeeklySchedule,
      camps: demoCamps,
      privateSlots: demoPrivateSlots,
      bookedSlots: [],
      groupEnrollment: {},
      demo: true,
    });
  }
}
