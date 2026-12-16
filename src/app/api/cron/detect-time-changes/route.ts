import { NextRequest, NextResponse } from "next/server";
import { autoSlotsForSync } from "@/lib/auto-private";
import { writeMissingAutoPrivateRows } from "@/lib/auto-private-server";
import { checkPairedTimeClashes } from "@/lib/paired-times-server";
import { notifySheetMismatches, notifySheetReview } from "@/lib/sheet-mismatch";
import { verifyCronSecret } from "@/lib/auth";
import { createClient } from "@supabase/supabase-js";
import { getWeeklySchedule, getPrivateSlots } from "@/lib/sheets";
import { buildWeeklyPlan, findWeeklyTrainerReassignments, claimWeeklyTrainerReassignment, regGroupKey } from "@/lib/weekly-schedule-matching";
import { parseTimeMins, intervalsCoverRange, findPrivateTrainerReassignments, claimPrivateTrainerReassignment, findPrivateLocationChanges, claimPrivateLocationChange } from "@/lib/private-schedule-matching";
import { notifyPrivateLocationChange } from "@/lib/private-location-notify";
import { applyWeeklyTimeChanges } from "@/lib/weekly-time-change";
import { sendAdminSMS, resolveLocationName } from "@/lib/sms";
import { getPackageById } from "@/lib/supabase";
import { notifyTrainerOfCancellation, notifyTrainerOfNewBooking } from "@/lib/trainer-notify";
import { getTrainerTier, normalizeTrainerTier, packageCoversTrainerTier } from "@/lib/trainers";
import { fetchAllRows } from "@/lib/fetch-all";

// A time change emails and texts every player one at a time after moving
// them; the move can't be redone, so the run must not be cut off before
// everyone is told (the platform default is far shorter).
export const maxDuration = 60;

// A private booking's start/end time is NOT guaranteed to match any single
// raw sheet row — the booking page merges consecutive same-day/location/
// trainer rows into one bigger window (see buildTimeWindows in
// schedule/page.tsx) and lets the client pick any 15-minute-aligned start
// inside it. So "1:30-2:30 PM" is a perfectly normal booking spanning two
// raw 1-hour rows (1:00-2:00, 2:00-3:00) and will NEVER exact-match either
// row's startTime. Deletion detection has to check whether the booked
// interval is covered by the union of still-present sheet rows for that
// date/trainer, not whether one exact row still exists — otherwise every
// booking that doesn't happen to start on a raw row boundary looks
// "deleted" from the moment it's booked, on the very next sheet edit.
//
// Deliberately checks windows at ANY location for the date/trainer, not
// just the registration's stored booked_location — a session that moved
// location (without the registration's booked_location being resynced;
// that drift is only patched display-side, by getCurrentSheetLocation)
// must not look like a deletion.
// Deliberately trainer-agnostic — this only asks "does this exact date/time
// (at some location) still exist on the sheet at all," never "does MY
// trainer still cover it." It used to filter candidate slots down to the
// registration's OWN stored trainer first, which made a coach reassignment
// on an already-booked private slot (same date/time/location, just a
// different trainer covering — see findPrivateTrainerReassignments, which
// detects exactly that and reconciles booked_trainer separately) look
// identical to the whole session being deleted from the sheet: the old
// trainer's name no longer matched any row, this returned false, and the
// deletion-detection loop below auto-cancelled a real booking and issued a
// real Stripe refund for a session the client still actually had.
function privateBookingStillOnSheet(
  reg: { booked_date: string | null; booked_start_time: string | null; booked_end_time: string | null },
  slots: { date: string; startTime: string; endTime: string; location: string; trainer: string }[]
): boolean {
  const regStart = parseTimeMins(reg.booked_start_time || "");
  const regEnd = parseTimeMins(reg.booked_end_time || "");
  if (regStart === null || regEnd === null) return true; // can't evaluate — don't risk a false cancel

  const byLocation: Record<string, { start: number; end: number }[]> = {};
  slots
    .filter((s) => s.date === reg.booked_date)
    .forEach((s) => {
      const start = parseTimeMins(s.startTime);
      const end = parseTimeMins(s.endTime);
      if (start === null || end === null) return;
      if (!byLocation[s.location]) byLocation[s.location] = [];
      byLocation[s.location].push({ start, end });
    });

  return Object.values(byLocation).some((rows) => intervalsCoverRange(rows, regStart, regEnd));
}

function sessionIsUpcoming(dateStr: string, startTimeStr: string): boolean {
  try {
    const now = new Date();
    const etParts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(now);
    const getP = (t: string) => etParts.find((p) => p.type === t)?.value ?? "0";
    const todayISO = `${getP("year")}-${getP("month")}-${getP("day")}`;
    const nowMinutes = parseInt(getP("hour")) * 60 + parseInt(getP("minute"));

    const sd = new Date(dateStr);
    if (isNaN(sd.getTime())) return true;
    const sessionISO = `${sd.getFullYear()}-${String(sd.getMonth() + 1).padStart(2, "0")}-${String(sd.getDate()).padStart(2, "0")}`;

    if (sessionISO > todayISO) return true;
    if (sessionISO < todayISO) return false;

    const match = startTimeStr.match(/(\d+):(\d+)\s*(AM|PM)/i);
    if (!match) return true;
    let h = parseInt(match[1]);
    const m = parseInt(match[2]);
    const ampm = match[3].toUpperCase();
    if (ampm === "PM" && h !== 12) h += 12;
    if (ampm === "AM" && h === 12) h = 0;
    return h * 60 + m > nowMinutes;
  } catch {
    return true;
  }
}

export async function GET(req: NextRequest) {
  if (!verifyCronSecret(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );

  let sessions;
  try {
    sessions = await getWeeklySchedule({ noCache: true, strict: true });
  } catch (err) {
    console.error("detect-time-changes: failed to fetch schedule", err);
    return NextResponse.json({ error: "Failed to fetch schedule" }, { status: 500 });
  }

  const upcoming = sessions.filter(
    (s) => sessionIsUpcoming(s.date, s.startTime) && s.startTime && s.group
  );

  const changesDetected: string[] = [];
  let totalRegistrantsNotified = 0;
  let totalEmailsSent = 0;
  let totalSmsSent = 0;

  // A single sheet read is never trusted as proof of deletion — a transient
  // formula-recalculation glitch or a torn read caught mid-edit elsewhere in
  // the sheet could otherwise make a real, still-scheduled session look
  // "gone" and trigger an irreversible cancel + Stripe refund. Re-fetch
  // independently and only cancel a registration if BOTH reads' plans agree
  // it was deleted; if the confirmation fetch itself fails, confirm nothing
  // this run rather than act on a single read.
  let upcomingConfirm: typeof upcoming | null = null;
  let confirmSessions: typeof sessions = [];
  try {
    confirmSessions = await getWeeklySchedule({ noCache: true, strict: true });
    upcomingConfirm = confirmSessions.filter(
      (s) => sessionIsUpcoming(s.date, s.startTime) && s.startTime && s.group
    );
  } catch (err) {
    console.error("detect-time-changes: confirmation re-fetch failed (weekly)", err);
  }

  const { data: allWeeklyRegsRaw } = await fetchAllRows(() => supabase
    .from("registrations")
    .select("*")
    .eq("type", "weekly")
    .eq("status", "confirmed"));
  const weeklyRegsUpcoming = (allWeeklyRegsRaw || []).filter(
    (r) => r.booked_date && sessionIsUpcoming(r.booked_date, r.booked_start_time || "")
  );

  // === TIME / LOCATION CHANGE + DELETION DETECTION — WEEKLY SESSIONS ===
  const firstPlan = buildWeeklyPlan(upcoming, weeklyRegsUpcoming, sessions);
  const confirmPlan = upcomingConfirm === null ? null : buildWeeklyPlan(upcomingConfirm, weeklyRegsUpcoming, confirmSessions);
  const confirmedDeletionIds = confirmPlan === null ? new Set<string>() : new Set(confirmPlan.deletions.map((r) => r.id));
  const weeklyDeletionCandidates = firstPlan.deletions.filter((r) => confirmedDeletionIds.has(r.id));

  // Owner's rule (2026-12-17): a group row deleted from the sheet never
  // cancels, refunds or messages anyone; its bookings are listed in one text
  // to the owner instead (sheet-mismatch.ts), below with the privates.
  const weeklyDeletions = confirmPlan === null ? [] : weeklyDeletionCandidates;

  // Sent once per case (not on every sheet edit); see sheet-mismatch.ts.
  await notifySheetReview(firstPlan.ambiguous, { complete: confirmPlan !== null });


  // Moves each changed session's players to the new time in one statement,
  // and notifies them and the trainer (see applyWeeklyTimeChanges).
  const applied = await applyWeeklyTimeChanges(supabase, firstPlan.changes);
  for (const c of applied.sessions) {
    let changeDesc = `${c.session.date} "${c.session.group}"`;
    if (c.timeChanged) changeDesc += `: ${c.oldStart}-${c.oldEnd} → ${c.session.startTime}-${c.session.endTime}`;
    if (c.locationChanged) {
      const locChangeStr = `${resolveLocationName(c.oldLocation)} → ${resolveLocationName(c.session.location)}`;
      changeDesc += c.timeChanged ? `, location: ${locChangeStr}` : `: ${locChangeStr}`;
    }
    changesDetected.push(changeDesc);
    totalRegistrantsNotified += c.regs.length;
  }
  totalEmailsSent += applied.emailsSent;
  totalSmsSent += applied.smsSent;

  if (changesDetected.length > 0) {
    const summary = changesDetected.map((c) => `• ${c}`).join("\n");
    await sendAdminSMS(
      `TIME CHANGE AUTO-DETECTED:\n${summary}\n` +
        `${totalRegistrantsNotified} registrant${totalRegistrantsNotified !== 1 ? "s" : ""} notified ` +
        `(${totalEmailsSent} email, ${totalSmsSent} SMS)`
    );
  }

  // === TRAINER REASSIGNMENT — WEEKLY SESSIONS (quiet, internal-only) ===
  // A coach swap on an already-booked slot (same date/time/location/group,
  // just a different trainer — "something came up, need someone to cover").
  // No CLIENT notification needed; just keeps booked_trainer in sync so
  // per-trainer group capacity pooling stays correct (see
  // findWeeklyTrainerReassignments) — but the trainers involved do get
  // notified: outgoing one told it's off their schedule, incoming one told
  // it's a new booking.
  const trainerReassignments = findWeeklyTrainerReassignments(upcoming, weeklyRegsUpcoming);
  const trainerSyncSummary: string[] = [];
  for (const { reg, newTrainer } of trainerReassignments) {
    const won = await claimWeeklyTrainerReassignment(supabase, reg, newTrainer);
    if (!won) continue; // the admin-dashboard sync already caught and applied this one
    const oldTrainer = reg.booked_trainer || "Artemios Gavalas";
    trainerSyncSummary.push(`• ${reg.booked_date} — ${regGroupKey(reg)}: ${oldTrainer} → ${newTrainer} (${reg.parent_name})`);
    if (reg.booked_date && reg.booked_start_time) {
      const sessionLabel = regGroupKey(reg);
      await notifyTrainerOfCancellation({
        trainer: oldTrainer,
        parentName: reg.parent_name,
        sessionLabel,
        date: reg.booked_date,
        startTime: reg.booked_start_time,
        endTime: reg.booked_end_time || reg.booked_start_time,
        location: reg.booked_location || "",
      }).catch((err) => console.error("Trainer reassignment-cancel notify failed (weekly):", err));
      await notifyTrainerOfNewBooking({
        trainer: newTrainer,
        parentName: reg.parent_name,
        kids: reg.kids,
        sessionLabel,
        date: reg.booked_date,
        startTime: reg.booked_start_time,
        endTime: reg.booked_end_time || reg.booked_start_time,
        location: reg.booked_location || "",
      }).catch((err) => console.error("Trainer reassignment-newbooking notify failed (weekly):", err));
    }
  }
  if (trainerSyncSummary.length > 0) {
    await sendAdminSMS(`TRAINER REASSIGNED:\n${trainerSyncSummary.join("\n")}`);
  }

  // === DELETION DETECTION — PRIVATE SESSIONS ===
  let privateSlots: Awaited<ReturnType<typeof getPrivateSlots>> = [];
  try {
    privateSlots = await getPrivateSlots({ noCache: true });
  } catch (err) {
    console.error("detect-time-changes: failed to fetch private slots", err);
  }

  // Same double-read safety net as the weekly deletion check above — one
  // fresh CSV read is not enough evidence to cancel a paid private session.
  let privateSlotsConfirm: typeof privateSlots | null = null;
  try {
    privateSlotsConfirm = await getPrivateSlots({ noCache: true });
  } catch (err) {
    console.error("detect-time-changes: confirmation re-fetch failed (private)", err);
  }

  // Auto-opened privates (auto-private.ts) count as on the sheet even before
  // their row shows up there. If that list can't be read, private bookings
  // are left alone this run (no deletions, moves or reassignments).
  const autoSlots = await autoSlotsForSync(sessions, privateSlots).catch((err) => {
    console.error("detect-time-changes: couldn't read auto-opened privates; leaving private bookings alone this run", err);
    return null;
  });
  if (autoSlots === null) {
    privateSlots = [];
    privateSlotsConfirm = null;
  } else {
    privateSlots = [...privateSlots, ...autoSlots];
    if (privateSlotsConfirm !== null) privateSlotsConfirm = [...privateSlotsConfirm, ...autoSlots];
  }

  const { data: allPrivateRegs } = await fetchAllRows(() => supabase
    .from("registrations")
    .select("*")
    .in("type", ["private", "group-private"])
    .eq("status", "confirmed"));
  const privateRegsUpcoming = (allPrivateRegs || []).filter(
    (r) => r.booked_date && sessionIsUpcoming(r.booked_date, r.booked_start_time || "")
  );

  // === LOCATION CHANGE DETECTION — PRIVATE SESSIONS ===
  // Unlike weekly sessions, a private booking has no "group name" to match
  // on — the sheet only tracks trainer availability windows, not per-client
  // bookings, so buildWeeklyPlan's approach doesn't apply here. Instead this
  // looks for a registration whose exact date/start/end interval moved from
  // its stored booked_location to exactly one other location on the sheet
  // (see findPrivateLocationChanges) — the same double-read-agreement safety
  // net as the deletion check below, since a torn read here would otherwise
  // risk relocating (and texting) a client based on a transient glitch.
  const firstLocationPlan = findPrivateLocationChanges(privateRegsUpcoming, privateSlots);
  const confirmLocationChangeMap = privateSlotsConfirm === null
    ? new Map<string, string>()
    : new Map(findPrivateLocationChanges(privateRegsUpcoming, privateSlotsConfirm).changes.map((c) => [c.reg.id, c.newLocation]));
  const confirmedLocationChanges = firstLocationPlan.changes.filter((c) => confirmLocationChangeMap.get(c.reg.id) === c.newLocation);

  if (firstLocationPlan.ambiguous.length > 0) {
    const summary = firstLocationPlan.ambiguous
      .map((r) => `• ${r.booked_date} ${r.booked_start_time} — ${r.parent_name} (was at ${resolveLocationName(r.booked_location || "")})`)
      .join("\n");
    await sendAdminSMS(
      `NEEDS MANUAL REVIEW:\nA private session's booked location no longer matches the sheet, but 2+ other locations now cover the same date/time — can't tell which one it actually followed without guessing:\n${summary}\nPlease check these manually and update the booking's location yourself.`
    ).catch((err) => console.error("Ambiguous-private-location-change admin SMS failed:", err));
  }

  const privateLocationSyncSummary: string[] = [];
  let privateLocationEmailsSent = 0;
  let privateLocationSmsSent = 0;
  for (const { reg: r, newLocation } of confirmedLocationChanges) {
    const oldLocation = r.booked_location || "";
    const newDetails = (r.session_details || "").replace(`at ${oldLocation}`, `at ${newLocation}`);

    // Same claim-before-notify pattern as claimWeeklyTimeChange — whichever
    // request's UPDATE lands first wins; the loser's WHERE clause matches
    // zero rows and skips notifying entirely.
    const won = await claimPrivateLocationChange(supabase, r, {
      booked_location: newLocation,
      session_details: newDetails,
    });
    if (!won) continue;
    // Mutate the in-memory row too — findPrivateTrainerReassignments below
    // reuses this same privateRegsUpcoming array, and without this it would
    // still evaluate trainer coverage against the OLD location for any reg
    // that just moved here, missing a same-run trainer reassignment.
    r.booked_location = newLocation;
    r.session_details = newDetails;

    privateLocationSyncSummary.push(`• ${r.booked_date} ${r.booked_start_time} — ${resolveLocationName(oldLocation)} → ${resolveLocationName(newLocation)} (${r.parent_name})`);

    const { emailSent, smsSent } = await notifyPrivateLocationChange({
      parent_name: r.parent_name,
      email: r.email,
      phone: r.phone,
      kids: r.kids,
      type: r.type,
      booked_date: r.booked_date!,
      booked_start_time: r.booked_start_time!,
      booked_end_time: r.booked_end_time,
      booked_trainer: r.booked_trainer,
      sms_consent: r.sms_consent,
      oldLocation,
      newLocation,
    });
    if (emailSent) privateLocationEmailsSent++;
    if (smsSent) privateLocationSmsSent++;
  }
  if (privateLocationSyncSummary.length > 0) {
    await sendAdminSMS(
      `PRIVATE LOCATION CHANGED:\n${privateLocationSyncSummary.join("\n")}\n${privateLocationEmailsSent} email${privateLocationEmailsSent !== 1 ? "s" : ""}, ${privateLocationSmsSent} SMS sent`
    ).catch((err) => console.error("Private location-change admin SMS failed:", err));
  }

  // Private bookings whose time is gone from the sheet: never cancelled,
  // refunded or messaged (owner's rule, see above); listed in the owner's
  // text, and left out of trainer reassignment below.
  const missingPrivates: NonNullable<typeof allPrivateRegs> = [];
  const cancelledPrivateIds = new Set<string>();
  for (const r of (allPrivateRegs || [])) {
    if (!r.booked_date || !sessionIsUpcoming(r.booked_date, r.booked_start_time || "")) continue;
    const existsInFirstRead = privateBookingStillOnSheet(r, privateSlots);
    const existsInConfirmRead = privateSlotsConfirm === null ? true : privateBookingStillOnSheet(r, privateSlotsConfirm);
    if (existsInFirstRead || existsInConfirmRead) continue;
    cancelledPrivateIds.add(r.id);
    missingPrivates.push(r);
  }

  // One text to the owner about every booking whose session row is gone.
  // "complete" only when every sheet read this run was sound, so a flaky
  // read never makes an old alert look fixed (and text again later).
  await notifySheetMismatches([...weeklyDeletions, ...missingPrivates], {
    complete: confirmPlan !== null && privateSlotsConfirm !== null && autoSlots !== null,
  });

  // === TRAINER REASSIGNMENT — PRIVATE SESSIONS (quiet, internal-only) ===
  // Same "something came up, need someone to cover" scenario as the weekly
  // version above, for an already-booked private/group-private session.
  // Excludes rows just cancelled by the deletion loop directly above (a
  // genuinely deleted session, not a trainer swap).
  const privateReassignments = findPrivateTrainerReassignments(
    (allPrivateRegs || []).filter((r) => !cancelledPrivateIds.has(r.id)),
    privateSlots
  );
  const privateTrainerSyncSummary: string[] = [];
  for (const { reg: r, newTrainer } of privateReassignments) {
    const oldTrainer = r.booked_trainer || "Artemios Gavalas";
    const won = await claimPrivateTrainerReassignment(supabase, r, newTrainer);
    if (!won) continue; // the admin-dashboard sync already caught and applied this one
    privateTrainerSyncSummary.push(`• ${r.booked_date} ${r.booked_start_time} — ${oldTrainer} → ${newTrainer} (${r.parent_name})`);

    // A package-covered session (often booked against a "TBD"/Any Available
    // Trainer slot, which always resolves to the cheaper "other" tier —
    // see getTrainerTier) can end up reassigned to a trainer no longer
    // covered by the client's package (see packageCoversTrainerTier — an
    // "Any Available Trainer" package reassigned onto Artemios is the only
    // way this can now happen). Unlike admin reschedule
    // (admin/reschedule/route.ts), which already re-checks coverage before
    // letting a package keep covering a session, this automatic
    // reassignment only ever updates booked_trainer — nothing here
    // reconciles the mismatch, so it would otherwise persist silently
    // forever. Can't safely auto-charge the difference from an unattended
    // cron, so this alerts for manual review instead, the same way
    // genuinely ambiguous cases elsewhere in this file already do.
    if (r.package_id) {
      const pkg = await getPackageById(r.package_id).catch(() => null);
      if (pkg && !packageCoversTrainerTier(normalizeTrainerTier(pkg.trainer_tier), getTrainerTier(newTrainer))) {
        await sendAdminSMS(
          `⚠️ PACKAGE TIER MISMATCH: ${r.parent_name}'s package-covered session on ${r.booked_date} ${r.booked_start_time} was just reassigned from ${oldTrainer} to ${newTrainer} — but their package was paid for at the "${normalizeTrainerTier(pkg.trainer_tier)}" tier, not "${getTrainerTier(newTrainer)}". Review and charge/waive the difference manually.`
        ).catch(() => {});
      }
    }

    const sessionLabel = r.type === "group-private" ? "Group Private Session" : "Private Session";
    if (r.booked_date && r.booked_start_time) {
      await notifyTrainerOfCancellation({
        trainer: oldTrainer,
        parentName: r.parent_name,
        sessionLabel,
        date: r.booked_date,
        startTime: r.booked_start_time,
        endTime: r.booked_end_time || r.booked_start_time,
        location: r.booked_location || "",
      }).catch((err) => console.error("Trainer reassignment-cancel notify failed (private):", err));
      await notifyTrainerOfNewBooking({
        trainer: newTrainer,
        parentName: r.parent_name,
        kids: r.kids,
        sessionLabel,
        date: r.booked_date,
        startTime: r.booked_start_time,
        endTime: r.booked_end_time || r.booked_start_time,
        location: r.booked_location || "",
      }).catch((err) => console.error("Trainer reassignment-newbooking notify failed (private):", err));
    }
  }
  if (privateTrainerSyncSummary.length > 0) {
    await sendAdminSMS(`TRAINER REASSIGNED (private):\n${privateTrainerSyncSummary.join("\n")}`).catch(() => {});
  }

  // Paired times: after a sheet edit both sides of a pair may now be booked.
  // Never changes a booking; texts the owner once per clash.
  await checkPairedTimeClashes().catch((err) => console.error("Paired time clash check failed:", err));
  // Auto-opened privates whose sheet row isn't written yet (nobody has loaded the site since). Never throws.
  await writeMissingAutoPrivateRows();

  return NextResponse.json({
    checked: upcoming.length,
    changesDetected,
    totalRegistrantsNotified,
    totalEmailsSent,
    totalSmsSent,
    sheetMismatches: weeklyDeletions.length + missingPrivates.length,
  });
}
