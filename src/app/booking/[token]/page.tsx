"use client";

import { useState, useEffect, useMemo, use, useRef } from "react";
import { PRIVATE_RATE_BY_TIER, GROUP_PRIVATE_RATE_BY_TIER, calcPrivatePrice as getPrivatePrice, getTrainerTier, REFERRAL_CREDIT_SESSION_PRICE } from "@/lib/pricing";
import { REFERRAL_PROGRAM_ENABLED } from "@/lib/feature-flags";
import { formatTrainerForDisplay, trainerNamesMatch, athleteTriggersCoachZNcaaNotice, kidsTriggerCoachZNcaaNotice, COACH_Z_NCAA_NOTICE_MESSAGE } from "@/lib/trainers";
import { normalizedAthleteName, type Athlete } from "@/lib/athletes";
import { goToCheckout, watchForCheckoutReturn } from "@/lib/checkout-return";
import { etWallClockToMs, parseTimeOfDay, todayET } from "@/lib/et-time";

const LOCATION_LINKS: Record<string, { name: string; url: string }> = {
  "St. Pauls": { name: "St. Paul's Cathedral", url: "https://share.google/kVGkfSgr6SaShDWF7" },
  "St. Paul's": { name: "St. Paul's Cathedral", url: "https://share.google/kVGkfSgr6SaShDWF7" },
  "Cherry Valley": { name: "Cherry Valley Sports", url: "https://share.google/YKRoCTFuLP33bpSUZ" },
  "Holy Resurrection": { name: "Holy Resurrection Brookville", url: "https://www.google.com/search?q=holy+resurrection+brookville" },
  "Holy Resurrection Brookville": { name: "Holy Resurrection Brookville", url: "https://www.google.com/search?q=holy+resurrection+brookville" },
  "Diamond Charter": { name: "Diamond Charter School", url: "https://www.google.com/maps/search/?api=1&query=Diamond+Charter+School+12+Westminster+Rd+West+Hempstead+NY+11552" },
  "Diamond Charter School": { name: "Diamond Charter School", url: "https://www.google.com/maps/search/?api=1&query=Diamond+Charter+School+12+Westminster+Rd+West+Hempstead+NY+11552" },
};

function formatPrice(amount: number): string {
  return amount % 1 === 0 ? `$${amount}` : `$${amount.toFixed(2)}`;
}

// Session date/time is always America/New_York wall-clock — resolved via
// etWallClockToMs so this is correct regardless of what timezone the
// viewer's own browser happens to be in (see src/lib/et-time.ts).
function sessionInstantMs(dateStr: string | null, timeStr: string | null): number | null {
  if (!dateStr || !timeStr) return null;
  const t = parseTimeOfDay(timeStr);
  if (!t) return null;
  const d = parseDateSafe(dateStr);
  if (isNaN(d.getTime())) return null;
  return etWallClockToMs(d.getFullYear(), d.getMonth() + 1, d.getDate(), t.hours, t.mins);
}

function isDateTimePassed(dateStr: string | null, timeStr: string | null): boolean {
  const ms = sessionInstantMs(dateStr, timeStr);
  return ms !== null && Date.now() >= ms;
}

function formatSessionDetails(details: string, bookedDate?: string | null): string {
  let result = details;

  if (bookedDate) {
    const d = parseDateSafe(bookedDate);
    const dayName = d.toLocaleDateString("en-US", { weekday: "long" });
    const dateStr = d.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
    const isoMatch = result.match(/\d{4}-\d{2}-\d{2}/);
    if (isoMatch) {
      result = result.replace(isoMatch[0], `${dayName}, ${dateStr}`);
    } else if (result.includes(dateStr)) {
      result = result.replace(dateStr, `${dayName}, ${dateStr}`);
    }
  }

  for (const [key, { name }] of Object.entries(LOCATION_LINKS)) {
    if (result.includes(key)) {
      return result.replace(key, name);
    }
  }
  return result;
}

interface Booking {
  id: string;
  parentName: string;
  email: string;
  phone: string;
  kids: string;
  type: string;
  sessionDetails: string;
  bookedDate: string | null;
  bookedStartTime: string | null;
  bookedEndTime: string | null;
  bookedLocation: string | null;
  bookedTrainer: string | null;
  bookedGroup: string | null;
  status: string;
  createdAt: string;
  isFullCamp: boolean;
  wholeCampOnly?: boolean;
  usedReferralCredit: boolean;
  sessionPrice: number | null;
  totalParticipants: number;
  campGroupDays?: { token: string; bookedDate: string | null; bookedStartTime: string | null; status: string }[];
  isPackageBooking?: boolean;
  onTimeToken?: string;
}

interface TimeWindow {
  date: string;
  location: string;
  trainer: string;
  startMins: number;
  endMins: number;
  startLabel: string;
  endLabel: string;
}

function parseKids(kidsStr: string): string[] {
  if (!kidsStr.trim()) return [];
  if (kidsStr.includes("(")) {
    return kidsStr.split("), ").map((p, i, arr) =>
      i < arr.length - 1 ? p + ")" : p
    ).filter((s) => s.trim());
  }
  return kidsStr.split(",").map((s) => s.trim()).filter(Boolean);
}

function playerName(playerStr: string): string {
  const idx = playerStr.indexOf(" (");
  return idx > -1 ? playerStr.substring(0, idx).trim() : playerStr.trim();
}

function normalizeDob(dob: string): string {
  const iso = dob.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[2]}/${iso[3]}/${iso[1]}`;
  return dob;
}

function parsePlayerStr(str: string): { name: string; dob: string; grade: string; gender: string } {
  const parenIdx = str.indexOf(" (");
  const name = parenIdx > -1 ? str.substring(0, parenIdx).trim() : str.trim();
  const dobMatch = str.match(/DOB:\s*([^,)]+)/);
  const gradeMatch = str.match(/Grade:\s*([^,)]+)/);
  const genderMatch = str.match(/Gender:\s*([^,)]+)/);
  return {
    name,
    dob: dobMatch ? dobMatch[1].trim() : "",
    grade: gradeMatch ? gradeMatch[1].trim() : "",
    gender: genderMatch ? genderMatch[1].trim() : "",
  };
}

function splitName(full: string): { first: string; last: string } {
  const parts = full.trim().split(/\s+/);
  if (parts.length <= 1) return { first: parts[0] || "", last: "" };
  return { first: parts.slice(0, -1).join(" "), last: parts[parts.length - 1] };
}

function parseDob(dob: string): [string, string, string] {
  const p = dob.split("/");
  return [p[0] || "", p[1] || "", p[2] || ""];
}
function buildDob(mm: string, dd: string, yyyy: string): string {
  if (!mm && !dd && !yyyy) return "";
  if (!dd && !yyyy) return mm;
  if (!yyyy) return `${mm}/${dd}`;
  return `${mm}/${dd}/${yyyy}`;
}
function DobInput({ value, onChange, required }: { value: string; onChange: (v: string) => void; required?: boolean }) {
  const [mm, dd, yyyy] = parseDob(value);
  const ddRef = useRef<HTMLInputElement>(null);
  const yyyyRef = useRef<HTMLInputElement>(null);
  return (
    <div className="flex items-center w-full rounded border border-mesa-accent/40 bg-brown-900 text-sm text-white focus-within:border-mesa-accent pl-3">
      <input type="text" inputMode="numeric" maxLength={2} placeholder="MM" value={mm} required={required}
        onChange={e => { const v = e.target.value.replace(/\D/g, "").slice(0, 2); onChange(buildDob(v, dd, yyyy)); if (v.length === 2) ddRef.current?.focus(); }}
        onClick={(e) => e.stopPropagation()}
        className="w-10 bg-transparent pr-1 py-2 text-center placeholder-brown-600 focus:outline-none" />
      <span className="text-brown-500 select-none">/</span>
      <input ref={ddRef} type="text" inputMode="numeric" maxLength={2} placeholder="DD" value={dd} required={required}
        onChange={e => { const v = e.target.value.replace(/\D/g, "").slice(0, 2); onChange(buildDob(mm, v, yyyy)); if (v.length === 2) yyyyRef.current?.focus(); }}
        onClick={(e) => e.stopPropagation()}
        className="w-10 bg-transparent px-1 py-2 text-center placeholder-brown-600 focus:outline-none" />
      <span className="text-brown-500 select-none">/</span>
      <input ref={yyyyRef} type="text" inputMode="numeric" maxLength={4} placeholder="YYYY" value={yyyy} required={required}
        onChange={e => { const v = e.target.value.replace(/\D/g, "").slice(0, 4); onChange(buildDob(mm, dd, v)); }}
        onClick={(e) => e.stopPropagation()}
        className="w-16 bg-transparent px-1 py-2 text-center placeholder-brown-600 focus:outline-none" />
    </div>
  );
}

function parseDateSafe(dateStr: string): Date {
  return /^\d{4}-\d{2}-\d{2}$/.test(dateStr)
    ? new Date(dateStr + "T12:00:00")
    : new Date(dateStr + " 12:00:00");
}

function fmtDate(dateStr: string): string {
  return parseDateSafe(dateStr).toLocaleDateString("en-US", {
    weekday: "long", month: "long", day: "numeric", year: "numeric",
  });
}

function buildPlayerString(name: string, dob: string, grade: string, gender: string): string {
  const parts: string[] = [];
  if (dob) parts.push(`DOB: ${dob}`);
  if (grade) parts.push(`Grade: ${grade}`);
  if (gender) parts.push(`Gender: ${gender}`);
  return parts.length > 0 ? `${name.trim()} (${parts.join(", ")})` : name.trim();
}

function parseTime(t: string): number {
  const match = t.match(/(\d+):(\d+)\s*(AM|PM)/i);
  if (!match) return 0;
  let hours = parseInt(match[1]);
  const mins = parseInt(match[2]);
  const period = match[3].toUpperCase();
  if (period === "PM" && hours !== 12) hours += 12;
  if (period === "AM" && hours === 12) hours = 0;
  return hours * 60 + mins;
}

function formatTimeFromMins(mins: number): string {
  const h24 = Math.floor(mins / 60);
  const m = mins % 60;
  const period = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 === 0 ? 12 : h24 > 12 ? h24 - 12 : h24;
  return `${h12}:${m.toString().padStart(2, "0")} ${period}`;
}

export default function ManageBooking({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = use(params);
  const [booking, setBooking] = useState<Booking | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [cancelling, setCancelling] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [isLateCancel, setIsLateCancel] = useState(false);
  const [cancelPackageForfeited, setCancelPackageForfeited] = useState(false);
  const [cancelFullForfeit, setCancelFullForfeit] = useState(false);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [cancelDayConfirmToken, setCancelDayConfirmToken] = useState<string | null>(null);
  const [cancellingDayToken, setCancellingDayToken] = useState<string | null>(null);
  const [dayCancelResult, setDayCancelResult] = useState<{ finalAmount: number; originalAmount: number; isPaid: boolean; creditGranted: number } | null>(null);
  const [showReschedule, setShowReschedule] = useState(false);
  const [rescheduling, setRescheduling] = useState(false);
  const [rescheduled, setRescheduled] = useState(false);
  const [isLateReschedule, setIsLateReschedule] = useState(false);
  const [reschedulePackageForfeited, setReschedulePackageForfeited] = useState(false);
  const [rescheduleNewSessionCovered, setRescheduleNewSessionCovered] = useState(false);
  const [rescheduleFullForfeit, setRescheduleFullForfeit] = useState(false);

  // Player editing state
  const [showEditPlayers, setShowEditPlayers] = useState(false);
  const [editedPlayers, setEditedPlayers] = useState<string[]>([]);
  // The parent's saved athlete roster (from their profile, if they have
  // one), looked up server-side by the booking's own email — offered as a
  // "pick instead of retype" option when adding a player to this booking.
  const [savedAthletes, setSavedAthletes] = useState<Athlete[]>([]);
  const [showAddPlayer, setShowAddPlayer] = useState(false);
  const [newPlayerName, setNewPlayerName] = useState("");
  const [newPlayerDob, setNewPlayerDob] = useState("");
  const [newPlayerGrade, setNewPlayerGrade] = useState("");
  const [newPlayerGender, setNewPlayerGender] = useState("");
  const [showPlayerConfirm, setShowPlayerConfirm] = useState(false);
  // Not a block — Coach Z can still be booked for a grades-9-12 female
  // athlete, this just surfaces the NCAA heads-up before the change goes
  // through, whichever flow triggered it, so "Continue Anyway" knows which
  // action to resume.
  const [showCoachZNotice, setShowCoachZNotice] = useState(false);
  const [coachZNoticeContext, setCoachZNoticeContext] = useState<"reschedule" | "players" | null>(null);
  const [savingPlayers, setSavingPlayers] = useState(false);
  const [playerSaveError, setPlayerSaveError] = useState("");
  const [playerSaveSuccess, setPlayerSaveSuccess] = useState(false);
  const [playerLateResult, setPlayerLateResult] = useState<{ isLate: boolean; lateFeeDue?: number } | null>(null);
  // What the current editedPlayers list would actually cost — fetched from
  // the same pricing function the real save uses, so the number shown here
  // can never drift from what Stripe actually charges a moment later.
  const [playerPreview, setPlayerPreview] = useState<{
    paymentRequired: boolean;
    addedPlayers: string[];
    removedPlayers: string[];
    oldAmount: number;
    newAmount: number;
    priceDelta: number;
    isLate: boolean;
    lateFeeDue?: number;
    amountOwed: number;
    serviceFee: number;
    totalCharge: number;
    creditGranted: number;
    lateFeeCovered?: boolean;
  } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  // Schedule data for rescheduling
  const [privateSlots, setPrivateSlots] = useState<
    { date: string; startTime: string; endTime: string; location: string; available: boolean; trainer: string }[]
  >([]);
  const [bookedSlots, setBookedSlots] = useState<
    { date: string; startTime: string; endTime: string; location: string; trainer: string }[]
  >([]);
  const [weeklySessions, setWeeklySessions] = useState<
    { group: string; date: string; startTime: string; endTime: string; location: string; maxSpots: number; price: number; trainer?: string }[]
  >([]);
  const [groupEnrollment, setGroupEnrollment] = useState<Record<string, number>>({});

  // Reschedule selection
  const [rescheduleType, setRescheduleType] = useState<"private" | "weekly">("private");
  const [selectedWindow, setSelectedWindow] = useState<number>(-1);
  const [selectedStart, setSelectedStart] = useState<number>(0);
  const [selectedDuration, setSelectedDuration] = useState<number>(60);
  const [upsellExtra, setUpsellExtra] = useState(0);
  const [hideUpsell, setHideUpsell] = useState(false);
  const [selectedGroupName, setSelectedGroupName] = useState("");
  const [selectedGroupDate, setSelectedGroupDate] = useState("");
  const [reschedulePlayers, setReschedulePlayers] = useState<{ name: string; firstName: string; lastName: string; dob: string; grade: string; gender: string }[]>([]);
  const [expandedPlayers, setExpandedPlayers] = useState<Set<number>>(new Set());
  const [showRescheduleForm, setShowRescheduleForm] = useState(false);
  const [rescheduleFormFirstName, setRescheduleFormFirstName] = useState("");
  const [rescheduleFormLastName, setRescheduleFormLastName] = useState("");
  const rescheduleFormParentName = [rescheduleFormFirstName.trim(), rescheduleFormLastName.trim()].filter(Boolean).join(" ");
  const [rescheduleFormEmail, setRescheduleFormEmail] = useState("");
  const [rescheduleFormPhone, setRescheduleFormPhone] = useState("");

  // Referral credit for reschedule
  const [creditBalance, setCreditBalance] = useState<number | null>(null);
  const [useReferralCredit, setUseReferralCredit] = useState(false);

  useEffect(() => {
    if (typeof window !== "undefined") {
      setHideUpsell(localStorage.getItem("mesa_hide_upsell") === "true");
    }
  }, []);

  // Back from Stripe without paying a reschedule/player-change charge: end
  // that checkout now (nothing about the original booking changes) and
  // unstick the form a back-button return restores mid-"Redirecting".
  useEffect(() => watchForCheckoutReturn(() => {
    setRescheduling(false);
    setSavingPlayers(false);
  }), []);

  // Default reschedule type to match the original booking type when the panel opens
  useEffect(() => {
    if (showReschedule && booking?.type) {
      setRescheduleType(booking.type === "weekly" ? "weekly" : "private");
    }
  }, [showReschedule, booking?.type]);

  // Fetch credit balance when reschedule panel opens (for private sessions)
  useEffect(() => {
    const isPrivate = booking?.type === "private" || booking?.type === "group-private";
    if (!showReschedule || !isPrivate || !booking?.email) { setCreditBalance(null); return; }
    // Original booking's credit is refunded on reschedule, so include it in balance
    fetch(`/api/referral-credits?token=${encodeURIComponent(token)}`)
      .then((r) => r.json())
      .then((d) => {
        // If original booking used a credit, it will be refunded — add 1 to reflect that
        const base = d.credits ?? 0;
        setCreditBalance(booking.usedReferralCredit ? base + 1 : base);
      })
      .catch(() => setCreditBalance(0));
    // Default to re-applying if original used a credit
    setUseReferralCredit(booking.usedReferralCredit ?? false);
  }, [showReschedule, booking?.email, booking?.type, booking?.usedReferralCredit]);

  async function loadSchedule() {
    const res = await fetch("/api/schedule");
    const data = await res.json();
    setPrivateSlots(data.privateSlots || []);
    setBookedSlots(data.bookedSlots || []);
    setWeeklySessions(data.weeklySchedule || []);
    setGroupEnrollment(data.groupEnrollment || {});
  }

  useEffect(() => {
    fetch(`/api/booking/${token}`)
      .then((r) => r.json())
      .then((data) => {
        if (data.error) setError(data.error);
        else {
          setBooking(data);
          setSavedAthletes(Array.isArray(data.savedAthletes) ? data.savedAthletes : []);
        }
      })
      .catch(() => setError("Failed to load booking"))
      .finally(() => setLoading(false));
    // Load eagerly (not just when the reschedule panel opens) so the
    // discounted-rate check below has real group rates to compare against
    // as soon as the page renders.
    loadSchedule();
  }, [token]);

  // True when the session is within 24 hours
  const within24Hours = useMemo(() => {
    const ms = sessionInstantMs(booking?.bookedDate ?? null, booking?.bookedStartTime ?? null);
    if (ms === null) return false;
    const hoursUntil = (ms - Date.now()) / (1000 * 60 * 60);
    return hoursUntil >= 0 && hoursUntil < 24;
  }, [booking]);

  // Whole-camp-only bookings: the 24-hour rule and the "started" lock are
  // measured from the camp's first day, whichever day's link was opened.
  const campFirstDayMs = useMemo(() => {
    const times = (booking?.campGroupDays || [])
      .filter((d) => d.status === "confirmed")
      .map((d) => sessionInstantMs(d.bookedDate, d.bookedStartTime))
      .filter((ms): ms is number => ms !== null);
    return times.length ? Math.min(...times) : null;
  }, [booking]);
  const { wholeCampStarted, wholeCampLate } = useMemo(() => {
    if (campFirstDayMs === null) return { wholeCampStarted: false, wholeCampLate: false };
    const msUntil = campFirstDayMs - Date.now();
    return { wholeCampStarted: msUntil <= 0, wholeCampLate: msUntil > 0 && msUntil < 24 * 60 * 60 * 1000 };
  }, [campFirstDayMs]);

  // True when within the 15-min grace period after booking (capped at session start)
  const withinGracePeriod = useMemo(() => {
    if (!within24Hours || !booking?.createdAt) return false;
    const ms = sessionInstantMs(booking?.bookedDate ?? null, booking?.bookedStartTime ?? null);
    if (ms === null) return false;
    const graceEnd = Math.min(
      new Date(booking.createdAt).getTime() + 15 * 60 * 1000,
      ms
    );
    return Date.now() < graceEnd;
  }, [booking, within24Hours]);

  // Session has already passed — no changes allowed
  const sessionPassed = useMemo(
    () => isDateTimePassed(booking?.bookedDate ?? null, booking?.bookedStartTime ?? null),
    [booking]
  );

  // Camp has already started — no cancellation allowed, full amount due
  const campStarted = sessionPassed && booking?.type === "camp";

  // Build time windows for rescheduling
  const timeWindows = useMemo(() => {
    if (privateSlots.length === 0) return [];
    // "TBD" is a real, selectable option here too (see buildTimeWindows in
    // src/app/schedule/page.tsx) — it means the client is open to whichever
    // trainer ends up covering the session.
    const available = privateSlots.filter((s) => s.available);
    // Group by date + location + trainer and merge consecutive — keeps two
    // trainers at the same location/time from being merged into one window.
    const groups: Record<string, typeof available> = {};
    available.forEach((s) => {
      const key = `${s.date}|${s.location}|${s.trainer}`;
      if (!groups[key]) groups[key] = [];
      groups[key].push(s);
    });

    const windows: TimeWindow[] = [];
    Object.values(groups).forEach((group) => {
      const sorted = [...group].sort(
        (a, b) => parseTime(a.startTime) - parseTime(b.startTime)
      );
      let wStart = parseTime(sorted[0].startTime);
      let wEnd = parseTime(sorted[0].endTime);

      for (let i = 1; i < sorted.length; i++) {
        const sStart = parseTime(sorted[i].startTime);
        const sEnd = parseTime(sorted[i].endTime);
        if (sStart === wEnd) {
          wEnd = sEnd;
        } else {
          windows.push({
            date: sorted[0].date,
            location: sorted[0].location,
            trainer: sorted[0].trainer,
            startMins: wStart,
            endMins: wEnd,
            startLabel: formatTimeFromMins(wStart),
            endLabel: formatTimeFromMins(wEnd),
          });
          wStart = sStart;
          wEnd = sEnd;
        }
      }
      windows.push({
        date: sorted[0].date,
        location: sorted[0].location,
        trainer: sorted[0].trainer,
        startMins: wStart,
        endMins: wEnd,
        startLabel: formatTimeFromMins(wStart),
        endLabel: formatTimeFromMins(wEnd),
      });
    });

    // Subtract booked slots — but not this booking's own current slot, since
    // rescheduling should be able to land back on (or overlap) the time this
    // exact registration already holds. Without this exclusion, the client's
    // own booking blocks out its own window, hiding any nearby reschedule
    // option that overlaps the time they're already in.
    const otherBookedSlots = bookedSlots.filter(
      (b) =>
        !(
          b.date === booking?.bookedDate &&
          b.startTime === booking?.bookedStartTime &&
          b.endTime === booking?.bookedEndTime &&
          b.location === booking?.bookedLocation &&
          trainerNamesMatch(b.trainer, booking?.bookedTrainer || "Artemios Gavalas")
        )
    );

    // Subtract booked slots — NOT filtered by location: a trainer can only
    // be in one place at a time, so a booking at any location blocks that
    // trainer's other locations for the same overlapping time too (see the
    // same fix in schedule/page.tsx's subtractBookingsFromWindow).
    const result: TimeWindow[] = [];
    for (const w of windows) {
      const overlaps = otherBookedSlots.filter(
        (b) => b.date === w.date && trainerNamesMatch(b.trainer, w.trainer)
      );
      if (overlaps.length === 0) {
        result.push(w);
        continue;
      }
      const sorted = overlaps
        .map((b) => ({ start: parseTime(b.startTime), end: parseTime(b.endTime) }))
        .sort((a, b) => a.start - b.start);
      let cursor = w.startMins;
      for (const b of sorted) {
        if (b.start > cursor) {
          result.push({ ...w, startMins: cursor, endMins: b.start, startLabel: formatTimeFromMins(cursor), endLabel: formatTimeFromMins(b.start) });
        }
        cursor = Math.max(cursor, b.end);
      }
      if (cursor < w.endMins) {
        result.push({ ...w, startMins: cursor, endMins: w.endMins, startLabel: formatTimeFromMins(cursor), endLabel: formatTimeFromMins(w.endMins) });
      }
    }

    const now = new Date();
    return result.filter((w) => {
      if (w.endMins - w.startMins < 60) return false;
      const baseDate = parseDateSafe(w.date);
      if (isNaN(baseDate.getTime())) return true;
      // w.startMins is minutes since midnight ET (same wall-clock frame as
      // every other session time in this app) — etWallClockToMs resolves it
      // to a real instant instead of treating it as the viewer's own local
      // time (see src/lib/et-time.ts).
      const windowStartMs = etWallClockToMs(baseDate.getFullYear(), baseDate.getMonth() + 1, baseDate.getDate(), Math.floor(w.startMins / 60), w.startMins % 60);
      return windowStartMs > now.getTime();
    });
  }, [privateSlots, bookedSlots, booking?.bookedDate, booking?.bookedStartTime, booking?.bookedEndTime, booking?.bookedLocation, booking?.bookedTrainer]);

  // Keeps the combined `name` (what actually gets saved) in sync with the
  // two required First/Last inputs — same first+last join convention used
  // for the parent's own name above.
  function updateReschedulePlayerName(i: number, part: "first" | "last", value: string) {
    setReschedulePlayers((prev) => prev.map((p, j) => {
      if (j !== i) return p;
      const firstName = part === "first" ? value : p.firstName;
      const lastName = part === "last" ? value : p.lastName;
      return { ...p, firstName, lastName, name: [firstName.trim(), lastName.trim()].filter(Boolean).join(" ") };
    }));
  }

  function toggleReschedulePlayerExpanded(i: number) {
    setExpandedPlayers((s) => {
      const next = new Set(s);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  }

  // Collapses (never re-expands) — used for "click anywhere on an expanded
  // card to close it" so it stays idempotent even if a click bubbles up
  // from more than one place at once.
  function collapseReschedulePlayer(i: number) {
    setExpandedPlayers((s) => {
      if (!s.has(i)) return s;
      const next = new Set(s);
      next.delete(i);
      return next;
    });
  }

  function openEditPlayers() {
    if (!booking) return;
    setEditedPlayers(parseKids(booking.kids));
    setShowEditPlayers(true);
    setShowAddPlayer(false);
    setNewPlayerName("");
    setNewPlayerDob("");
    setNewPlayerGrade("");
    setNewPlayerGender("");
    setPlayerSaveError("");
    setPlayerSaveSuccess(false);
    setShowPlayerConfirm(false);
    setPlayerLateResult(null);
    setPlayerPreview(null);
  }

  // Re-previews the cost of the pending player-list change every time it
  // changes, using the same pricing function the real save uses — so the
  // "Continue to Payment" button and its breakdown always reflect exactly
  // what Stripe would charge, before the parent commits to anything.
  useEffect(() => {
    if (!showEditPlayers || !booking) { setPlayerPreview(null); return; }
    const originalPlayers = parseKids(booking.kids);
    if (JSON.stringify(editedPlayers) === JSON.stringify(originalPlayers)) {
      setPlayerPreview(null);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    fetch(`/api/booking/${token}/preview-players`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ players: editedPlayers }),
    })
      .then((r) => r.json())
      .then((data) => { if (!cancelled && !data.error) setPlayerPreview(data); })
      .catch(() => {})
      .finally(() => { if (!cancelled) setPreviewLoading(false); });
    return () => { cancelled = true; };
  }, [showEditPlayers, editedPlayers, booking, token]);

  async function handleSavePlayers(skipCoachZCheck = false) {
    if (!skipCoachZCheck && kidsTriggerCoachZNcaaNotice(booking?.bookedTrainer, editedPlayers.join(", "))) {
      setCoachZNoticeContext("players");
      setShowCoachZNotice(true);
      return;
    }
    setSavingPlayers(true);
    setPlayerSaveError("");
    const res = await fetch(`/api/booking/${token}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ players: editedPlayers }),
    });
    const data = await res.json();
    if (data.success) {
      // Money is owed for this change (a price increase, or a late-removal
      // fee) — the roster/price change doesn't actually take effect until
      // this Stripe Checkout completes, so redirect instead of showing
      // success yet, same as any other real Stripe charge in this app.
      if (data.checkoutUrl) {
        goToCheckout(data.checkoutUrl);
        return;
      }
      setBooking((prev) => prev ? { ...prev, kids: data.newKids } : null);
      setShowEditPlayers(false);
      setShowPlayerConfirm(false);
      if (data.isLate && data.lateFeeDue && !data.lateFeeCovered) {
        setPlayerLateResult({ isLate: true, lateFeeDue: data.lateFeeDue });
      } else {
        setPlayerSaveSuccess(true);
      }
    } else {
      setPlayerSaveError(data.error || "Failed to update players");
      setShowPlayerConfirm(false);
    }
    setSavingPlayers(false);
  }

  async function handleCancel() {
    setCancelling(true);
    const res = await fetch(`/api/booking/${token}`, { method: "DELETE" });
    const data = await res.json();
    if (data.success) {
      // A package-covered session cancelled late owes a fresh late fee —
      // the cancellation itself already went through, this just sends them
      // to pay it, same as any other real Stripe charge in this app.
      if (data.checkoutUrl) {
        window.location.href = data.checkoutUrl;
        return;
      }
      setCancelled(true);
      setIsLateCancel(data.isLateCancel);
      setCancelPackageForfeited(!!data.packageSessionForfeited);
      setCancelFullForfeit(!!data.fullForfeitNoRefund);
    } else {
      setError(data.error || "Failed to cancel");
    }
    setCancelling(false);
  }

  // Cancel one specific day out of a full-week camp booking (not the whole camp).
  async function handleCancelDay(dayToken: string) {
    setCancellingDayToken(dayToken);
    const res = await fetch(`/api/booking/${dayToken}`, { method: "DELETE" });
    const data = await res.json();
    if (data.success) {
      if (data.remainingDays === 0) {
        // That was the last remaining day — the whole camp is now cancelled.
        setCancelled(true);
        setIsLateCancel(data.isLateCancel);
      } else {
        setBooking((prev) => prev ? {
          ...prev,
          campGroupDays: (prev.campGroupDays || []).map((d) => d.token === dayToken ? { ...d, status: "cancelled" } : d),
        } : prev);
        setDayCancelResult({ finalAmount: data.finalAmount, originalAmount: data.originalAmount, isPaid: data.isPaid, creditGranted: data.creditGranted || 0 });
      }
    } else {
      setError(data.error || "Failed to cancel this day");
    }
    setCancelDayConfirmToken(null);
    setCancellingDayToken(null);
  }

  async function handleReschedule(skipCoachZCheck = false) {
    if (rescheduleType === "private" && !skipCoachZCheck) {
      const w = selectedWindow >= 0 ? timeWindows[selectedWindow] : null;
      // reschedulePlayers stores gender as "Male"/"Female" (the form's option
      // values) — lowercase before comparing, since athleteTriggersCoachZNcaaNotice
      // expects the same lowercase "female"/"male" convention kids-string
      // parsing already normalizes to.
      const needsCoachZNotice = !!w && reschedulePlayers.some((p) => athleteTriggersCoachZNcaaNotice(w.trainer, p.grade, p.gender.toLowerCase()));
      if (needsCoachZNotice) {
        setCoachZNoticeContext("reschedule");
        setShowCoachZNotice(true);
        return;
      }
    }
    setRescheduling(true);
    const kidsStr = reschedulePlayers.map(p => buildPlayerString(p.name, p.dob, p.grade, p.gender)).join(", ");
    let body: Record<string, unknown>;

    if (rescheduleType === "private") {
      if (selectedWindow < 0) { setRescheduling(false); return; }
      const w = timeWindows[selectedWindow];
      const endMins = selectedStart + selectedDuration + upsellExtra;
      body = {
        bookedDate: w.date,
        bookedStartTime: formatTimeFromMins(selectedStart),
        bookedEndTime: formatTimeFromMins(endMins),
        bookedLocation: w.location,
        bookedTrainer: w.trainer,
        kids: kidsStr,
        sessionType: "private",
        parentName: rescheduleFormParentName,
        phone: rescheduleFormPhone,
        useReferralCredit,
      };
    } else {
      if (!selectedGroupName || !selectedGroupDate) { setRescheduling(false); return; }
      const session = weeklySessions.find(s => s.group === selectedGroupName && s.date === selectedGroupDate);
      if (!session) { setRescheduling(false); return; }
      body = {
        bookedDate: session.date,
        bookedStartTime: session.startTime,
        bookedEndTime: session.endTime,
        bookedLocation: session.location,
        kids: kidsStr,
        sessionType: "weekly",
        sessionGroup: session.group,
        sessionTrainer: session.trainer,
        parentName: rescheduleFormParentName,
        phone: rescheduleFormPhone,
      };
    }

    const res = await fetch(`/api/booking/${token}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      // Proof this booking was still outside the 24-hour window when the page
      // was opened. Good for ten minutes, so finishing a minute past the
      // cutoff isn't a late reschedule — see src/lib/reschedule-grace.ts.
      body: JSON.stringify({ ...body, onTimeToken: booking?.onTimeToken }),
    });
    const data = await res.json();
    if (data.success) {
      // Reschedules that need more money than what was already paid get sent
      // to Stripe Checkout instead of being confirmed immediately — the old
      // session is already cancelled, and the new one finalizes once payment
      // succeeds via the webhook.
      if (data.checkoutUrl) {
        goToCheckout(data.checkoutUrl);
        return;
      }
      setRescheduled(true);
      setIsLateReschedule(data.isLateReschedule ?? false);
      setReschedulePackageForfeited(!!data.packageSessionForfeited);
      setRescheduleNewSessionCovered(!!data.newSessionPackageCovered);
      setRescheduleFullForfeit(!!data.fullForfeitNoRefund);
    } else {
      setError(data.error || "Failed to reschedule");
    }
    setRescheduling(false);
  }

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-mesa-dark text-white">
        <p className="text-brown-400">Loading booking...</p>
      </div>
    );
  }

  if (error && !booking) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-mesa-dark text-white">
        <div className="text-center">
          <h1 className="text-2xl font-bold">Booking Not Found</h1>
          <p className="mt-2 text-brown-400">{error}</p>
          <a href="/" className="mt-4 inline-block text-mesa-accent hover:text-yellow-300">
            Back to Home
          </a>
        </div>
      </div>
    );
  }

  if (!booking) return null;

  if (cancelled) {
    const isFullCampCancel = booking?.type === "camp" && booking?.isFullCamp;
    return (
      <div className="flex min-h-screen items-center justify-center bg-mesa-dark text-white">
        <div className="mx-auto max-w-md rounded-2xl bg-brown-900 p-8 text-center">
          <h1 className="text-2xl font-bold">{isFullCampCancel ? "Camp Cancelled" : "Session Cancelled"}</h1>
          <p className="mt-4 text-brown-300">
            {isFullCampCancel
              ? "Your entire camp registration has been cancelled. You'll receive a confirmation email."
              : "Your session has been cancelled. You'll receive a confirmation email."}
          </p>
          {isLateCancel && (
            <p className="mt-3 rounded-lg bg-yellow-900/30 px-4 py-2 text-sm text-yellow-400">
              {isFullCampCancel
                ? "This cancellation was made within 24 hours of the camp. Per our policy, 50% of the camp price was kept as a late fee and the other 50% was added to your account as credit."
                : cancelPackageForfeited
                  ? "This cancellation was made within 24 hours of the session. Per our policy, this session is forfeited from your package — no additional charge, but it doesn't carry over or refund."
                  : cancelFullForfeit
                    ? "This cancellation was made within 24 hours of the session. Per our policy, this session is non-refundable."
                    : "This change was made within 24 hours of the session. Per our policy, 50% of the session fee is still due."}
            </p>
          )}
          <a href="/" className="mt-6 inline-block rounded bg-mesa-accent px-6 py-2 font-semibold text-white hover:bg-yellow-600">
            Back to Home
          </a>
        </div>
      </div>
    );
  }

  if (rescheduled) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-mesa-dark text-white">
        <div className="mx-auto max-w-md rounded-2xl bg-brown-900 p-8 text-center">
          <h1 className="text-2xl font-bold text-green-400">Session Rescheduled</h1>
          <p className="mt-4 text-brown-300">
            Your session has been rescheduled. Check your email for the updated details and a new manage booking link.
          </p>
          {isLateReschedule && (
            <p className="mt-3 rounded-lg bg-yellow-900/30 px-4 py-2 text-sm text-yellow-400">
              {reschedulePackageForfeited
                ? (rescheduleNewSessionCovered
                    ? "This reschedule was made within 24 hours of the session. Per our policy, your original session was forfeited from your package — but your new session is still covered, nothing further due."
                    : "This reschedule was made within 24 hours of the session. Per our policy, your original session was forfeited from your package, and it no longer has capacity to cover the new date — your new session was charged separately.")
                : rescheduleFullForfeit
                  ? "This reschedule was made within 24 hours of the session. Per our policy, your original session was fully forfeited (non-refundable), and the new session was charged at full price."
                  : "This reschedule was made within 24 hours of the session. Per our policy, 50% of the session fee is still due."}
            </p>
          )}
          <a href="/" className="mt-6 inline-block rounded bg-mesa-accent px-6 py-2 font-semibold text-white hover:bg-yellow-600">
            Back to Home
          </a>
        </div>
      </div>
    );
  }

  const alreadyCancelled = booking.status === "cancelled";

  // Sessions booked at a volume discount cannot be cancelled — only rescheduled.
  // Compare against this specific group's actual live rate, not a flat $50 —
  // some groups (e.g. "HS Pickup") are normally priced below $50, and that's
  // not a discount, just their regular rate. Only flag it once the schedule
  // has loaded and a matching session is actually found; before then (or if
  // the group can't be matched at all) default to not-discounted rather than
  // guessing and blocking a legitimate cancellation.
  // Falls back to parsing session_details the same way the server does, so
  // legacy rows without a stored booked_group agree between client and
  // server on whether this booking is discount-blocked.
  const bookingGroupLabel = booking.bookedGroup || booking.sessionDetails.split(" — ")[0] || "";
  const matchingWeeklySession = booking.type === "weekly"
    ? weeklySessions.find((s) => s.group === bookingGroupLabel && s.date === booking.bookedDate && s.startTime === booking.bookedStartTime)
    : undefined;
  const isDiscountedGroup =
    booking.type === "weekly" &&
    booking.sessionPrice !== null &&
    !!matchingWeeklySession &&
    booking.sessionPrice < matchingWeeklySession.price * (booking.totalParticipants || 1);

  return (
    <div className="min-h-screen bg-mesa-dark text-white">
      <div className="mx-auto max-w-lg px-6 py-16">
        <a href="/" className="text-sm text-mesa-accent hover:text-yellow-300">
          &larr; Back to Home
        </a>

        <div className="mt-6 rounded-2xl bg-brown-900 p-6">
          <h1 className="text-2xl font-bold">Manage Booking</h1>

          {alreadyCancelled ? (
            <p className="mt-4 rounded-lg bg-red-900/30 px-4 py-2 text-red-400">
              This booking has been cancelled.
            </p>
          ) : (
            <>
              <div className="mt-4 space-y-2">
                <p><span className="text-brown-400">Session:</span> {formatSessionDetails(booking.sessionDetails, booking.bookedDate)}</p>
                <p><span className="text-brown-400">Players:</span> {parseKids(booking.kids).map(playerName).join(", ")}</p>
                <p><span className="text-brown-400">Type:</span> {
                  booking.type === "group-private" ? "Group Private"
                  : booking.type === "weekly" ? "Group Session"
                  : booking.type === "camp" ? "Camp"
                  : "Private"
                }</p>
              </div>

              {within24Hours && !withinGracePeriod && !booking.isFullCamp && (
                <p className="mt-4 rounded-lg bg-yellow-900/30 px-4 py-2 text-sm text-yellow-400">
                  This session is within 24 hours. Rescheduling, canceling, or removing players will result in a late fee per our cancellation policy.
                </p>
              )}

              {/* Session has already passed — no changes allowed */}
              {sessionPassed && !campStarted && (
                <p className="mt-4 rounded-lg bg-brown-800/60 px-4 py-2 text-sm text-brown-400">
                  This session has already taken place. No changes can be made.
                </p>
              )}

              {/* Drop-in camp day has started — no cancellation allowed for it */}
              {campStarted && !booking.isFullCamp && (
                <p className="mt-4 rounded-lg bg-red-900/30 px-4 py-2 text-sm text-red-400">
                  This camp has already started. Cancellations are no longer accepted and the full amount is due.
                </p>
              )}

              {/* Full camp — list every day in the camp; each future day can be cancelled
                  independently. Cancelling the last remaining day cancels the whole camp. */}
              {booking.type === "camp" && booking.isFullCamp && booking.wholeCampOnly ? (
                <>
                  <div className="mt-4 rounded-lg border border-brown-700 bg-brown-800/40 px-4 py-3">
                    <p className="text-xs font-semibold text-brown-300 mb-1">Camp days</p>
                    {(booking.campGroupDays || []).map((day) => (
                      <p key={day.token} className={`text-sm ${day.status === "cancelled" ? "text-brown-500 line-through" : "text-white"}`}>
                        {day.bookedDate ? fmtDate(day.bookedDate) : "—"}{day.bookedStartTime ? ` — ${day.bookedStartTime}` : ""}
                      </p>
                    ))}
                  </div>
                  <div className="mt-4 rounded-lg border-2 border-mesa-accent/60 bg-brown-800/60 px-4 py-3 text-sm text-brown-200">
                    <p className="font-semibold text-mesa-accent">Cancellation policy</p>
                    <p className="mt-1">Cancel at least 24 hours before the camp starts for a full refund. Within 24 hours of the start, 50% of the camp price you paid is kept as a late fee and the other 50% comes back as account credit. This is a full-camp registration — no rescheduling or single days. No cancellations once the camp has started.</p>
                  </div>
                  {wholeCampStarted ? (
                    <p className="mt-4 rounded-lg bg-red-900/30 px-4 py-2 text-sm text-red-400">
                      This camp has already started. Cancellations are no longer accepted and the full amount is due.
                    </p>
                  ) : !showCancelConfirm ? (
                    <div className="mt-6">
                      <button
                        onClick={() => setShowCancelConfirm(true)}
                        className="rounded border border-red-700 px-4 py-2 text-sm text-red-400 hover:bg-red-900/30"
                      >
                        Cancel Camp
                      </button>
                    </div>
                  ) : (
                    <div className="mt-6 rounded-lg border border-red-800 bg-red-900/20 p-4">
                      <p className="text-sm text-brown-200">
                        {wholeCampLate
                          ? "The camp starts in less than 24 hours. If you cancel now, 50% of the camp price is kept as a late fee and the other 50% is added to your account as credit. Cancel the whole camp?"
                          : "This cancels every day of the camp and refunds the camp price to your card. Cancel the whole camp?"}
                      </p>
                      <div className="mt-3 flex gap-2">
                        <button
                          onClick={handleCancel}
                          disabled={cancelling}
                          className="rounded bg-red-700 px-4 py-2 text-sm font-semibold text-white hover:bg-red-600 disabled:opacity-50"
                        >
                          {cancelling ? "Cancelling..." : "Yes, Cancel Camp"}
                        </button>
                        <button
                          onClick={() => setShowCancelConfirm(false)}
                          className="rounded bg-brown-700 px-4 py-2 text-sm text-brown-300 hover:bg-brown-600"
                        >
                          Go Back
                        </button>
                      </div>
                    </div>
                  )}
                </>
              ) : booking.type === "camp" && booking.isFullCamp ? (
                <>
                  <p className="mt-4 rounded-lg bg-brown-800/60 px-4 py-2 text-sm text-brown-300">
                    Cancel individual days below — a spot opens up for that day only. Once a day&apos;s start time passes, it locks and can no longer be changed.
                  </p>

                  <div className="mt-4 space-y-2">
                    {(booking.campGroupDays || []).map((day) => {
                      const dayPassed = isDateTimePassed(day.bookedDate, day.bookedStartTime);
                      const isCancelled = day.status === "cancelled";
                      return (
                        <div key={day.token} className="rounded-lg border border-brown-700 bg-brown-800/40 px-4 py-3">
                          <div className="flex items-center justify-between gap-3">
                            <span className={`text-sm ${isCancelled ? "text-brown-500 line-through" : "text-white"}`}>
                              {day.bookedDate ? fmtDate(day.bookedDate) : "—"}
                              {day.bookedStartTime ? ` — ${day.bookedStartTime}` : ""}
                            </span>
                            {isCancelled ? (
                              <span className="shrink-0 text-xs font-medium text-red-400">Cancelled</span>
                            ) : dayPassed ? (
                              <span className="shrink-0 text-xs text-brown-500">Started</span>
                            ) : cancelDayConfirmToken === day.token ? null : (
                              <button
                                onClick={() => setCancelDayConfirmToken(day.token)}
                                className="shrink-0 rounded border border-red-700 px-3 py-1 text-xs text-red-400 hover:bg-red-900/30"
                              >
                                Cancel this day
                              </button>
                            )}
                          </div>
                          {cancelDayConfirmToken === day.token && (
                            <div className="mt-3 rounded-lg border border-red-800 bg-red-900/20 p-3">
                              <p className="text-xs text-brown-300">
                                Cancel this day? Your total will be recalculated based on the days you keep.
                              </p>
                              <div className="mt-2 flex gap-2">
                                <button
                                  onClick={() => handleCancelDay(day.token)}
                                  disabled={cancellingDayToken === day.token}
                                  className="rounded bg-red-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-600 disabled:opacity-50"
                                >
                                  {cancellingDayToken === day.token ? "Cancelling..." : "Yes, Cancel This Day"}
                                </button>
                                <button
                                  onClick={() => setCancelDayConfirmToken(null)}
                                  className="rounded bg-brown-700 px-3 py-1.5 text-xs text-brown-300 hover:bg-brown-600"
                                >
                                  Go Back
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {dayCancelResult && (
                    <div className="mt-4 rounded-lg border border-blue-800 bg-blue-900/20 px-4 py-3 text-sm text-blue-300">
                      <p>
                        New total: <strong>${dayCancelResult.finalAmount}</strong> (was ${dayCancelResult.originalAmount}).{" "}
                        {dayCancelResult.isPaid
                          ? dayCancelResult.creditGranted > 0
                            ? `$${dayCancelResult.creditGranted} has been credited to your account for your next session.`
                            : ""
                          : `$${dayCancelResult.finalAmount} is due.`}
                      </p>
                    </div>
                  )}
                </>
              ) : !sessionPassed ? (
                <>
                  {/* Drop-in or non-camp — normal cancel/reschedule/edit-players */}
                  {!showCancelConfirm && !showReschedule && !showEditPlayers && (
                    <>
                      {isDiscountedGroup && (
                        <div className="mt-4 rounded-lg border border-brown-600 bg-brown-800/50 px-4 py-3 text-sm text-brown-300">
                          <p className="font-medium text-white mb-1">Cancellation unavailable</p>
                          <p>This session was booked at a discounted rate and cannot be cancelled. You&apos;re welcome to reschedule — the same late policy applies (a reschedule within 24 hours forfeits this session with no refund, and the new session is charged at full price). For anything else, reach out at <a href="mailto:artemios@mesabasketballtraining.com" className="text-mesa-accent underline">artemios@mesabasketballtraining.com</a> or call/text <a href="tel:+15163003376" className="text-mesa-accent underline">(516) 300-3376</a>.</p>
                        </div>
                      )}
                    <div className="mt-6 flex flex-wrap gap-3">
                      {!isDiscountedGroup && (
                        <button
                          onClick={() => setShowCancelConfirm(true)}
                          className="rounded border border-red-700 px-4 py-2 text-sm text-red-400 hover:bg-red-900/30"
                        >
                          Cancel Session
                        </button>
                      )}
                      {booking.type !== "camp" && (
                        <button
                          onClick={() => {
                            const defaultType = booking.type === "weekly" ? "weekly" : "private";
                            setRescheduleType(defaultType);
                            setReschedulePlayers(parseKids(booking.kids).map(parsePlayerStr).map((p) => {
                              const nameSplit = splitName(p.name);
                              return { ...p, firstName: nameSplit.first, lastName: nameSplit.last };
                            }));
                            setExpandedPlayers(new Set());
                            const parentNameSplit = splitName(booking.parentName);
                            setRescheduleFormFirstName(parentNameSplit.first);
                            setRescheduleFormLastName(parentNameSplit.last);
                            setRescheduleFormEmail(booking.email);
                            setRescheduleFormPhone(booking.phone);
                            setSelectedWindow(-1);
                            setSelectedGroupName("");
                            setSelectedGroupDate("");
                            setShowRescheduleForm(false);
                            setShowReschedule(true);
                            loadSchedule();
                          }}
                          className="rounded bg-mesa-accent px-4 py-2 text-sm font-semibold text-white hover:bg-yellow-600"
                        >
                          Reschedule
                        </button>
                      )}
                      {booking.type !== "camp" && (
                        <button
                          onClick={openEditPlayers}
                          className="rounded border border-brown-600 px-4 py-2 text-sm text-brown-300 hover:bg-brown-800"
                        >
                          Edit Players
                        </button>
                      )}
                    </div>
                    </>
                  )}

                  {/* Feedback after player update — only in the main (no-mode) view */}
                  {!showCancelConfirm && !showReschedule && !showEditPlayers && (
                    <>
                      {playerSaveSuccess && (
                        <p className="mt-4 rounded-lg bg-green-900/30 px-4 py-2 text-sm text-green-400">
                          Player list updated successfully.
                        </p>
                      )}
                      {playerLateResult?.isLate && playerLateResult.lateFeeDue && (
                        <div className="mt-4 rounded-lg border border-yellow-700 bg-yellow-900/20 px-4 py-3 text-sm text-yellow-400">
                          ⚠️ Player removed within 24 hours — a late fee of <strong>${playerLateResult.lateFeeDue}</strong> is still due. Please pay via Venmo, Zelle, or cash.
                        </div>
                      )}
                    </>
                  )}

                  {/* Edit Players */}
                  {showEditPlayers && (() => {
                    const originalPlayers = parseKids(booking.kids);
                    const removed = originalPlayers.filter((op) => !editedPlayers.includes(op)).map(playerName);
                    const hasChanges = JSON.stringify(editedPlayers) !== JSON.stringify(originalPlayers);
                    return (
                      <div className="mt-6">
                        <h2 className="text-lg font-semibold mb-3">Edit Players</h2>

                        <div className="space-y-2">
                          {editedPlayers.map((player, i) => (
                            <div key={i} className="flex items-center justify-between rounded-lg border border-brown-700 bg-brown-800/50 px-4 py-3">
                              <span className="text-white text-sm">{playerName(player)}</span>
                              <button
                                onClick={() => setEditedPlayers((prev) => prev.filter((_, j) => j !== i))}
                                disabled={editedPlayers.length <= 1}
                                className="text-sm text-red-400 hover:text-red-300 disabled:text-brown-600 disabled:cursor-not-allowed"
                              >
                                Remove
                              </button>
                            </div>
                          ))}
                        </div>

                        {editedPlayers.length <= 1 && (
                          <p className="mt-2 text-xs text-brown-500">Add another player before you can remove the last one.</p>
                        )}

                        {/* Saved athletes — pick instead of retyping */}
                        {(() => {
                          const availableSavedAthletes = savedAthletes.filter((sa) =>
                            sa.name && !editedPlayers.some((p) => normalizedAthleteName(playerName(p)) === normalizedAthleteName(sa.name))
                          );
                          if (availableSavedAthletes.length === 0) return null;
                          return (
                            <div className="mt-3">
                              <p className="mb-1.5 text-xs text-brown-400">From your account:</p>
                              <div className="flex flex-wrap gap-2">
                                {availableSavedAthletes.map((sa) => (
                                  <button
                                    key={sa.id || sa.name}
                                    type="button"
                                    onClick={() => {
                                      const genderLabel = sa.gender === "male" ? "Male" : sa.gender === "female" ? "Female" : "";
                                      setEditedPlayers((prev) => [...prev, buildPlayerString(sa.name, normalizeDob(sa.dob), sa.grade, genderLabel)]);
                                    }}
                                    className="rounded-full border border-mesa-accent px-3 py-1.5 text-xs text-mesa-accent hover:bg-mesa-accent hover:text-white transition"
                                  >
                                    + {sa.name}
                                  </button>
                                ))}
                              </div>
                            </div>
                          );
                        })()}

                        {/* Add player form */}
                        {!showAddPlayer ? (
                          <button
                            onClick={() => setShowAddPlayer(true)}
                            className="mt-3 text-sm text-mesa-accent hover:text-yellow-300"
                          >
                            + Add a player manually
                          </button>
                        ) : (
                          <div className="mt-3 space-y-3 rounded-lg border border-brown-700 bg-brown-800/50 p-4">
                            <p className="text-sm font-medium text-brown-300">New Player</p>
                            <input
                              type="text"
                              placeholder="Full name *"
                              value={newPlayerName}
                              onChange={(e) => setNewPlayerName(e.target.value)}
                              className="w-full rounded border border-brown-700 bg-brown-900 px-3 py-2 text-sm text-white placeholder-brown-600"
                            />
                            <div>
                              <label className="mb-1 block text-xs text-brown-400">Date of Birth *</label>
                              <DobInput value={newPlayerDob} onChange={setNewPlayerDob} />
                            </div>
                            <select
                              value={newPlayerGrade}
                              onChange={(e) => setNewPlayerGrade(e.target.value)}
                              className="w-full rounded border border-brown-700 bg-brown-900 px-3 py-2 text-sm text-white"
                            >
                              <option value="">Grade *</option>
                              <option value="K">Kindergarten</option>
                              <option value="1">1st Grade</option>
                              <option value="2">2nd Grade</option>
                              <option value="3">3rd Grade</option>
                              <option value="4">4th Grade</option>
                              <option value="5">5th Grade</option>
                              <option value="6">6th Grade</option>
                              <option value="7">7th Grade</option>
                              <option value="8">8th Grade</option>
                              <option value="9">9th Grade</option>
                              <option value="10">10th Grade</option>
                              <option value="11">11th Grade</option>
                              <option value="12">12th Grade</option>
                              <option value="College +">College / Pro</option>
                              <option value="Adult">Adult</option>
                            </select>
                            <select
                              value={newPlayerGender}
                              onChange={(e) => setNewPlayerGender(e.target.value)}
                              className="w-full rounded border border-brown-700 bg-brown-900 px-3 py-2 text-sm text-white"
                            >
                              <option value="">Gender *</option>
                              <option value="male">Male</option>
                              <option value="female">Female</option>
                            </select>
                            <div className="flex gap-2">
                              <button
                                disabled={!newPlayerName.trim() || newPlayerDob.length < 8 || !newPlayerGrade || !newPlayerGender}
                                onClick={() => {
                                  const p = buildPlayerString(newPlayerName, newPlayerDob, newPlayerGrade, newPlayerGender);
                                  setEditedPlayers((prev) => [...prev, p]);
                                  setNewPlayerName("");
                                  setNewPlayerDob("");
                                  setNewPlayerGrade("");
                                  setNewPlayerGender("");
                                  setShowAddPlayer(false);
                                }}
                                className="rounded bg-mesa-accent px-4 py-2 text-sm font-semibold text-white hover:bg-yellow-600 disabled:opacity-50"
                              >
                                Add
                              </button>
                              <button
                                onClick={() => { setShowAddPlayer(false); setNewPlayerName(""); setNewPlayerDob(""); setNewPlayerGrade(""); setNewPlayerGender(""); }}
                                className="rounded bg-brown-700 px-4 py-2 text-sm text-brown-300 hover:bg-brown-600"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        )}

                        {within24Hours && !withinGracePeriod && removed.length > 0 && (
                          <p className="mt-3 rounded-lg bg-yellow-900/30 px-4 py-2 text-sm text-yellow-400">
                            This session is within 24 hours. Removing a player will incur a late cancellation fee.
                          </p>
                        )}

                        {playerSaveError && (
                          <p className="mt-2 text-sm text-red-400">{playerSaveError}</p>
                        )}

                        <div className="mt-4 flex gap-3">
                          <button
                            onClick={() => setShowPlayerConfirm(true)}
                            disabled={!hasChanges || savingPlayers || previewLoading}
                            className="rounded bg-mesa-accent px-4 py-2 text-sm font-semibold text-white hover:bg-yellow-600 disabled:opacity-50"
                          >
                            {previewLoading ? "Checking price..." : playerPreview?.paymentRequired ? "Continue to Payment" : "Save Changes"}
                          </button>
                          <button
                            onClick={() => { setShowEditPlayers(false); setShowAddPlayer(false); }}
                            className="rounded bg-brown-700 px-4 py-2 text-sm text-brown-300 hover:bg-brown-600"
                          >
                            Go Back
                          </button>
                        </div>

                        {showPlayerConfirm && (
                          <div className="mt-4 rounded-lg border border-brown-700 bg-brown-800/50 p-4">
                            {playerPreview?.paymentRequired ? (
                              <div className="space-y-2 text-sm text-brown-300">
                                <p>
                                  {playerPreview.addedPlayers.length > 0 && playerPreview.removedPlayers.length > 0
                                    ? `Adding ${playerPreview.addedPlayers.join(", ")} and removing ${playerPreview.removedPlayers.join(", ")} `
                                    : playerPreview.addedPlayers.length > 0
                                    ? `Adding ${playerPreview.addedPlayers.join(", ")} `
                                    : `Removing ${playerPreview.removedPlayers.join(", ")} `}
                                  changes this session&apos;s price from <span className="text-white font-medium">{formatPrice(playerPreview.oldAmount)}</span> to <span className="text-white font-medium">{formatPrice(playerPreview.newAmount)}</span>.
                                  {playerPreview.isLate && playerPreview.lateFeeDue ? " A late-change fee also applies since this session is within 24 hours." : ""}
                                </p>
                                <div className="rounded-lg bg-brown-900/60 border border-brown-700 p-3 space-y-1">
                                  <div className="flex justify-between">
                                    <span>Amount due</span>
                                    <span className="text-white">{formatPrice(playerPreview.amountOwed)}</span>
                                  </div>
                                  <div className="flex justify-between text-brown-400">
                                    <span>Card processing fee</span>
                                    <span>{formatPrice(playerPreview.serviceFee)}</span>
                                  </div>
                                  <div className="flex justify-between border-t border-brown-700 pt-1 font-semibold">
                                    <span className="text-white">Total charge</span>
                                    <span className="text-white">{formatPrice(playerPreview.totalCharge)}</span>
                                  </div>
                                </div>
                                <p className="text-xs text-brown-500">
                                  A card processing fee applies to any card payment and is disclosed here before you&apos;re charged, as required. You&apos;ll be taken to a secure checkout to complete payment — nothing is charged until then.
                                </p>
                              </div>
                            ) : (
                              <p className="text-sm text-brown-300">
                                {removed.length > 0
                                  ? `Remove ${removed.join(", ")} from this booking?`
                                  : "Save changes to your player list?"}
                                {playerPreview?.isLate && playerPreview.lateFeeDue && playerPreview.lateFeeCovered
                                  ? ` Because this is within 24 hours, a ${formatPrice(playerPreview.lateFeeDue)} late fee is kept from what you paid.`
                                  : within24Hours && !withinGracePeriod && removed.length > 0
                                  ? " A late cancellation fee will apply." : ""}
                                {playerPreview && playerPreview.creditGranted > 0
                                  ? ` You'll receive a ${formatPrice(playerPreview.creditGranted)} credit toward your next booking.`
                                  : ""}
                              </p>
                            )}
                            <div className="mt-3 flex gap-3">
                              <button
                                onClick={() => handleSavePlayers()}
                                disabled={savingPlayers}
                                className="rounded bg-mesa-accent px-4 py-2 text-sm font-semibold text-white hover:bg-yellow-600 disabled:opacity-50"
                              >
                                {savingPlayers ? "Saving..." : playerPreview?.paymentRequired ? "Continue to Payment" : "Confirm"}
                              </button>
                              <button
                                onClick={() => setShowPlayerConfirm(false)}
                                className="rounded bg-brown-700 px-4 py-2 text-sm text-brown-300 hover:bg-brown-600"
                              >
                                Go Back
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {/* Cancel Confirmation */}
                  {showCancelConfirm && !isDiscountedGroup && (
                    <div className="mt-6 rounded-lg border border-red-800 bg-red-900/20 p-4">
                      <p className="text-sm text-brown-300">
                        Are you sure you want to cancel this session?
                        {within24Hours && !withinGracePeriod && (
                          booking.isPackageBooking
                            ? " Since this is within 24 hours, this session will be forfeited from your package — no additional charge, but no refund either."
                            : " Since this is within 24 hours, 50% of the session fee will still be due per our rescheduling/cancellation policy."
                        )}
                      </p>
                      <div className="mt-3 flex gap-3">
                        <button
                          onClick={handleCancel}
                          disabled={cancelling}
                          className="rounded bg-red-700 px-4 py-2 text-sm font-semibold text-white hover:bg-red-600 disabled:opacity-50"
                        >
                          {cancelling ? "Cancelling..." : "Yes, Cancel"}
                        </button>
                        <button
                          onClick={() => setShowCancelConfirm(false)}
                          className="rounded bg-brown-700 px-4 py-2 text-sm text-brown-300 hover:bg-brown-600"
                        >
                          Go Back
                        </button>
                      </div>
                    </div>
                  )}
                </>
              ) : null}

              {/* Reschedule Section */}
              {showReschedule && (
                <div className="mt-6">
                  <h2 className="text-lg font-semibold">Pick a New Time</h2>

                  {/* Private / Group toggle */}
                  <div className="mt-3 flex gap-2">
                    <button
                      onClick={() => { setRescheduleType("private"); setSelectedGroupName(""); setSelectedGroupDate(""); }}
                      className={`rounded px-4 py-2 text-sm font-semibold transition ${rescheduleType === "private" ? "bg-mesa-accent text-white" : "bg-brown-800 text-brown-300 hover:bg-brown-700"}`}
                    >
                      Private
                    </button>
                    <button
                      onClick={() => { setRescheduleType("weekly"); setSelectedWindow(-1); setSelectedStart(0); setSelectedDuration(60); setUpsellExtra(0); }}
                      className={`rounded px-4 py-2 text-sm font-semibold transition ${rescheduleType === "weekly" ? "bg-mesa-accent text-white" : "bg-brown-800 text-brown-300 hover:bg-brown-700"}`}
                    >
                      Group
                    </button>
                  </div>

                  {/* ── PRIVATE ── */}
                  {rescheduleType === "private" && (
                    <>
                      {timeWindows.length === 0 && (
                        <p className="mt-4 text-sm text-brown-500">No available slots right now. Contact Artemios directly.</p>
                      )}
                      <div className="mt-4 space-y-3">
                        {timeWindows.map((w, wi) => {
                          const d = parseDateSafe(w.date);
                          const dayName = d.toLocaleDateString("en-US", { weekday: "long" });
                          const dateLabel = d.toLocaleDateString("en-US", { month: "long", day: "numeric" });
                          const totalAvailable = w.endMins - w.startMins;
                          return (
                            <button
                              key={wi}
                              onClick={() => {
                                setSelectedWindow(wi);
                                setSelectedStart(w.startMins);
                                setSelectedDuration(Math.min(60, totalAvailable));
                                setUpsellExtra(0);
                                setShowRescheduleForm(true);
                              }}
                              className="block w-full rounded-lg border border-brown-700 bg-brown-800/50 p-4 text-left transition hover:border-brown-500"
                            >
                              <p className="font-medium">{dayName}, {dateLabel}</p>
                              <p className="text-sm text-brown-400">{w.location} &bull; {w.startLabel} – {w.endLabel} &bull; {formatTrainerForDisplay(w.trainer)}</p>
                            </button>
                          );
                        })}
                      </div>
                    </>
                  )}

                  {/* ── GROUP ── */}
                  {rescheduleType === "weekly" && (() => {
                    // "Today" follows the business's ET calendar day, not
                    // the viewer's own — a client rescheduling from outside
                    // US time zones must see the same "today" cutoff every
                    // other client sees.
                    const todayY = todayET();
                    const today = new Date(todayY.year, todayY.month - 1, todayY.day);
                    const futureSessions = weeklySessions.filter(s => { const d = parseDateSafe(s.date); d.setHours(0, 0, 0, 0); return d >= today; });
                    const uniqueGroups = [...new Set(futureSessions.map(s => s.group))];
                    if (uniqueGroups.length === 0) {
                      return <p className="mt-4 text-sm text-brown-500">No group sessions available right now. Contact Artemios directly.</p>;
                    }
                    return (
                      <div className="mt-4 space-y-3">
                        {uniqueGroups.map(groupName => {
                          const groupSessions = futureSessions.filter(s => s.group === groupName);
                          const isGroupSelected = selectedGroupName === groupName;
                          return (
                            <div key={groupName} className={`rounded-lg border p-4 transition ${isGroupSelected ? "border-mesa-accent bg-mesa-accent/10" : "border-brown-700 bg-brown-800/50"}`}>
                              <button onClick={() => { setSelectedGroupName(isGroupSelected ? "" : groupName); setSelectedGroupDate(""); }} className="w-full text-left">
                                <p className="font-medium text-white">{groupName}</p>
                              </button>
                              {isGroupSelected && (
                                <div className="mt-3 space-y-2">
                                  {groupSessions.map(s => {
                                    const key = `${s.date}|${s.startTime}|${s.group || ""}`;
                                    const enrolled = groupEnrollment[key] || 0;
                                    const spotsLeft = s.maxSpots - enrolled;
                                    const isFull = spotsLeft <= 0;
                                    return (
                                      <button key={s.date} disabled={isFull}
                                        onClick={() => { setSelectedGroupDate(s.date); setShowRescheduleForm(true); }}
                                        className={`w-full rounded border p-3 text-left transition ${isFull ? "cursor-not-allowed border-brown-800 bg-brown-900/50 opacity-50" : "border-brown-700 bg-brown-800 hover:border-brown-500"}`}>
                                        <p className="text-sm font-medium text-white">{fmtDate(s.date)}</p>
                                        <p className="mt-0.5 text-xs text-brown-400">{s.startTime}–{s.endTime} · {s.location} · {formatTrainerForDisplay(s.trainer)}</p>
                                        {(isFull || spotsLeft <= 3) && (
                                          <p className={`mt-0.5 text-xs ${isFull ? "text-red-400" : "text-yellow-400"}`}>
                                            {isFull ? "Full" : `${spotsLeft} spot${spotsLeft !== 1 ? "s" : ""} left`}
                                          </p>
                                        )}
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })()}

                  <div className="mt-6">
                    <button
                      onClick={() => { setShowReschedule(false); setSelectedWindow(-1); setSelectedStart(0); setSelectedDuration(60); setUpsellExtra(0); setSelectedGroupName(""); setSelectedGroupDate(""); }}
                      className="rounded bg-brown-700 px-4 py-2 text-sm text-brown-300 hover:bg-brown-600"
                    >
                      Go Back
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {error && <p className="mt-4 text-sm text-red-400">{error}</p>}
        </div>
      </div>

      {/* Reschedule registration form modal */}
      {showRescheduleForm && (() => {
        const w = rescheduleType === "private" ? timeWindows[selectedWindow] : null;
        const groupSession = rescheduleType === "weekly"
          ? weeklySessions.find(s => s.group === selectedGroupName && s.date === selectedGroupDate)
          : null;

        const startOptions: number[] = w ? (() => { const opts: number[] = []; for (let t = w.startMins; t <= w.endMins - 60; t += 15) opts.push(t); return opts; })() : [];
        const durOptions: number[] = w ? (() => { const opts: number[] = []; for (let dur = 60; dur <= w.endMins - selectedStart; dur += 15) opts.push(dur); return opts; })() : [];

        const upsellExtras = w && !hideUpsell && upsellExtra === 0 ? (() => {
          const remaining = w.endMins - (selectedStart + selectedDuration);
          if (remaining <= 0 || remaining >= 60) return [];
          return [15, 30].filter(e => e <= remaining);
        })() : [];

        const sessionLabel = w
          ? `${parseDateSafe(w.date).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })} · ${w.location}`
          : groupSession
          ? `${fmtDate(groupSession.date)} · ${groupSession.startTime}–${groupSession.endTime} · ${groupSession.location}`
          : "";

        const canSubmit = rescheduleFormFirstName.trim() && rescheduleFormLastName.trim() && rescheduleFormPhone.trim() &&
          reschedulePlayers.every(p => p.firstName?.trim() && p.lastName?.trim() && p.dob.length >= 8 && p.grade && p.gender);

        return (
          <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/70 p-4 overflow-y-auto">
            <div className="w-full max-w-lg rounded-2xl bg-brown-900 p-6 shadow-2xl my-4">
              <div className="flex items-center justify-between">
                <h3 className="text-xl font-bold">Reschedule Session</h3>
                <button onClick={() => setShowRescheduleForm(false)} className="text-2xl text-brown-400 hover:text-white">&times;</button>
              </div>
              <p className="mt-1 text-sm text-brown-400">{sessionLabel}</p>

              <div className="mt-4 space-y-4">
                {/* Time picker — private only */}
                {w && (
                  <div className="rounded-lg border border-brown-700 bg-brown-800/50 p-4">
                    <p className="mb-3 text-sm font-medium text-brown-300">Select your time</p>
                    <div className="flex flex-wrap items-end gap-3">
                      <div>
                        <label className="mb-1 block text-xs text-brown-400">Start</label>
                        <select value={selectedStart} onChange={e => { const v = parseInt(e.target.value); setSelectedStart(v); if (selectedDuration > w.endMins - v) setSelectedDuration(Math.max(60, w.endMins - v)); }} className="rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-sm text-white focus:border-mesa-accent focus:outline-none">
                          {startOptions.map(t => <option key={t} value={t}>{formatTimeFromMins(t)}</option>)}
                        </select>
                      </div>
                      <div>
                        <label className="mb-1 block text-xs text-brown-400">Duration</label>
                        <select value={selectedDuration} onChange={e => setSelectedDuration(parseInt(e.target.value))} className="rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-sm text-white focus:border-mesa-accent focus:outline-none">
                          {durOptions.map(dur => <option key={dur} value={dur}>{dur} min</option>)}
                        </select>
                      </div>
                      <p className="text-sm text-brown-300 pb-2">{formatTimeFromMins(selectedStart)} – {formatTimeFromMins(selectedStart + selectedDuration + upsellExtra)}</p>
                    </div>

                    {upsellExtra > 0 && (
                      <div className="mt-3 flex items-center justify-between rounded-lg bg-green-900/20 px-3 py-2">
                        <p className="text-sm text-green-400">+{upsellExtra} min added at 50% off</p>
                        <button type="button" onClick={() => setUpsellExtra(0)} className="text-xs text-brown-500 hover:text-red-400">Remove</button>
                      </div>
                    )}

                    {upsellExtras.length > 0 && (
                      <div className="mt-3 rounded-lg border border-green-800/50 bg-green-900/20 p-3">
                        <p className="text-sm font-semibold text-green-400">Extend your session?</p>
                        <p className="mt-1 text-xs text-brown-300">Add extra time at half price.</p>
                        <div className="mt-2 flex flex-wrap gap-2">
                          {upsellExtras.map(extra => {
                            const cost = getPrivatePrice(extra, 1, getTrainerTier(w?.trainer)) * 0.5;
                            return <button key={extra} type="button" onClick={() => setUpsellExtra(extra)} className="rounded bg-green-800/40 px-3 py-2 text-sm text-green-300 hover:bg-green-800/60">+{extra} min (+{formatPrice(cost)})</button>;
                          })}
                          <button type="button" onClick={() => { setHideUpsell(true); localStorage.setItem("mesa_hide_upsell", "true"); }} className="text-xs text-brown-500 hover:text-brown-400 self-center ml-2">Don&apos;t show this again</button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Parent info */}
                <div>
                  <label className="mb-1 block text-sm font-medium text-brown-300">Parent / Guardian Name <span className="text-red-500">*</span></label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input type="text" required placeholder="First name" value={rescheduleFormFirstName} onChange={e => setRescheduleFormFirstName(e.target.value)} className="w-full rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none" />
                    <input type="text" required placeholder="Last name" value={rescheduleFormLastName} onChange={e => setRescheduleFormLastName(e.target.value)} className="w-full rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none" />
                  </div>
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium text-brown-300">Email <span className="text-red-500">*</span></label>
                  <input type="email" value={rescheduleFormEmail} readOnly className="w-full rounded-lg border border-brown-700 bg-brown-800/50 px-3 py-2 text-brown-400 focus:outline-none cursor-not-allowed" />
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium text-brown-300">Phone <span className="text-red-500">*</span></label>
                  <input type="tel" required value={rescheduleFormPhone} onChange={e => setRescheduleFormPhone(e.target.value)} className="w-full rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none" />
                </div>

                {/* Players */}
                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <label className="text-sm font-medium text-brown-300">Player(s) <span className="text-red-500">*</span></label>
                    <button
                      type="button"
                      onClick={() => setReschedulePlayers(prev => {
                        setExpandedPlayers(s => new Set(s).add(prev.length));
                        return [...prev, { name: "", firstName: "", lastName: "", dob: "", grade: "", gender: "" }];
                      })}
                      className="text-sm text-mesa-accent hover:text-yellow-300"
                    >
                      + Add another player
                    </button>
                  </div>
                  {reschedulePlayers.map((player, i) => {
                    const isExpanded = expandedPlayers.has(i) || !player.firstName?.trim() || !player.lastName?.trim() || !player.dob || !player.grade || !player.gender;
                    return (
                    <div key={i} className="flex flex-col gap-2 pb-2">
                      {isExpanded ? (
                        <div
                          onClick={() => collapseReschedulePlayer(i)}
                          className="rounded-lg border-2 border-mesa-accent bg-brown-800 p-3 shadow-lg shadow-black/30 space-y-2 cursor-pointer"
                        >
                          {reschedulePlayers.length > 1 && (
                            <div className="flex justify-end -mt-1 -mr-1">
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); setReschedulePlayers(prev => prev.filter((_, j) => j !== i)); }}
                                className="flex h-7 w-7 items-center justify-center rounded-full text-brown-300 hover:bg-brown-900 hover:text-red-400 text-xl leading-none"
                              >
                                &times;
                              </button>
                            </div>
                          )}
                          <div className="space-y-2">
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                              <div>
                                <label className="mb-1 block text-xs text-brown-300">First Name <span className="text-red-500">*</span></label>
                                <input
                                  type="text"
                                  placeholder="First name"
                                  required
                                  value={player.firstName}
                                  onChange={e => updateReschedulePlayerName(i, "first", e.target.value)}
                                  onClick={(e) => e.stopPropagation()}
                                  className="w-full rounded-lg border border-mesa-accent/40 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none"
                                />
                              </div>
                              <div>
                                <label className="mb-1 block text-xs text-brown-300">Last Name <span className="text-red-500">*</span></label>
                                <input
                                  type="text"
                                  placeholder="Last name"
                                  required
                                  value={player.lastName}
                                  onChange={e => updateReschedulePlayerName(i, "last", e.target.value)}
                                  onClick={(e) => e.stopPropagation()}
                                  className="w-full rounded-lg border border-mesa-accent/40 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none"
                                />
                              </div>
                            </div>
                            <div>
                              <label className="mb-1 block text-xs text-brown-300">Date of Birth <span className="text-red-500">*</span></label>
                              <DobInput value={player.dob} onChange={v => setReschedulePlayers(prev => prev.map((p, j) => j === i ? { ...p, dob: v } : p))} required />
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                              <div>
                                <label className="mb-1 block text-xs text-brown-300">Grade <span className="text-red-500">*</span></label>
                                <select required value={player.grade} onChange={e => setReschedulePlayers(prev => prev.map((p, j) => j === i ? { ...p, grade: e.target.value } : p))} onClick={(e) => e.stopPropagation()} className="w-full rounded-lg border border-mesa-accent/40 bg-brown-800 px-3 py-2 text-white text-sm focus:border-mesa-accent focus:outline-none">
                                  <option value="">Select grade...</option>
                                  <option value="K">Kindergarten</option>
                                  <option value="1">1st Grade</option><option value="2">2nd Grade</option><option value="3">3rd Grade</option><option value="4">4th Grade</option><option value="5">5th Grade</option><option value="6">6th Grade</option><option value="7">7th Grade</option><option value="8">8th Grade</option><option value="9">9th Grade</option><option value="10">10th Grade</option><option value="11">11th Grade</option><option value="12">12th Grade</option>
                                  <option value="College +">College / Pro</option>
                                  <option value="Adult">Adult</option>
                                </select>
                              </div>
                              <div>
                                <label className="mb-1 block text-xs text-brown-300">Gender <span className="text-red-500">*</span></label>
                                <select required value={player.gender} onChange={e => setReschedulePlayers(prev => prev.map((p, j) => j === i ? { ...p, gender: e.target.value } : p))} onClick={(e) => e.stopPropagation()} className="w-full rounded-lg border border-mesa-accent/40 bg-brown-800 px-3 py-2 text-white text-sm focus:border-mesa-accent focus:outline-none">
                                  <option value="">Select...</option>
                                  <option value="male">Male</option>
                                  <option value="female">Female</option>
                                </select>
                              </div>
                            </div>
                          </div>
                          {player.name && (
                            <div className="flex justify-end pt-1">
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); toggleReschedulePlayerExpanded(i); }}
                                className="rounded bg-mesa-accent px-4 py-1.5 text-xs font-semibold text-white hover:bg-yellow-600 transition"
                              >
                                Save Changes
                              </button>
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="flex items-center justify-between gap-3 rounded-full border-2 border-mesa-accent bg-brown-800 py-1.5 pl-4 pr-2 shadow-lg shadow-black/30 hover:bg-brown-700 transition min-w-[180px]">
                          <button
                            type="button"
                            onClick={() => toggleReschedulePlayerExpanded(i)}
                            className="flex flex-1 h-7 items-center gap-2 text-sm text-white text-left"
                          >
                            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="text-mesa-accent shrink-0">
                              <polyline points="6 9 12 15 18 9" />
                            </svg>
                            <span className="font-medium whitespace-nowrap">{player.name || "Player"}</span>
                            {player.grade && <span className="text-brown-300 text-xs whitespace-nowrap">Grade {player.grade}</span>}
                          </button>
                          {reschedulePlayers.length > 1 && (
                            <button
                              type="button"
                              onClick={() => setReschedulePlayers(prev => prev.filter((_, j) => j !== i))}
                              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-brown-300 hover:bg-brown-900 hover:text-red-400 text-xl leading-none"
                            >
                              &times;
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                    );
                  })}
                </div>

                {/* Price summary */}
                {(w || groupSession) && (() => {
                  const kidCount = reschedulePlayers.length;
                  if (w) {
                    const totalMins = selectedDuration + upsellExtra;
                    const wTrainerTier = getTrainerTier(w.trainer);
                    const price = getPrivatePrice(totalMins, kidCount, wTrainerTier);
                    const isGroupRate = kidCount >= 4;
                    return (
                      <div className={`rounded-lg px-4 py-3 text-sm ${isGroupRate ? "border border-yellow-700/50 bg-yellow-900/20" : "bg-brown-800/50"}`}>
                        <div className="flex items-center justify-between">
                          <span className={isGroupRate ? "text-yellow-300 font-semibold" : "text-brown-300"}>
                            {isGroupRate ? "Group rate applies (4+ players)" : "Session price"}
                          </span>
                          <span className={`font-bold ${isGroupRate ? "text-yellow-300" : "text-mesa-accent"}`}>
                            {formatPrice(price)}
                          </span>
                        </div>
                        {isGroupRate ? (
                          <p className="mt-1 text-xs text-yellow-400/80">
                            Rate changed from ${PRIVATE_RATE_BY_TIER[wTrainerTier]}/hr to ${GROUP_PRIVATE_RATE_BY_TIER[wTrainerTier]}/hr — {kidCount} players · {totalMins} min
                          </p>
                        ) : (
                          <p className="mt-0.5 text-xs text-brown-500">
                            ${PRIVATE_RATE_BY_TIER[wTrainerTier]}/hr · {kidCount} player{kidCount !== 1 ? "s" : ""} · {totalMins} min
                          </p>
                        )}
                      </div>
                    );
                  }
                  if (groupSession) {
                    const isOriginalGroup = booking?.type === "weekly";
                    const discountedPerPlayer = isOriginalGroup && booking?.sessionPrice != null && (booking?.totalParticipants || 0) > 0
                      ? booking.sessionPrice / booking.totalParticipants
                      : null;
                    const perPlayer = discountedPerPlayer ?? groupSession.price;
                    const total = perPlayer * kidCount;
                    const isDiscounted = discountedPerPlayer != null && discountedPerPlayer < groupSession.price;
                    return (
                      <div className="rounded-lg bg-brown-800/50 px-4 py-3 text-sm">
                        <div className="flex items-center justify-between">
                          <span className="text-brown-300">Session total</span>
                          <span className="font-bold text-mesa-accent">{formatPrice(total)}</span>
                        </div>
                        <p className="mt-0.5 text-xs text-brown-500">
                          {formatPrice(perPlayer)}/player · {kidCount} player{kidCount !== 1 ? "s" : ""}
                          {isDiscounted && <span className="text-green-400 ml-1">· discounted rate from original booking</span>}
                        </p>
                      </div>
                    );
                  }
                })()}

                {/* Referral credit widget — private reschedule only */}
                {rescheduleType === "private" && (
                  <div className={`rounded-lg border px-4 py-3 transition ${creditBalance !== null && creditBalance > 0 ? "border-green-700 bg-green-900/20" : "border-brown-700 bg-brown-800/30 opacity-60"}`}>
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className={`text-sm font-medium ${creditBalance !== null && creditBalance > 0 ? "text-green-300" : "text-brown-400"}`}>
                          Referral Credit
                        </p>
                        <p className={`text-xs mt-0.5 ${creditBalance !== null && creditBalance > 0 ? "text-green-400" : "text-brown-600"}`}>
                          {creditBalance === null
                            ? "Checking..."
                            : creditBalance === 0
                            ? (REFERRAL_PROGRAM_ENABLED ? "0 credits available — refer a friend to earn one!" : "0 credits available")
                            : `${creditBalance} credit${creditBalance !== 1 ? "s" : ""} available — use 1 for a $${REFERRAL_CREDIT_SESSION_PRICE} session`}
                        </p>
                      </div>
                      {creditBalance !== null && creditBalance > 0 && !useReferralCredit && (
                        <button type="button" onClick={() => setUseReferralCredit(true)}
                          className="shrink-0 rounded-lg bg-green-800 hover:bg-green-700 px-3 py-1.5 text-xs font-medium text-green-200 transition">
                          Use 1 Credit
                        </button>
                      )}
                      {useReferralCredit && (
                        <button type="button" onClick={() => setUseReferralCredit(false)}
                          className="shrink-0 text-xs text-brown-400 hover:text-white transition">
                          Remove
                        </button>
                      )}
                    </div>
                    {useReferralCredit && (
                      <div className="mt-2">
                        <span className="rounded-full bg-green-900/60 px-2 py-0.5 text-xs font-medium text-green-300">{`✓ Credit applied — $${REFERRAL_CREDIT_SESSION_PRICE} for this session`}</span>
                      </div>
                    )}
                  </div>
                )}

                {error && <p className="text-sm text-red-400">{error}</p>}

                <button
                  type="button"
                  onClick={() => handleReschedule()}
                  disabled={rescheduling || !canSubmit}
                  className="w-full rounded-lg bg-mesa-accent py-3 font-semibold text-white transition hover:bg-yellow-600 disabled:opacity-50"
                >
                  {rescheduling ? "Rescheduling..." : "Confirm Reschedule"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Coach Z NCAA Notice — informational only, never blocks the change */}
      {showCoachZNotice && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-sm rounded-2xl border border-yellow-700 bg-brown-900 p-6 shadow-2xl">
            <h3 className="text-lg font-bold text-yellow-400">A Quick Note About Coach Z</h3>
            <p className="mt-2 text-sm text-brown-300">{COACH_Z_NCAA_NOTICE_MESSAGE}</p>
            <div className="mt-5 flex gap-3">
              <button
                onClick={() => { setShowCoachZNotice(false); setCoachZNoticeContext(null); }}
                className="flex-1 rounded-lg bg-brown-700 px-4 py-2 text-sm text-brown-300 hover:bg-brown-600"
              >
                Choose a Different Trainer
              </button>
              <button
                onClick={() => {
                  setShowCoachZNotice(false);
                  if (coachZNoticeContext === "reschedule") handleReschedule(true);
                  else if (coachZNoticeContext === "players") handleSavePlayers(true);
                  setCoachZNoticeContext(null);
                }}
                className="flex-1 rounded-lg bg-yellow-700 px-4 py-2 text-sm font-semibold text-white hover:bg-yellow-600"
              >
                Continue Anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
