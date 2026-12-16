import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { fetchAllRows } from "@/lib/fetch-all";
import { groupsStillOffered } from "@/lib/paired-times-server";
import { verifyCronSecret } from "@/lib/auth";
import { getWeeklySchedule, getCamps } from "@/lib/sheets";
import { upsertGroupSessionCalendarEvent, deleteStaleGroupSessionEvents, sanitizeTagLabel } from "@/lib/calendar";

function splitTime(time: string): { start: string; end: string } {
  const parts = time.split(/\s*[-–]\s*/);
  return { start: parts[0]?.trim() || time, end: parts[1]?.trim() || parts[0]?.trim() || time };
}

export async function GET(req: NextRequest) {
  if (!verifyCronSecret(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // ET, not UTC — same reasoning as deleteStaleGroupSessionEvents in
  // calendar.ts (which already gets this right): UTC drifts a calendar day
  // ahead of ET during the 8pm-midnight ET window, which would wrongly
  // exclude that evening's still-happening sessions from expectedTags and
  // then have deleteStaleGroupSessionEvents delete their real calendar
  // events. Currently masked by this cron's fixed 7-8am ET schedule, but
  // would misfire if ever manually re-triggered in the evening.
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  let synced = 0;
  let errors = 0;
  const errorDetails: string[] = [];

  // Build a set of expected tags from the current schedule so we can clean up stale events
  const expectedTags = new Set<string>();

  // Sync all upcoming weekly group sessions
  try {
    // Paired times: an empty group whose paired private is booked won't happen.
    const sessions = await groupsStillOffered(await getWeeklySchedule(), "calendar");
    for (const session of sessions) {
      if (!session.date || session.date < today) continue;
      expectedTags.add(`[mesa-session:${session.date}|${session.startTime}|${sanitizeTagLabel(session.group || "Group_Session")}]`);
      try {
        await upsertGroupSessionCalendarEvent({
          sessionType: "weekly",
          sessionLabel: session.group || "Group Session",
          bookedDate: session.date,
          bookedStartTime: session.startTime,
          bookedEndTime: session.endTime,
          bookedLocation: session.location,
          maxSpots: session.maxSpots,
          kidsJustRegistered: "",
          participantsJustRegistered: 0,
        });
        synced++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`Calendar sync error (weekly ${session.date}):`, err);
        errorDetails.push(`weekly ${session.date} ${session.startTime} (${session.group}): ${msg}`);
        errors++;
      }
    }
  } catch (err) {
    console.error("Failed to fetch weekly schedule:", err);
  }

  // Sync all upcoming camp sessions
  try {
    const camps = await getCamps();
    for (const camp of camps) {
      const { start: campStart, end: campEnd } = splitTime(camp.time);
      if (!camp.campDays || camp.campDays.length === 0) {
        if (!camp.startDate || camp.startDate < today) continue;
        expectedTags.add(`[mesa-session:${camp.startDate}|${campStart}|${sanitizeTagLabel(camp.name)}]`);
        try {
          await upsertGroupSessionCalendarEvent({
            sessionType: "camp",
            sessionLabel: camp.name,
            bookedDate: camp.startDate,
            bookedStartTime: campStart,
            bookedEndTime: campEnd,
            bookedLocation: camp.location,
            maxSpots: camp.maxSpots,
            kidsJustRegistered: "",
            participantsJustRegistered: 0,
          });
          synced++;
        } catch (err) {
          console.error(`Calendar sync error (camp ${camp.startDate}):`, err);
          errors++;
        }
      } else {
        for (const day of camp.campDays) {
          if (!day || day < today) continue;
          expectedTags.add(`[mesa-session:${day}|${campStart}|${sanitizeTagLabel(camp.name)}]`);
          try {
            await upsertGroupSessionCalendarEvent({
              sessionType: "camp",
              sessionLabel: camp.name,
              bookedDate: day,
              bookedStartTime: campStart,
              bookedEndTime: campEnd,
              bookedLocation: camp.location,
              maxSpots: camp.maxSpots,
              kidsJustRegistered: "",
              participantsJustRegistered: 0,
            });
            synced++;
          } catch (err) {
            console.error(`Calendar sync error (camp day ${day}):`, err);
            errors++;
          }
        }
      }
    }
  } catch (err) {
    console.error("Failed to fetch camps:", err);
  }

  // Delete any future calendar events that are no longer in the schedule
  let deleted = 0;
  try {
    // Never remove the event of a session that still has bookings, even if
    // its row is gone from the sheet (the owner gets a text and fixes it).
    const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const { data: booked, error: bookedErr } = await fetchAllRows(() => sb
      .from("registrations")
      .select("booked_date, booked_start_time")
      .in("type", ["weekly", "camp"])
      .eq("status", "confirmed")
      .not("booked_date", "is", null));
    if (bookedErr) throw new Error(`couldn't read bookings, so no event is removed this run: ${bookedErr.message}`);
    const bookedDateTimes = new Set((booked || []).map((r) => `${r.booked_date}|${r.booked_start_time}`));
    const result = await deleteStaleGroupSessionEvents(expectedTags, bookedDateTimes);
    deleted = result.deleted;
  } catch (err) {
    console.error("Failed to clean up stale calendar events:", err);
  }

  return NextResponse.json({ synced, errors, deleted, errorDetails });
}
