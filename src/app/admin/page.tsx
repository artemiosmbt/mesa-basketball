"use client";

import { useState, useEffect, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { authClient, resolveAuthRole, type AuthContext } from "@/lib/auth";
import type { WeeklySession, Camp, PrivateSlot } from "@/lib/sheets";
import { fullPriceForType, calcPrivatePrice as calcPrivatePricePreview, getTrainerTier, effectiveSessionPrice, REFERRAL_CREDIT_SESSION_PRICE } from "@/lib/pricing";
import { trainerNamesMatch, normalizeTrainerNameForComparison, ALL_TRAINER_NAMES, sortTrainerNames, OWNER_TRAINER_NAME } from "@/lib/trainers";
import { formatTime12 as stpaulsTime12, nyNow as stpaulsNyNow, toMinutes as stpaulsToMinutes } from "@/lib/stpauls";
import { type CanonicalGroupId } from "@/lib/athletes";
import { CANONICAL_GROUPS } from "@/lib/group-matching";
import StPaulsPracticesTab from "./StPaulsPracticesTab";
import PairedTimesTab, { type PairedData } from "./PairedTimesTab";
import { isOnPairedTime, type PairedTime } from "@/lib/paired-times";

interface Registration {
  id: string;
  created_at: string;
  parent_name: string;
  email: string;
  phone: string;
  kids: string;
  type: string;
  session_details: string;
  booked_date: string | null;
  booked_start_time: string | null;
  booked_end_time: string | null;
  booked_location: string | null;
  booked_group: string | null;
  booked_trainer: string | null;
  manage_token: string;
  sms_consent: boolean;
  status: string;
  session_price: number | null;
  total_participants: number;
  referral_code: string | null;
  is_free: boolean;
  used_referral_credit: boolean;
  is_paid?: boolean;
  applied_account_credit?: number | null;
  is_late_cancel?: boolean;
  camp_day_late_fee?: number | null;
  package_id?: string | null;
  // Computed server-side (see src/lib/admin-registration-enrichment.ts) —
  // replaces the old client-side packageMembership/weeklyDiscountRates
  // useMemos, which needed the full unfiltered dataset in memory to get
  // this positional/tier math right.
  within_package?: boolean;
  package_paid?: boolean;
  // The linked package's dates (calendar month, or 30 days from purchase).
  package_first_day?: string;
  package_last_day?: string;
  weekly_discount_rate?: number;
  // Whether anything was actually paid for this booking, and by what. Has to
  // come from the server: a card payment lives on stripe_payment_intent_id
  // (never sent to the browser) and a package-covered one lives on the
  // package row, so `is_paid` alone — which neither of those sets — made the
  // cancel box claim a paid session had nothing to refund.
  was_paid?: boolean;
  paid_via?: "card" | "credit" | "package" | "manual" | "none";
}

interface CancelPreview {
  paidVia: "card" | "credit" | "package" | "manual" | "none";
  isLate: boolean;
  previewUnavailable: boolean;
  appliedCreditReturned: number;
  referralCreditReturned: boolean;
  onTimeAmount: number;
  lateAmount: number;
  lateFeeKept: number;
  packageSessionValue: number | null;
  hasOriginalCard: boolean;
  paidViaBatch: boolean;
  maxRefundAmount: number;
}

interface ProfileKid {
  id?: string;
  name: string;
  dob: string;
  grade: string;
  gender?: string;
  groups?: CanonicalGroupId[];
  hidden?: boolean;
}

interface RescheduleForm {
  group: string;
  date: string;
  start: string;
  end: string;
  location: string;
  trainer: string;
  // Per-session rate from the sheet for the picked weekly group (not yet
  // multiplied by player count) — used to preview the price before saving.
  price?: number;
}

// Matches api/admin/data's ?view=clients response shape.
interface ClientSummary {
  name: string;
  email: string;
  phone: string;
  kids: string;
  athleteCount: number;
  count: number;
  lastDate: number;
  videoConsent: boolean | null;
  referralsAvailable: number;
  referralsTotal: number;
}

interface ScheduleData {
  weeklySchedule: WeeklySession[];
  camps: Camp[];
  privateSlots: PrivateSlot[];
}

const TYPE_LABELS: Record<string, string> = {
  weekly: "Group",
  pickup: "Pickup",
  camp: "Camp",
  private: "Private",
  "group-private": "Group Private",
};

function isPickup(r: { type: string; session_details: string }): boolean {
  return r.type === "weekly" && r.session_details?.toLowerCase().includes("pickup");
}

// Whether a weekly booking was part of a bulk/volume-discounted purchase
// (the 10%/15% off for booking several sessions at once) — the full-
// forfeiture late-cancel/reschedule policy only applies to those, not a
// plain 1-3 session weekly booking at the regular rate. Mirrors the same
// live-rate comparison the server uses (session_price vs. the group's
// actual current sheet rate).
function isBulkDiscountedWeekly(r: Registration, weeklySchedule: WeeklySession[]): boolean {
  if (r.type !== "weekly" || r.session_price == null || !r.booked_date || !r.booked_start_time) return false;
  const groupLabel = r.booked_group || r.session_details?.split(" — ")[0] || "";
  const match = weeklySchedule.find((s) => s.group === groupLabel && s.date === r.booked_date && s.startTime === r.booked_start_time);
  if (!match) return false;
  const standardRate = match.price * (r.total_participants || 1);
  return r.session_price < standardRate;
}

function typePill(type: string, sessionDetails?: string) {
  if (type === "weekly" && sessionDetails?.toLowerCase().includes("pickup")) return "bg-orange-900/60 text-orange-400";
  switch (type) {
    case "private": return "bg-mesa-accent/30 text-mesa-accent";
    case "weekly": return "bg-blue-900/60 text-blue-300";
    case "camp": return "bg-purple-900/60 text-purple-300";
    case "group-private": return "bg-green-900/60 text-green-300";
    default: return "bg-brown-800 text-brown-300";
  }
}

function typePillLabel(type: string, sessionDetails?: string) {
  if (type === "weekly" && sessionDetails?.toLowerCase().includes("pickup")) return "Pickup";
  return TYPE_LABELS[type] || type;
}

// Session wall-clock times are always America/New_York (the business's own
// timezone), never the browser's — this admin dashboard gets opened from
// wherever the admin happens to be (including well outside US time zones).
// "Double conversion" trick to get the ET offset without a timezone
// database: guess the UTC instant as if the wall-clock numbers WERE UTC,
// check what ET wall-clock time that guess actually renders as, then shift
// by the difference. Naturally picks up EDT vs EST for the date in question.
function etWallClockToMs(y: number, m: number, d: number, h: number, min: number): number {
  const guessMs = Date.UTC(y, m - 1, d, h, min);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(guessMs));
  const get = (t: string) => parseInt(parts.find((p) => p.type === t)?.value || "0", 10);
  const seenAsUTC = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"));
  return guessMs + (guessMs - seenAsUTC);
}

// Absolute instant (real UTC ms, safe to compare against Date.now()) that a
// session's booked date/time falls at, interpreting the date/time as
// America/New_York wall-clock — see etWallClockToMs above. Previously used
// new Date(date) + d.setHours(...), which set the hour in the BROWSER's
// local timezone; from outside US time zones that silently mis-timed every
// upcoming/past cutoff by the offset between the browser's zone and Eastern.
function sessionMs(date: string | null, startTime: string | null): number {
  if (!date) return 0;
  const key = parseDateKey(date);
  if (!key) return 0;
  const [y, m, d] = key.split("-").map(Number);
  let h = 0, min = 0;
  if (startTime) {
    const match = startTime.match(/(\d+):(\d+)\s*(AM|PM)/i);
    if (match) {
      h = parseInt(match[1]);
      min = parseInt(match[2]);
      if (match[3].toUpperCase() === "PM" && h !== 12) h += 12;
      if (match[3].toUpperCase() === "AM" && h === 12) h = 0;
    }
  }
  return etWallClockToMs(y, m, d, h, min);
}

// Same non-ISO-date-string hazard as formatDateHeader below — see its
// comment. Same fix: route through parseDateKey, build the label from an
// unambiguous local three-arg Date.
function formatDate(d: string | null): string {
  if (!d) return "—";
  const key = parseDateKey(d);
  if (!key) return d;
  const [y, m, day] = key.split("-").map(Number);
  return new Date(y, m - 1, day).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

// Kids are stored as "Name (DOB: ..., Grade: ..., Gender: ...), Name2 (...)"
// — the DOB/Grade/Gender fields inside the parens have commas of their own,
// so splitting on "," first (the old approach) chopped each parenthetical
// into its own fragment and leaked "Grade: 5th"/"Gender: Male)" through as
// if they were additional athlete names. Strip every "(...)" group first,
// so splitting on "," afterward only ever splits between real names.
function athleteNames(kids: string) {
  return kids ? kids.replace(/\([^)]*\)/g, "").split(",").map((k) => k.trim()).filter(Boolean).join(", ") : "—";
}

// Last whitespace-separated token of a name, or "" if it's a single word
// (nothing to call a "last name"). Used both to display a last name for an
// athlete who was only ever saved with a first name, and to sort the Groups
// tab by last name so siblings land next to each other.
function lastNameOf(fullName: string): string {
  const parts = (fullName || "").trim().split(/\s+/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1] : "";
}

// Shape returned by /api/admin/group-blast in preview mode. Mirrors
// BlastPreview in src/lib/group-blast-sms.ts.
interface BlastPreviewData {
  targetDate: string;
  dateLabel: string;
  sessionsOnDate: number;
  groupsOnDate: string[];
  recipients: {
    email: string;
    parentName: string;
    phone: string;
    sessions: { group: string; timeLabel: string; location: string; athleteNames: string[] }[];
    message: string;
  }[];
  skippedNoConsent: { email: string; parentName: string; reason: string }[];
  skippedAlreadyBooked: number;
  previousSends: { sentAt: string; textsSent: number }[];
}

// Groups-tab-only display fallback — an athlete saved with just a first
// name borrows the parent's last name so there's something to show/sort
// by. Purely cosmetic: never written back to the athlete's saved data.
function groupsTabDisplayName(athleteName: string, parentName: string): { displayName: string; sortLastName: string } {
  const athleteLast = lastNameOf(athleteName);
  if (athleteLast) return { displayName: athleteName, sortLastName: athleteLast };
  const parentLast = lastNameOf(parentName);
  return parentLast
    ? { displayName: `${athleteName} ${parentLast}`, sortLastName: parentLast }
    : { displayName: athleteName, sortLastName: athleteName };
}

function nameTokens(name: string): string[] {
  return name.toLowerCase().split(/\s+/).filter(Boolean);
}

// Matches on a first OR last name token from either the parent or any
// player — "smith" finds "John Smith" the parent, and separately finds any
// client with a player named "Smith", not just an exact full-name match.
function clientMatchesSearch(c: { name: string; kids: string }, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const parentTokens = nameTokens(c.name);
  const playerTokens = c.kids === "—" ? [] : c.kids.split(",").flatMap((k) => nameTokens(k));
  return [...parentTokens, ...playerTokens].some((t) => t.includes(q));
}

function sessionText(details: string) {
  return details ? details.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "").split("\n")[0] : "—";
}

// Money, never bare-float. A raw template literal rendered 42.5 as "$42.5",
// which reads as broken rather than as a price. Whole dollars stay clean
// ($50), anything with cents gets both of them ($42.50).
function usd(amount: number): string {
  return Number.isInteger(amount) ? `$${amount}` : `$${amount.toFixed(2)}`;
}

function formatPrice(price: number | null): string {
  if (price == null) return "—";
  return usd(price);
}

// Full session rate before any account credit is netted out — the base
// priceDisplay() builds on. weekly_discount_rate is computed server-side
// (see src/lib/admin-registration-enrichment.ts) and attached directly to
// the row, rather than passed in as a separately-fetched Map.
function preCreditPrice(r: Registration): number {
  const isPrivateType = r.type === "private" || r.type === "group-private";
  let basePrice: number;
  if (r.session_price != null) {
    basePrice = r.session_price;
  } else if (r.type === "weekly" && r.weekly_discount_rate != null) {
    basePrice = Math.round(50 * (r.total_participants || 1) * (1 - r.weekly_discount_rate));
  } else {
    basePrice = fullPriceForType(r.type, getTrainerTier(r.booked_trainer));
  }
  return effectiveSessionPrice(basePrice, r.is_free, isPrivateType, !!r.used_referral_credit);
}

// A flat dollar figure would hide that a $0 (or reduced) balance came from
// spending account credit, not from nothing being owed — so break it out:
// "$X credit" when credit covered it in full, "$X credit, $Y card" when it
// only covered part, otherwise the plain amount exactly as before.
function priceDisplay(r: Registration): string {
  const total = preCreditPrice(r);
  const credit = Math.min(r.applied_account_credit || 0, total);
  const owed = Math.max(0, total - credit);
  if (credit <= 0) return formatPrice(owed);
  if (owed <= 0) return `${usd(credit)} credit`;
  return `${usd(credit)} credit, ${usd(owed)} card`;
}

function daysAway(dateStr: string | null): { label: string; cls: string } | null {
  if (!dateStr) return null;
  const sessionKey = parseDateKey(dateStr);
  if (!sessionKey) return null;
  const [sy, sm, sd] = sessionKey.split("-").map(Number);
  const [ty, tm, td] = todayKeyET().split("-").map(Number);
  const sessionDay = Date.UTC(sy, sm - 1, sd);
  const todayDay = Date.UTC(ty, tm - 1, td);
  const diff = Math.round((sessionDay - todayDay) / 86400000);
  if (diff === 0) return { label: "today", cls: "bg-green-900/40 text-green-400" };
  if (diff === 1) return { label: "tomorrow", cls: "bg-blue-900/40 text-blue-400" };
  if (diff === -1) return { label: "yesterday", cls: "bg-orange-900/40 text-orange-400" };
  if (diff > 0) return { label: `in ${diff} days`, cls: "bg-blue-900/40 text-blue-400" };
  return { label: `${Math.abs(diff)} days ago`, cls: "bg-orange-900/40 text-orange-400" };
}

// Shared status badge styling/label — used everywhere a registration's
// status is shown (client detail view, upcoming, past).
function statusBadge(status: string, isPast?: boolean, feeKept?: boolean): { cls: string; label: string } {
  if (status === "cancelled" && feeKept) return { cls: "bg-red-900/40 text-red-400", label: "cancelled · fee kept" };
  if (status === "pending_payment") return { cls: "bg-blue-900/40 text-blue-400", label: "awaiting payment" };
  if (status === "payment_abandoned") return { cls: "bg-brown-700 text-brown-300", label: "abandoned" };
  if (status === "no_show") return { cls: "bg-orange-900/40 text-orange-400", label: "no show" };
  if (status === "confirmed") {
    return isPast
      ? { cls: "bg-brown-800 text-brown-400", label: "completed" }
      : { cls: "bg-green-900/40 text-green-400", label: isPast === undefined ? "confirmed" : "scheduled" };
  }
  return { cls: "bg-red-900/40 text-red-400", label: status };
}

// A pending_payment/payment_abandoned row is safe to delete — nothing was
// ever charged, no slot needs freeing — but a *just-created* pending_payment
// row still has a small chance the client is mid-checkout right now, with
// Stripe's webhook about to confirm it a few seconds later. payment_abandoned
// is always safe (Stripe already told us that checkout genuinely expired);
// pending_payment needs a few minutes' buffer first so deleting one can never
// race a real, in-flight payment confirmation.
function isDeletablePending(r: Registration): boolean {
  if (r.status === "payment_abandoned") return true;
  if (r.status !== "pending_payment") return false;
  return Date.now() - new Date(r.created_at).getTime() > 3 * 60 * 1000;
}

function toDateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// The business runs on US Eastern time, but the admin dashboard can be
// opened from anywhere (e.g. while traveling) — "today" has to reflect
// Mesa's calendar date, not whatever timezone the browser/device happens to
// be in, or every "Today" bucket and days-away label silently goes stale the
// moment someone opens this from outside US time zones. Mirrors the exact
// same America/New_York computation admin/data/route.ts already uses
// server-side (see its "Today is computed in America/New_York" comment) —
// this is that same fix applied to the client-side re-bucketing that happens
// on top of the server's response.
function todayKeyET(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

// Session date strings get parsed the same defensive way used elsewhere in
// this codebase (see formatDateWithDay in sms.ts, sessionIsUpcoming in the
// cron routes): anchored at noon via a LOCAL (no "Z"/offset) time literal,
// never bare "YYYY-MM-DD" — the latter parses as UTC midnight, which
// getFullYear/getMonth/getDate then read back in whatever timezone the code
// happens to run in, silently shifting the calendar day by one in timezones
// on the other side of UTC from wherever the string was generated.
function parseDateKey(dateStr: string): string {
  const anchored = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? `${dateStr}T12:00:00` : `${dateStr} 12:00:00`;
  const d = new Date(anchored);
  return isNaN(d.getTime()) ? "" : toDateKey(d);
}

// --- Reschedule dropdown helpers -------------------------------------------

function splitCampTime(time: string): { start: string; end: string } {
  const parts = time.split(/\s*[-–]\s*/);
  return { start: parts[0]?.trim() || time, end: parts[1]?.trim() || parts[0]?.trim() || time };
}

function dateSortKey(d: string): number {
  const t = new Date(d + " 12:00:00").getTime();
  return isNaN(t) ? 0 : t;
}

// Mirrors the pricing formulas in /api/admin/reschedule so the confirm step
// can preview the price before saving — the server always has the final say.
function parseTimeToMinsClient(t: string): number {
  const m = t.match(/(\d+):(\d+)\s*(AM|PM)/i);
  if (!m) return 0;
  let h = parseInt(m[1]);
  const min = parseInt(m[2]);
  const period = m[3].toUpperCase();
  if (period === "PM" && h !== 12) h += 12;
  if (period === "AM" && h === 12) h = 0;
  return h * 60 + min;
}

function formatTimeFromMinsClient(mins: number): string {
  const h24 = Math.floor(mins / 60);
  const m = mins % 60;
  const period = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 === 0 ? 12 : h24 > 12 ? h24 - 12 : h24;
  return `${h12}:${m.toString().padStart(2, "0")} ${period}`;
}

interface AdminTimeWindow {
  location: string;
  trainer: string;
  startMins: number;
  endMins: number;
}

// Mirrors buildTimeWindows() on the client booking page: the sheet lists
// private availability as separate hour-long rows (e.g. 3-4pm, 4-5pm), so
// adjacent rows for the same location/trainer get merged into one
// contiguous window before generating start-time options from it — exactly
// what the client-facing reschedule/booking flow already does, which is why
// a client can pick any 15-minute mark but the admin reschedule tool
// couldn't (it only ever exposed each raw row's own start time).
function buildTimeWindowsClient(slots: PrivateSlot[]): AdminTimeWindow[] {
  const groups: Record<string, PrivateSlot[]> = {};
  slots.forEach((s) => {
    const key = `${s.location}|${s.trainer}`;
    if (!groups[key]) groups[key] = [];
    groups[key].push(s);
  });
  const windows: AdminTimeWindow[] = [];
  Object.values(groups).forEach((group) => {
    const sorted = [...group].sort((a, b) => parseTimeToMinsClient(a.startTime) - parseTimeToMinsClient(b.startTime));
    let windowStart = parseTimeToMinsClient(sorted[0].startTime);
    let windowEnd = parseTimeToMinsClient(sorted[0].endTime);
    for (let i = 1; i < sorted.length; i++) {
      const slotStart = parseTimeToMinsClient(sorted[i].startTime);
      const slotEnd = parseTimeToMinsClient(sorted[i].endTime);
      if (slotStart === windowEnd) {
        windowEnd = slotEnd;
      } else {
        windows.push({ location: sorted[0].location, trainer: sorted[0].trainer, startMins: windowStart, endMins: windowEnd });
        windowStart = slotStart;
        windowEnd = slotEnd;
      }
    }
    windows.push({ location: sorted[0].location, trainer: sorted[0].trainer, startMins: windowStart, endMins: windowEnd });
  });
  return windows;
}

// 15-min increment start times within a window, capped so at least
// minDuration remains before the window ends (matches the client-side
// booking flow's own getStartOptions()).
function getStartOptionsClient(window: { startMins: number; endMins: number }, minDuration: number): number[] {
  const options: number[] = [];
  const latestStart = window.endMins - minDuration;
  for (let t = window.startMins; t <= latestStart; t += 15) {
    options.push(t);
  }
  return options;
}

function isPrivateTypeClient(type: string): boolean {
  return type === "private" || type === "group-private";
}

// The DB stores the FULL (undiscounted) session_price for private sessions —
// the referral-credit/first-time discount is applied at display time via
// is_free, mirroring preCreditPrice() and the server's identical logic.
const effectiveAmountPreview = effectiveSessionPrice;

function uniqueSorted(values: string[]): string[] {
  return Array.from(new Set(values.filter(Boolean))).sort();
}

interface CampOption {
  key: string;
  label: string;
  camp: Camp;
}

function campOptions(camps: Camp[]): CampOption[] {
  return camps.map((c, i) => ({
    key: `${i}`,
    label: c.gradeGroup ? `${c.name} — ${c.gradeGroup}` : c.name,
    camp: c,
  }));
}

function campDayOptions(camp: Camp): string[] {
  if (camp.campDays && camp.campDays.length > 0) {
    return [...camp.campDays].sort((a, b) => dateSortKey(a) - dateSortKey(b));
  }
  return camp.startDate ? [camp.startDate] : [];
}

const RESCHEDULE_SELECT_CLASS = "mt-0.5 w-full rounded bg-brown-950 border border-brown-700 px-2 py-1.5 text-sm text-white";
const RESCHEDULE_LABEL_CLASS = "text-[10px] uppercase tracking-wider text-brown-500";

function renderWeeklyRescheduleFields(weeklySchedule: WeeklySession[], form: RescheduleForm, setForm: (f: RescheduleForm) => void) {
  const groups = uniqueSorted(weeklySchedule.map((s) => s.group));
  const sessionsForGroup = weeklySchedule.filter((s) => s.group === form.group);
  const dates = uniqueSorted(sessionsForGroup.map((s) => s.date)).sort((a, b) => dateSortKey(a) - dateSortKey(b));
  const sessionsForDate = sessionsForGroup.filter((s) => s.date === form.date);
  const times = Array.from(new Set(sessionsForDate.map((s) => s.startTime)));
  const sessionsForTime = sessionsForDate.filter((s) => s.startTime === form.start);
  const locations = Array.from(new Set(sessionsForTime.map((s) => s.location)));

  return (
    <>
      <div>
        <label className={RESCHEDULE_LABEL_CLASS}>Group</label>
        <select
          value={form.group}
          onChange={(e) => {
            const group = e.target.value;
            const first = weeklySchedule.find((s) => s.group === group);
            setForm({ group, date: "", start: "", end: "", location: "", trainer: first?.trainer || "", price: first?.price });
          }}
          className={RESCHEDULE_SELECT_CLASS}
        >
          <option value="">Select a group…</option>
          {groups.map((g) => <option key={g} value={g}>{g}</option>)}
        </select>
      </div>
      {form.group && (
        <div>
          <label className={RESCHEDULE_LABEL_CLASS}>Date</label>
          <select
            value={form.date}
            onChange={(e) => setForm({ ...form, date: e.target.value, start: "", end: "", location: "" })}
            className={RESCHEDULE_SELECT_CLASS}
          >
            <option value="">Select a date…</option>
            {dates.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </div>
      )}
      {form.date && (
        <div>
          <label className={RESCHEDULE_LABEL_CLASS}>Time</label>
          <select
            value={form.start}
            onChange={(e) => {
              const start = e.target.value;
              const match = sessionsForDate.find((s) => s.startTime === start);
              setForm({ ...form, start, end: match?.endTime || "", location: match?.location || form.location, trainer: match?.trainer || form.trainer, price: match?.price ?? form.price });
            }}
            className={RESCHEDULE_SELECT_CLASS}
          >
            <option value="">Select a time…</option>
            {times.map((t) => {
              const match = sessionsForDate.find((s) => s.startTime === t);
              return <option key={t} value={t}>{t}{match ? `-${match.endTime}` : ""}</option>;
            })}
          </select>
        </div>
      )}
      {form.start && (
        <div>
          <label className={RESCHEDULE_LABEL_CLASS}>Location</label>
          <select
            value={form.location}
            onChange={(e) => setForm({ ...form, location: e.target.value })}
            className={RESCHEDULE_SELECT_CLASS}
          >
            <option value="">Select a location…</option>
            {locations.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
        </div>
      )}
    </>
  );
}

function renderCampRescheduleFields(camps: Camp[], form: RescheduleForm, setForm: (f: RescheduleForm) => void) {
  const options = campOptions(camps);
  const selected = options.find((o) => o.key === form.group);
  const days = selected ? campDayOptions(selected.camp) : [];

  return (
    <>
      <div>
        <label className={RESCHEDULE_LABEL_CLASS}>Camp</label>
        <select
          value={form.group}
          onChange={(e) => {
            const key = e.target.value;
            const opt = options.find((o) => o.key === key);
            if (!opt) { setForm({ group: "", date: "", start: "", end: "", location: "", trainer: "" }); return; }
            const { start, end } = splitCampTime(opt.camp.time);
            setForm({ group: key, date: "", start, end, location: opt.camp.location, trainer: "" });
          }}
          className={RESCHEDULE_SELECT_CLASS}
        >
          <option value="">Select a camp…</option>
          {options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
        </select>
      </div>
      {selected && (
        <div>
          <label className={RESCHEDULE_LABEL_CLASS}>Day</label>
          <select
            value={form.date}
            onChange={(e) => setForm({ ...form, date: e.target.value })}
            className={RESCHEDULE_SELECT_CLASS}
          >
            <option value="">Select a day…</option>
            {days.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
        </div>
      )}
      {selected && form.date && (
        <div className="rounded-lg border border-brown-700 bg-brown-950 px-3 py-2 text-xs text-brown-300">
          Fixed time/location for this camp: {form.start}-{form.end} at {form.location}
        </div>
      )}
    </>
  );
}

function renderPrivateRescheduleFields(privateSlots: PrivateSlot[], form: RescheduleForm, setForm: (f: RescheduleForm) => void, preferredDurationMins: number = 60) {
  const dates = uniqueSorted(privateSlots.map((s) => s.date)).sort((a, b) => dateSortKey(a) - dateSortKey(b));
  const slotsForDate = privateSlots.filter((s) => s.date === form.date);
  const locations = Array.from(new Set(slotsForDate.map((s) => s.location)));
  const slotsForLocation = slotsForDate.filter((s) => s.location === form.location);
  // Merge adjacent hourly sheet rows into real windows, then offer every
  // 15-minute mark within them — same granularity the client gets when
  // booking/rescheduling themselves — while keeping at least
  // preferredDurationMins free so the session is never compressed shorter
  // than it started (defaults to 60 min; preserves the original booking's
  // duration when one already exists).
  const windowsForLocation = form.location ? buildTimeWindowsClient(slotsForLocation) : [];
  const startOptions = Array.from(new Set(
    windowsForLocation.flatMap((w) => getStartOptionsClient(w, preferredDurationMins))
  )).sort((a, b) => a - b);

  // Every trainer whose OWN sheet slot(s) fully cover the selected window —
  // not just whichever one a `.find()` happened to hit first. When two
  // trainers each have a private slot at the same date/location/time (e.g.
  // two different clients' sessions running side by side), there is no
  // single correct answer to infer; the admin has to pick. Surfacing this
  // explicitly is what closes the gap that let sync-time-changes silently
  // swap a booking onto the wrong trainer — see private-schedule-matching.ts.
  const startMins = form.start ? parseTimeToMinsClient(form.start) : null;
  const endMins = form.end ? parseTimeToMinsClient(form.end) : null;
  const dedupedTrainersForLocation: string[] = [];
  for (const s of slotsForLocation) {
    if (!dedupedTrainersForLocation.some((t) => trainerNamesMatch(t, s.trainer))) dedupedTrainersForLocation.push(s.trainer);
  }
  const trainersForWindow = startMins === null || endMins === null ? [] : dedupedTrainersForLocation.filter((t) => {
    const merged = buildTimeWindowsClient(slotsForLocation.filter((s) => trainerNamesMatch(s.trainer, t)));
    return merged.some((w) => w.startMins <= startMins && w.endMins >= endMins);
  });

  return (
    <>
      <div>
        <label className={RESCHEDULE_LABEL_CLASS}>Date</label>
        <select
          value={form.date}
          onChange={(e) => setForm({ ...form, date: e.target.value, start: "", end: "", location: "", trainer: "" })}
          className={RESCHEDULE_SELECT_CLASS}
        >
          <option value="">Select a date…</option>
          {dates.map((d) => <option key={d} value={d}>{d}</option>)}
        </select>
      </div>
      {form.date && (
        <div>
          <label className={RESCHEDULE_LABEL_CLASS}>Location</label>
          <select
            value={form.location}
            onChange={(e) => setForm({ ...form, location: e.target.value, start: "", end: "", trainer: "" })}
            className={RESCHEDULE_SELECT_CLASS}
          >
            <option value="">Select a location…</option>
            {locations.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
        </div>
      )}
      {form.location && (
        <div>
          <label className={RESCHEDULE_LABEL_CLASS}>Time</label>
          <select
            value={form.start ? String(parseTimeToMinsClient(form.start)) : ""}
            onChange={(e) => {
              const startMins = parseInt(e.target.value, 10);
              const endMins = startMins + preferredDurationMins;
              // Every trainer whose own slot(s) cover the full selected
              // duration — auto-fill only when that's unambiguous (exactly
              // one trainer); otherwise leave it blank and require the
              // explicit Trainer picker below, rather than silently
              // guessing via array order (that's the bug that caused a
              // wrong trainer swap in sync-time-changes — see
              // private-schedule-matching.ts).
              const covering = dedupedTrainersForLocation.filter((t) => {
                const merged = buildTimeWindowsClient(slotsForLocation.filter((s) => trainerNamesMatch(s.trainer, t)));
                return merged.some((w) => w.startMins <= startMins && w.endMins >= endMins);
              });
              setForm({
                ...form,
                start: formatTimeFromMinsClient(startMins),
                end: formatTimeFromMinsClient(endMins),
                trainer: covering.length === 1 ? covering[0] : "",
              });
            }}
            className={RESCHEDULE_SELECT_CLASS}
          >
            <option value="">Select a time…</option>
            {startOptions.map((mins) => (
              <option key={mins} value={mins}>
                {formatTimeFromMinsClient(mins)}-{formatTimeFromMinsClient(mins + preferredDurationMins)}
              </option>
            ))}
          </select>
        </div>
      )}
      {form.start && form.end && (
        <div>
          <label className={RESCHEDULE_LABEL_CLASS}>Trainer</label>
          <select
            value={form.trainer}
            onChange={(e) => setForm({ ...form, trainer: e.target.value })}
            className={RESCHEDULE_SELECT_CLASS}
          >
            <option value="">{trainersForWindow.length > 1 ? "Multiple trainers cover this time — pick one…" : "Select a trainer…"}</option>
            {trainersForWindow.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
          {trainersForWindow.length > 1 && (
            <p className="text-[11px] text-amber-400 mt-1">
              More than one trainer has a slot covering this exact time/location — choose the right one, it won&apos;t be guessed for you.
            </p>
          )}
        </div>
      )}
    </>
  );
}

function renderManualRescheduleFields(form: RescheduleForm, setForm: (f: RescheduleForm) => void) {
  return (
    <>
      <p className="text-[11px] text-amber-400 -mt-1">Couldn&apos;t load the schedule sheet — enter the new session manually.</p>
      <div>
        <label className={RESCHEDULE_LABEL_CLASS}>Date</label>
        <input value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} placeholder="e.g. July 20, 2026" className={RESCHEDULE_SELECT_CLASS} />
      </div>
      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className={RESCHEDULE_LABEL_CLASS}>Start</label>
          <input value={form.start} onChange={(e) => setForm({ ...form, start: e.target.value })} placeholder="e.g. 7:00 PM" className={RESCHEDULE_SELECT_CLASS} />
        </div>
        <div>
          <label className={RESCHEDULE_LABEL_CLASS}>End</label>
          <input value={form.end} onChange={(e) => setForm({ ...form, end: e.target.value })} placeholder="e.g. 8:00 PM" className={RESCHEDULE_SELECT_CLASS} />
        </div>
      </div>
      <div>
        <label className={RESCHEDULE_LABEL_CLASS}>Location</label>
        <input value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} placeholder="Location" className={RESCHEDULE_SELECT_CLASS} />
      </div>
    </>
  );
}

// For sorting the Schedule tab's group-session/private-window cards into a
// single earliest-to-latest list within a day (they come back as two
// separate arrays from api/admin/data's ?view=roster).
function timeMins(t: string): number {
  const m = t.match(/(\d+):(\d+)\s*(AM|PM)/i);
  if (!m) return 0;
  let h = parseInt(m[1]);
  const min = parseInt(m[2]);
  if (m[3].toUpperCase() === "PM" && h !== 12) h += 12;
  if (m[3].toUpperCase() === "AM" && h === 12) h = 0;
  return h * 60 + min;
}

// booked_date isn't guaranteed to be ISO "YYYY-MM-DD" — it can come straight
// from the sheet's raw CSV cell (often "M/D/YYYY") or, in the manual-
// reschedule fallback, free text like "July 20, 2026". new Date(d) on a
// non-ISO date-only string parses at LOCAL midnight (not UTC), so formatting
// it back with timeZone:"UTC" silently shifted the day (and weekday) by one
// whenever the browser's timezone was ahead of UTC — e.g. from Greece, a
// session's own date header disagreed with what "Today" showed. Routes
// through the same safe parseDateKey used everywhere else, then builds the
// label from an unambiguous local three-arg Date (matches how the mini
// calendar's own day cells are built).
function formatDateHeader(d: string | null): string {
  if (!d) return "No Date";
  const key = parseDateKey(d);
  if (!key) return d;
  const [y, m, day] = key.split("-").map(Number);
  return new Date(y, m - 1, day).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
}

// A St. Paul's team practice assigned to the viewer, shown in their own
// Upcoming list (they still live in their own table — see StPaulsPracticesTab).
type MyStPaulsPractice = { id: string; assignedTrainer: string | null; date: string; start: string; end: string; teamName: string; coaches: { name?: string; phone?: string }[] };

function StPaulsUpcomingCard({ p, onOpen }: { p: MyStPaulsPractice; onOpen: () => void }) {
  const coach = p.coaches.find((c) => c?.name || c?.phone);
  return (
    <button type="button" onClick={onOpen} className="mb-2 w-full text-left rounded-xl border-2 border-green-700/70 bg-green-950/30 px-4 py-3 hover:border-green-500">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full bg-green-800/60 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-green-200">St. Paul&apos;s Practice</span>
            <span className="font-medium text-sm text-white">{p.teamName}</span>
          </div>
          <p className="mt-1 text-xs text-brown-300">
            {stpaulsTime12(p.start)}–{stpaulsTime12(p.end)} · St. Paul&apos;s Cathedral · $60 cash
            {coach ? ` · Coach: ${[coach.name, coach.phone].filter(Boolean).join(" ")}` : ""}
          </p>
        </div>
      </div>
    </button>
  );
}

function groupByDate(list: Registration[]): { key: string; label: string; sessions: Registration[] }[] {
  const groups: { key: string; label: string; sessions: Registration[] }[] = [];
  for (const r of list) {
    const key = r.booked_date ?? "__none__";
    const last = groups[groups.length - 1];
    if (!last || last.key !== key) {
      groups.push({ key, label: formatDateHeader(r.booked_date), sessions: [r] });
    } else {
      last.sessions.push(r);
    }
  }
  return groups;
}

// --- Session folders (group/pickup/camp signups sharing one real session) --

interface Folder {
  key: string;
  // true = a weekly/pickup/camp session, shown as an expandable folder.
  // Private/group-private bookings are always their own one-off session, so
  // they never fold — grouped stays false and regs has exactly one entry.
  grouped: boolean;
  regs: Registration[];
  maxSpots?: number;
}

// Same identity checkGroupSessionCapacity/checkCampCapacity use to pool
// signups for one real session — so folders always match what the site
// itself treats as "the same session" and enforces capacity against.
function folderKeyFor(r: Registration): string {
  if (r.type === "weekly" || r.type === "camp") {
    return `${r.type}|${r.booked_date ?? ""}|${r.booked_start_time ?? ""}|${r.booked_group ?? ""}`;
  }
  return `single|${r.id}`;
}

function buildFolders(list: Registration[], weeklyCapacity: Map<string, number>, campCapacity: Map<string, number>): Folder[] {
  const order: string[] = [];
  const byKey = new Map<string, Registration[]>();
  for (const r of list) {
    const key = folderKeyFor(r);
    if (!byKey.has(key)) { byKey.set(key, []); order.push(key); }
    byKey.get(key)!.push(r);
  }
  return order.map((key) => {
    const regs = byKey.get(key)!;
    const sample = regs[0];
    const grouped = sample.type === "weekly" || sample.type === "camp";
    let maxSpots: number | undefined;
    if (grouped) {
      maxSpots = sample.type === "weekly"
        ? weeklyCapacity.get(`${sample.booked_date ?? ""}|${sample.booked_start_time ?? ""}|${sample.booked_group ?? ""}`)
        : campCapacity.get(sample.booked_group ?? "");
    }
    return { key, grouped, regs, maxSpots };
  });
}

// Only confirmed + pending_payment count toward "signed up" — the same
// statuses the real capacity check counts — so the folder header number
// always lines up with what actually blocks a new booking. Cancelled/no-show
// rows still show up once the folder is expanded.
function folderSignedUpCount(regs: Registration[]): number {
  return regs
    .filter((r) => r.status === "confirmed" || r.status === "pending_payment")
    .reduce((sum, r) => sum + (r.total_participants || 1), 0);
}

// Same "X/Y signed up" label everywhere a folder header appears (Upcoming,
// Past, Calendar) — falls back to just "X signed up" when the schedule
// sheet has no matching capacity for this session.
function folderCountLabel(folder: Folder): string {
  const signedUp = folderSignedUpCount(folder.regs);
  return typeof folder.maxSpots === "number" ? `${signedUp}/${folder.maxSpots} signed up` : `${signedUp} signed up`;
}

function buildWeeklyCapacityMap(weeklySchedule: WeeklySession[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const s of weeklySchedule) {
    map.set(`${s.date}|${s.startTime}|${s.group}`, s.maxSpots);
  }
  return map;
}

function buildCampCapacityMap(camps: Camp[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const c of camps) {
    if (!map.has(c.name)) map.set(c.name, c.maxSpots);
  }
  return map;
}

function folderLabel(sample: Registration): string {
  if (sample.type === "camp") return sample.booked_group || sessionText(sample.session_details);
  if (isPickup(sample)) return "Pickup";
  return sample.booked_group || "Group Session";
}

interface CalendarViewProps {
  token: string | null;
  trainerFilter: string;
  weeklyCapacity: Map<string, number>;
  campCapacity: Map<string, number>;
  canEdit: boolean;
  cancelRegistration: (id: string, feeChoice?: "waive" | "charge", regHint?: Registration, noRefund?: boolean, refundTo?: "original" | "credit" | "package" | null, refundAmount?: number | null) => Promise<void>;
  // Opens the parent's cancel confirm box, which carries the no-refund choice.
  requestCancel: (r: Registration) => void;
  markNoShow: (id: string) => Promise<void>;
  openReschedule: (r: Registration) => void;
  deleteRegistration: (id: string) => Promise<void>;
  cancelling: string | null;
  noShowing: string | null;
  noShowConfirm: string | null;
  setNoShowConfirm: (id: string | null) => void;
  deleting: string | null;
}

function CalendarView({ token, trainerFilter, weeklyCapacity, campCapacity, canEdit, cancelRegistration, requestCancel, markNoShow, openReschedule, deleteRegistration, cancelling, noShowing, noShowConfirm, setNoShowConfirm, deleting }: CalendarViewProps) {
  const [currentMonth, setCurrentMonth] = useState(() => {
    const [y, m] = todayKeyET().split("-").map(Number);
    return new Date(y, m - 1, 1);
  });
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const [expandedRegs, setExpandedRegs] = useState<Set<string>>(new Set());

  // One month's registrations at a time, fetched as the admin navigates —
  // replaces being handed [...upcoming, ...past] directly, which broke once
  // Past stopped always holding full history. Cached per month for this
  // component's lifetime (it unmounts on tab switch today anyway, same as
  // before) so navigating back to an already-seen month doesn't re-fetch.
  const monthKey = `${currentMonth.getFullYear()}-${String(currentMonth.getMonth() + 1).padStart(2, "0")}`;
  // Trainer filter is part of the cache key — switching the dropdown must
  // trigger a fresh fetch under its own key, not reuse a different
  // trainer's cached month.
  const cacheKey = `${monthKey}|${trainerFilter}`;
  const [monthCache, setMonthCache] = useState<Map<string, Registration[]>>(new Map());
  const cached = monthCache.get(cacheKey);
  // Derived from the cache itself (absent = still loading) rather than a
  // separate setState call at the top of the effect below — the earlier
  // version's synchronous setCalLoading(true) there, in an effect that also
  // depends on the very state it updates, is exactly the "cascading
  // renders" pattern React's own linter warns against.
  const calLoading = cached === undefined;
  const [calFeeEvents, setCalFeeEvents] = useState<Map<string, FeeEvent[]>>(new Map());

  useEffect(() => {
    if (!token || monthCache.has(cacheKey)) return;
    const params = new URLSearchParams({ view: "calendar", month: monthKey });
    if (trainerFilter !== "all") params.set("trainer", trainerFilter);
    fetch(`/api/admin/data?${params.toString()}`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((data) => {
        setMonthCache((prev) => new Map(prev).set(cacheKey, data.registrations || []));
        if (data.lateFeeEvents?.length) setCalFeeEvents((prev) => { const next = new Map(prev); for (const [id, evs] of groupFeeEvents(data.lateFeeEvents)) next.set(id, evs); return next; });
      })
      .catch(() => {
        setMonthCache((prev) => new Map(prev).set(cacheKey, []));
      });
  }, [monthKey, cacheKey, token, monthCache, trainerFilter]);

  function toggleFolder(key: string) {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  }

  function toggleReg(id: string) {
    setExpandedRegs((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  function regRowJSX(r: Registration) {
    const expanded = expandedRegs.has(r.id);
    const fullSession = r.session_details
      ? r.session_details.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").trim()
      : "—";
    return (
      <div key={r.id} className="rounded-xl border-2 border-brown-600 bg-brown-900/40 overflow-hidden shadow-lg shadow-black/30">
        <button
          type="button"
          onClick={() => toggleReg(r.id)}
          className="w-full text-left px-4 py-3 flex items-start justify-between gap-2"
        >
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span className="font-medium text-sm">{r.parent_name}</span>
              <span className={`rounded-full px-2 py-0.5 text-xs ${typePill(r.type, r.session_details)}`}>{typePillLabel(r.type, r.session_details)}</span>
              {r.within_package && (
                <span className="rounded-full bg-teal-900/40 text-teal-400 px-2 py-0.5 text-xs font-medium">pkg</span>
              )}
              <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${statusBadge(r.status).cls}`}>
                {statusBadge(r.status).label}
              </span>
            </div>
            <div className="text-xs text-brown-300 mt-0.5 truncate">{athleteNames(r.kids || "")}</div>
            <div className="flex flex-wrap gap-x-3 mt-1 text-xs text-brown-500">
              {r.booked_date && <span className="text-mesa-accent">{formatDate(r.booked_date)}</span>}
              {r.booked_start_time && (
                <span>{r.booked_start_time}{r.booked_end_time ? `-${r.booked_end_time}` : ""}</span>
              )}
            </div>
          </div>
          <div className="shrink-0 flex flex-col items-end justify-between self-stretch gap-1">
            <span className={`text-brown-500 transition-transform duration-200 ${expanded ? "rotate-180" : ""}`}>▾</span>
            {canEdit && !r.within_package && (
              <span className="text-xs font-medium text-green-400">{priceDisplay(r)}</span>
            )}
          </div>
        </button>

        {expanded && (
          <div className="border-t border-brown-700 px-4 py-3 space-y-3 text-xs">
            <div className="grid grid-cols-2 gap-x-4 gap-y-2">
              <div>
                <p className="text-brown-500 uppercase tracking-wider mb-0.5">Email</p>
                <p className="text-brown-200 break-all">{r.email || "—"}</p>
              </div>
              <div>
                <p className="text-brown-500 uppercase tracking-wider mb-0.5">Phone</p>
                <p className="text-brown-200">{r.phone || "—"}</p>
              </div>
            </div>
            <div>
              <p className="text-brown-500 uppercase tracking-wider mb-0.5">Athletes</p>
              <p className="text-brown-200 whitespace-pre-line">{r.kids ? r.kids.split(",").map((k) => k.trim()).join("\n") : "—"}</p>
            </div>
            <div>
              <p className="text-brown-500 uppercase tracking-wider mb-0.5">Session Details</p>
              <p className="text-brown-200 whitespace-pre-line leading-relaxed">{fullSession}</p>
            </div>
            <CancellationNote r={r} events={calFeeEvents.get(r.id)} />

            {r.status === "confirmed" && (
              <div className="flex flex-wrap gap-3 pt-1 border-t border-brown-800">
                {canEdit && (
                  <button onClick={() => requestCancel(r)} disabled={cancelling === r.id} className="text-xs text-red-400 hover:text-red-300 transition disabled:opacity-50">
                    {cancelling === r.id ? "..." : "Cancel"}
                  </button>
                )}
                {canEdit && (
                  <button onClick={() => openReschedule(r)} className="text-xs text-blue-400 hover:text-blue-300 transition">
                    Reschedule
                  </button>
                )}
                {noShowConfirm !== r.id ? (
                  <button onClick={() => setNoShowConfirm(r.id)} disabled={noShowing === r.id} className="text-xs text-orange-400 hover:text-orange-300 transition disabled:opacity-50">
                    No Show
                  </button>
                ) : (
                  <div className="flex items-center gap-1">
                    <span className="text-xs text-orange-300 font-semibold">Sure?</span>
                    <button onClick={() => markNoShow(r.id)} disabled={noShowing === r.id} className="text-xs text-orange-400 hover:text-orange-300 font-semibold transition disabled:opacity-50">
                      {noShowing === r.id ? "..." : "Yes"}
                    </button>
                    <button onClick={() => setNoShowConfirm(null)} className="text-xs text-brown-500 hover:text-brown-300 transition">No</button>
                  </div>
                )}
              </div>
            )}
            {canEdit && isDeletablePending(r) && (
              // Never a real booking — nothing charged, no slot to
              // free — safe to delete right away.
              <div className="flex flex-wrap gap-3 pt-1 border-t border-brown-800">
                <button onClick={() => deleteRegistration(r.id)} disabled={deleting === r.id} className="text-xs text-brown-600 hover:text-red-500 transition disabled:opacity-50">
                  {deleting === r.id ? "..." : "Delete"}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  function folderRowJSX(folder: Folder) {
    const sample = folder.regs[0];
    const timeLabel = sample.booked_start_time ? `${sample.booked_start_time}${sample.booked_end_time ? `-${sample.booked_end_time}` : ""}` : null;
    const expanded = expandedFolders.has(folder.key);
    return (
      <div key={folder.key} className="rounded-xl border-2 border-brown-600 bg-brown-900/40 overflow-hidden shadow-lg shadow-black/30">
        <button type="button" onClick={() => toggleFolder(folder.key)} className="w-full text-left px-4 py-3 flex items-center justify-between gap-3">
          <div className="min-w-0 flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className={`text-brown-500 transition-transform duration-200 shrink-0 ${expanded ? "rotate-180" : ""}`}>▾</span>
            <span className={`rounded-full px-2 py-0.5 text-xs ${typePill(sample.type, sample.session_details)}`}>{typePillLabel(sample.type, sample.session_details)}</span>
            <span className="font-medium text-sm">{folderLabel(sample)}</span>
            {timeLabel && <span className="text-xs text-brown-400">{timeLabel}</span>}
            {sample.booked_location && <span className="text-xs text-brown-500">· {sample.booked_location}</span>}
          </div>
          <span className="shrink-0 text-xs font-medium text-mesa-accent whitespace-nowrap">
            {folderCountLabel(folder)}
          </span>
        </button>
        {expanded && (
          <div className="border-t border-brown-700 px-3 py-3 space-y-2 bg-brown-950/40">
            {folder.regs.map((r) => regRowJSX(r))}
          </div>
        )}
      </div>
    );
  }

  const sessionsByDay = useMemo(() => {
    const map = new Map<string, Registration[]>();
    for (const r of (cached ?? [])) {
      if (!r.booked_date) continue;
      const key = parseDateKey(r.booked_date);
      if (!key) continue;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(r);
    }
    return map;
  }, [cached]);

  const days = useMemo(() => {
    const year = currentMonth.getFullYear();
    const month = currentMonth.getMonth();
    const firstDow = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const cells: { dateKey: string; day: number; isCurrentMonth: boolean }[] = [];

    for (let i = firstDow - 1; i >= 0; i--) {
      const d = new Date(year, month, -i);
      cells.push({ dateKey: toDateKey(d), day: d.getDate(), isCurrentMonth: false });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      cells.push({ dateKey: toDateKey(new Date(year, month, d)), day: d, isCurrentMonth: true });
    }
    let trail = 1;
    while (cells.length < 42) {
      const d = new Date(year, month + 1, trail++);
      cells.push({ dateKey: toDateKey(d), day: d.getDate(), isCurrentMonth: false });
    }
    return cells;
  }, [currentMonth]);

  const todayKey = todayKeyET();
  const monthLabel = currentMonth.toLocaleDateString("en-US", { month: "long", year: "numeric" });
  const selectedSessions = selectedDay ? (sessionsByDay.get(selectedDay) ?? []) : [];

  function prevMonth() {
    setCurrentMonth(new Date(currentMonth.getFullYear(), currentMonth.getMonth() - 1, 1));
    setSelectedDay(null);
  }
  function nextMonth() {
    setCurrentMonth(new Date(currentMonth.getFullYear(), currentMonth.getMonth() + 1, 1));
    setSelectedDay(null);
  }

  return (
    <div>
      {/* Month nav */}
      <div className="flex items-center justify-between mb-4">
        <button onClick={prevMonth} className="px-3 py-1.5 rounded-lg text-sm text-brown-400 hover:text-white hover:bg-brown-800 transition">← Prev</button>
        <span className="font-semibold text-white">{monthLabel}</span>
        <button onClick={nextMonth} className="px-3 py-1.5 rounded-lg text-sm text-brown-400 hover:text-white hover:bg-brown-800 transition">Next →</button>
      </div>
      {calLoading && <p className="text-xs text-brown-500 mb-3">Loading…</p>}

      {/* Day-of-week headers */}
      <div className="grid grid-cols-7 mb-1">
        {["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((d) => (
          <div key={d} className="text-center text-xs text-brown-500 py-1 font-medium">{d}</div>
        ))}
      </div>

      {/* Grid */}
      <div className="grid grid-cols-7 gap-1">
        {days.map(({ dateKey, day, isCurrentMonth }) => {
          const sessions = sessionsByDay.get(dateKey) ?? [];
          const isToday = dateKey === todayKey;
          const isSelected = dateKey === selectedDay;
          return (
            <button
              key={dateKey}
              disabled={sessions.length === 0}
              onClick={() => setSelectedDay(isSelected ? null : dateKey)}
              className={`min-h-[60px] rounded-lg p-1.5 text-left transition ${!isCurrentMonth ? "opacity-25" : ""} ${
                isSelected ? "bg-mesa-accent/20 border border-mesa-accent" :
                sessions.length > 0 ? "bg-brown-800/60 border border-brown-700 hover:border-mesa-accent/60 cursor-pointer" :
                "bg-brown-900/20 border border-brown-800/40 cursor-default"
              }`}
            >
              <span className={`text-xs font-medium leading-none ${isToday ? "text-mesa-accent font-bold" : isCurrentMonth ? "text-white" : "text-brown-600"}`}>
                {day}
              </span>
              {sessions.length > 0 && (
                <div className="mt-1 space-y-0.5">
                  {sessions.slice(0, 2).map((s, i) => (
                    <div key={i} className={`rounded text-[9px] px-1 py-0.5 truncate leading-tight ${typePill(s.type)}`}>
                      {s.parent_name}
                    </div>
                  ))}
                  {sessions.length > 2 && <div className="text-[9px] text-brown-500">+{sessions.length - 2}</div>}
                </div>
              )}
            </button>
          );
        })}
      </div>

      {/* Selected day detail */}
      {selectedDay && selectedSessions.length > 0 && (
        <div className="mt-5 border-t border-brown-700 pt-4">
          <h3 className="text-sm font-semibold text-white mb-3">
            {new Date(selectedDay + "T12:00:00").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" })}
            <span className="ml-2 text-mesa-accent font-normal">{selectedSessions.length} session{selectedSessions.length !== 1 ? "s" : ""}</span>
          </h3>
          <div className="space-y-2">
            {buildFolders(selectedSessions, weeklyCapacity, campCapacity).map((folder) =>
              folder.grouped ? folderRowJSX(folder) : regRowJSX(folder.regs[0])
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// One row of late_fee_events (api/admin/data sends them with every history
// view). Amounts are dollars.
interface FeeEvent {
  registration_id: string;
  action: string;          // 'cancel' | 'reschedule' | 'player_removed'
  initiated_by: string;    // 'client' | 'admin'
  kids?: string | null;    // player_removed: who was taken off the booking
  amount_kept: number | string | null;
  amount_refunded: number | string | null;
  amount_credited: number | string | null;
  amount_applied: number | string | null;
  amount_charged_extra: number | string | null;
  created_at: string;
  new_session_details: string | null;
}
function groupFeeEvents(list: FeeEvent[] | undefined | null): Map<string, FeeEvent[]> {
  const m = new Map<string, FeeEvent[]>();
  for (const e of list || []) {
    if (!e.registration_id) continue;
    const arr = m.get(e.registration_id) || [];
    arr.push(e);
    m.set(e.registration_id, arr);
  }
  return m;
}
const feeKept = (r: Registration) => !!r.is_late_cancel || Number(r.camp_day_late_fee || 0) > 0;
const money = (v: number | string | null | undefined) => {
  const n = typeof v === "string" ? parseFloat(v) : v || 0;
  return n > 0 ? `$${n.toFixed(2)}` : null;
};

// What happened to the money on a cancelled, forfeited or moved booking —
// the reason a fee-bearing cancellation stays in the client's history at
// all. Rendered inside an expanded card; nothing for a live booking.
function CancellationNote({ r, events }: { r: Registration; events?: FeeEvent[] }) {
  const cancelled = r.status === "cancelled";
  const noShow = r.status === "no_show";
  const campFee = r.camp_day_late_fee ? Number(r.camp_day_late_fee) : 0;
  if (!cancelled && !noShow && !(events && events.length)) return null;
  const lines: string[] = [];
  const evs = events || [];
  for (const e of evs) {
    const when = new Date(e.created_at).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
    const who = e.initiated_by === "admin" ? "by admin" : "by the client";
    if (e.action === "player_removed") {
      lines.push(`${e.kids ? athleteNames(e.kids) : "A player"} removed late ${when} ${who}`);
      const kept = money(e.amount_kept), credited = money(e.amount_credited);
      lines.push(kept ? `${kept} kept as the late fee` : "No late fee recorded (the booking wasn't paid)");
      if (credited) lines.push(`${credited} returned to account credit`);
      continue;
    }
    lines.push(`${e.action === "reschedule" ? "Rescheduled" : "Cancelled"} ${when} ${who}${r.is_late_cancel || e.action === "reschedule" ? "" : " (on time)"}`);
    const kept = money(e.amount_kept), refunded = money(e.amount_refunded), credited = money(e.amount_credited), applied = money(e.amount_applied), extra = money(e.amount_charged_extra);
    if (kept) lines.push(`${kept} kept as the late fee`);
    if (refunded) lines.push(`${refunded} refunded to the card`);
    if (credited) lines.push(`${credited} returned to account credit`);
    if (applied) lines.push(`${applied} of credit applied to the new session`);
    if (extra) lines.push(`${extra} charged extra for the new session`);
    if (e.action === "reschedule" && e.new_session_details) lines.push(`Moved to: ${e.new_session_details.replace(/<[^>]+>/g, " ").trim()}`);
  }
  if (r.within_package || r.package_id) {
    if (cancelled && r.is_late_cancel) lines.push("Package session forfeited — it still counts as one of the package's sessions");
    else if (cancelled) lines.push("Package session returned to the package");
    else if (noShow) lines.push("No show — the package session counts as used");
  } else if (noShow) {
    lines.push("No show — the session was charged in full");
  }
  if (campFee > 0) lines.push(`Camp day late fee: $${campFee.toFixed(2)} kept`);
  if (cancelled && evs.length === 0 && !campFee) lines.push(r.is_late_cancel ? "Cancelled late — the late fee was kept" : "Cancelled on time — no fee");
  return (
    <div className={`rounded-lg border px-3 py-2 ${r.is_late_cancel || campFee > 0 || noShow || evs.some((e) => e.action === "player_removed") ? "border-red-900/60 bg-red-950/30" : "border-brown-700 bg-brown-950/40"}`}>
      <p className="text-brown-500 uppercase tracking-wider mb-1">{noShow ? "No show" : cancelled ? "Cancellation" : evs.every((e) => e.action === "player_removed") ? "Late player removal" : "Reschedule"}</p>
      {lines.map((l, i) => <p key={i} className="text-brown-200 leading-relaxed">{l}</p>)}
    </div>
  );
}

// Everything the three card components below reach for from the admin
// page's state. They used to be declared INSIDE AdminPage's body, which made
// React see a brand-new component type on every render of the page: each
// expand/collapse (state on the page) unmounted and remounted the whole card
// list, the document briefly lost its height, and the browser clamped the
// scroll position to the top. Module-scope components with the page's state
// handed in as one prop keep their identity across renders, so a toggle is
// an update, not a remount, and the page stays where it was.
interface CardCtx {
  canEdit: boolean;
  authCtx: AuthContext | null;
  expandedCardIds: Set<string>;
  toggleExpandedCard: (id: string) => void;
  addPlayerOpenId: string | null;
  addPlayerName: string;
  setAddPlayerName: (v: string) => void;
  submitAddPlayer: (id: string) => void;
  addPlayerSaving: boolean;
  setAddPlayerOpenId: (v: string | null) => void;
  addPlayerError: string | null;
  setAddPlayerError: (v: string | null) => void;
  setCancelNoRefund: (v: boolean) => void;
  setCancelRefundTo: (v: "original" | "credit" | "package" | null) => void;
  setCancelAmountOverride: (v: string | null) => void;
  setCancelPrompt: (r: Registration | null) => void;
  cancelling: string | null;
  openReschedule: (r: Registration) => void;
  noShowConfirm: string | null;
  setNoShowConfirm: (v: string | null) => void;
  noShowing: string | null;
  markNoShow: (id: string) => void;
  deleteRegistration: (id: string) => void;
  deleting: string | null;
  weeklyCapacity: Map<string, number>;
  campCapacity: Map<string, number>;
  feeEvents: Map<string, FeeEvent[]>;
  // The owner's (every pair) or a trainer's (their own) paired times, for the
  // "Paired" tag; null for the elevated account.
  pairedTimes: PairedTime[] | null;
}

// "Paired" tag on the outside of a card (owner and trainers): this session is on a
// paired time — a group and a private at the same date, time, trainer and place.
function PairedTag({ r, ctx }: { r: Registration; ctx: CardCtx }) {
  if (!ctx.pairedTimes || !isOnPairedTime(ctx.pairedTimes, { type: r.type, date: r.booked_date, startTime: r.booked_start_time, endTime: r.booked_end_time, trainer: r.booked_trainer })) return null;
  return <span className="rounded-full bg-fuchsia-900/60 text-fuchsia-300 px-2 py-0.5 text-xs font-semibold">Paired</span>;
}

function RegCard({ r, isPast = false, ctx }: { r: Registration; isPast?: boolean; ctx: CardCtx }) {
  const cardId = `reg-${r.id}`;
  const expanded = ctx.expandedCardIds.has(cardId);
  const fullSession = r.session_details
    ? r.session_details.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").trim()
    : "—";
  return (
    <div className="rounded-xl border-2 border-brown-600 bg-brown-900/40 overflow-hidden shadow-lg shadow-black/30">
      {/* Tappable summary row */}
      <button
        type="button"
        onClick={() => ctx.toggleExpandedCard(cardId)}
        className="w-full text-left px-4 py-3 flex items-start justify-between gap-2"
      >
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="font-medium text-sm">{r.parent_name}</span>
            <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${isPickup(r) ? "bg-orange-500 text-white" : "bg-amber-400 text-blue-900"}`}>{typePillLabel(r.type, r.session_details)}</span>
            <PairedTag r={r} ctx={ctx} />
            {r.within_package && (
              <span className="rounded-full bg-teal-900/40 text-teal-400 px-2 py-0.5 text-xs font-medium">pkg</span>
            )}
            {(() => { const da = daysAway(r.booked_date); return da ? <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${da.cls}`}>{da.label}</span> : null; })()}
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${statusBadge(r.status, isPast, feeKept(r)).cls}`}>
              {statusBadge(r.status, isPast, feeKept(r)).label}
            </span>
          </div>
          <div className="text-xs text-brown-300 mt-0.5 truncate">{athleteNames(r.kids || "")}</div>
          <div className="flex flex-wrap gap-x-3 mt-1 text-xs text-brown-500">
            {r.booked_date && <span className="text-mesa-accent">{formatDate(r.booked_date)}</span>}
            {r.booked_start_time && (
              <span>{r.booked_start_time}{r.booked_end_time ? `-${r.booked_end_time}` : ""}</span>
            )}
          </div>
        </div>
        <div className="shrink-0 flex flex-col items-end justify-between self-stretch">
          <span className={`text-brown-500 transition-transform duration-200 ${expanded ? "rotate-180" : ""}`}>▾</span>
          {ctx.canEdit && !r.within_package && (
            <span className="text-white font-medium text-xs">{priceDisplay(r)}</span>
          )}
        </div>
      </button>

      {/* Expanded detail */}
      {expanded && (
        <div className="border-t border-brown-700 px-4 py-3 space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-x-4 gap-y-2">
            <div>
              <p className="text-brown-500 uppercase tracking-wider mb-0.5">Email</p>
              <p className="text-brown-200 break-all">{r.email || "—"}</p>
            </div>
            <div>
              <p className="text-brown-500 uppercase tracking-wider mb-0.5">Phone</p>
              <p className="text-brown-200">{r.phone || "—"}</p>
            </div>
            <div>
              <p className="text-brown-500 uppercase tracking-wider mb-0.5">Registered</p>
              <p className="text-brown-200">{new Date(r.created_at).toLocaleDateString()}</p>
            </div>
            <div>
              <p className="text-brown-500 uppercase tracking-wider mb-0.5">Session Date</p>
              <p className="text-mesa-accent font-medium">
                {formatDate(r.booked_date)}
                {r.booked_start_time && ` · ${r.booked_start_time}${r.booked_end_time ? `-${r.booked_end_time}` : ""}`}
              </p>
            </div>
            {r.booked_trainer && (
              <div>
                <p className="text-brown-500 uppercase tracking-wider mb-0.5">Trainer</p>
                <p className="text-brown-200">{r.booked_trainer}</p>
              </div>
            )}
            {ctx.canEdit && !r.within_package && (
              <div>
                <p className="text-brown-500 uppercase tracking-wider mb-0.5">Price</p>
                <p className="text-green-400 font-medium">{priceDisplay(r)}</p>
              </div>
            )}
          </div>
          <div>
            <p className="text-brown-500 uppercase tracking-wider mb-0.5">Athletes</p>
            <p className="text-brown-200">{r.kids ? r.kids.split(",").map((k) => k.trim()).join("\n") : "—"}</p>
            {ctx.authCtx?.role === "admin" && r.status === "confirmed" && (
              ctx.addPlayerOpenId === r.id ? (
                <div className="mt-2 flex gap-2">
                  <input
                    value={ctx.addPlayerName}
                    onChange={(e) => ctx.setAddPlayerName(e.target.value)}
                    placeholder="Player name"
                    className="min-w-0 flex-1 rounded bg-brown-950 border border-brown-700 px-2 py-1 text-xs text-white"
                  />
                  <button onClick={() => ctx.submitAddPlayer(r.id)} disabled={ctx.addPlayerSaving} className="text-xs text-mesa-accent hover:text-yellow-300 font-semibold transition disabled:opacity-50 shrink-0">
                    {ctx.addPlayerSaving ? "..." : "Add"}
                  </button>
                  <button onClick={() => { ctx.setAddPlayerOpenId(null); ctx.setAddPlayerName(""); ctx.setAddPlayerError(null); }} className="text-xs text-brown-500 hover:text-brown-300 transition shrink-0">
                    ✕
                  </button>
                </div>
              ) : (
                <button onClick={() => { ctx.setAddPlayerOpenId(r.id); ctx.setAddPlayerName(""); ctx.setAddPlayerError(null); }} className="mt-1 text-xs text-blue-400 hover:text-blue-300 transition">
                  + Add Player
                </button>
              )
            )}
            {ctx.addPlayerOpenId === r.id && ctx.addPlayerError && <p className="text-xs text-red-400 mt-1">{ctx.addPlayerError}</p>}
          </div>
          <div>
            <p className="text-brown-500 uppercase tracking-wider mb-0.5">Session Details</p>
            <p className="text-brown-200 whitespace-pre-line leading-relaxed">{fullSession}</p>
          </div>
          <CancellationNote r={r} events={ctx.feeEvents.get(r.id)} />

          {/* Actions — Cancel/Reschedule/Delete are admin-only; No Show is
              the one action every trainer tier can also take, since
              they're the one who'd actually know a client didn't show. */}
          {(r.status === "confirmed" || (ctx.canEdit && (isPast || isDeletablePending(r)))) && (
            <div className="flex flex-wrap gap-3 pt-1 border-t border-brown-800">
              {ctx.canEdit && r.status === "confirmed" && !isPast && (
                <button onClick={() => { ctx.setCancelNoRefund(false); ctx.setCancelRefundTo(null); ctx.setCancelAmountOverride(null); ctx.setCancelPrompt(r); }} disabled={ctx.cancelling === r.id} className="text-xs text-red-400 hover:text-red-300 transition disabled:opacity-50">
                  {ctx.cancelling === r.id ? "Cancelling..." : "Cancel"}
                </button>
              )}
              {ctx.canEdit && r.status === "confirmed" && (
                <button onClick={() => ctx.openReschedule(r)} className="text-xs text-blue-400 hover:text-blue-300 transition">
                  Reschedule
                </button>
              )}
              {r.status === "confirmed" && ctx.noShowConfirm !== r.id && (
                <button onClick={() => ctx.setNoShowConfirm(r.id)} disabled={ctx.noShowing === r.id} className="text-xs text-orange-400 hover:text-orange-300 transition disabled:opacity-50">
                  No Show
                </button>
              )}
              {r.status === "confirmed" && ctx.noShowConfirm === r.id && (
                <div className="flex items-center gap-2">
                  <span className="text-xs text-orange-300 font-semibold">Sure?</span>
                  <button onClick={() => ctx.markNoShow(r.id)} disabled={ctx.noShowing === r.id} className="text-xs text-orange-400 hover:text-orange-300 font-semibold transition disabled:opacity-50">
                    {ctx.noShowing === r.id ? "..." : "Yes"}
                  </button>
                  <button onClick={() => ctx.setNoShowConfirm(null)} className="text-xs text-brown-500 hover:text-brown-300 transition">
                    No
                  </button>
                </div>
              )}
              {/* For a real (confirmed) booking, Delete only ever shows once
                  its start time has passed — Cancel is the right tool for
                  an active upcoming booking, and ctx.deleting one silently
                  would mean no refund and no client notification. But a
                  pending_payment/payment_abandoned row was never a real
                  booking — nothing was charged, no slot needs freeing — so
                  it's safe to delete right away, upcoming or not, rather
                  than waiting on the automatic abandonment sweep. Admin only. */}
              {ctx.canEdit && (isPast || isDeletablePending(r)) && (
                <button onClick={() => ctx.deleteRegistration(r.id)} disabled={ctx.deleting === r.id} className="text-xs text-brown-600 hover:text-red-500 transition disabled:opacity-50">
                  {ctx.deleting === r.id ? "Deleting..." : "Delete"}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// A collapsed folder for one real weekly/pickup/camp session — expands to
// the individual RegCards (with each athlete's info) that make it up.
// Every athlete in this session whose late cancellation kept a fee — a whole
// booking cancelled late, or one child taken off a booking a sibling still
// came on — so the session's folder says so without opening each card.
function folderLateFees(folder: Folder, feeEvents: Map<string, FeeEvent[]>): string[] {
  const notes: string[] = [];
  for (const r of folder.regs) {
    const evs = feeEvents.get(r.id) || [];
    if (r.status === "cancelled" && r.is_late_cancel) {
      const kept = evs.filter((e) => e.action === "cancel").reduce((sum, e) => sum + Number(e.amount_kept || 0), 0);
      notes.push(`${r.kids ? athleteNames(r.kids) : r.parent_name} — cancelled late${kept > 0 ? `, $${kept.toFixed(2)} kept` : ", fee kept"} (${r.parent_name})`);
    }
    for (const e of evs) {
      if (e.action !== "player_removed") continue;
      const kept = Number(e.amount_kept || 0);
      notes.push(`${e.kids ? athleteNames(e.kids) : "A player"} — removed late${kept > 0 ? `, $${kept.toFixed(2)} kept` : ""} (${r.parent_name}'s booking${r.status === "confirmed" || r.status === "no_show" ? ", the rest still came" : ""})`);
    }
  }
  return notes;
}

function FolderCard({ folder, isPast = false, ctx }: { folder: Folder; isPast?: boolean; ctx: CardCtx }) {
  const cardId = `folder-${folder.key}`;
  const expanded = ctx.expandedCardIds.has(cardId);
  const sample = folder.regs[0];
  const timeLabel = sample.booked_start_time ? `${sample.booked_start_time}${sample.booked_end_time ? `-${sample.booked_end_time}` : ""}` : null;
  const noShowCount = folder.regs.filter((r) => r.status === "no_show").length;
  const lateFees = folderLateFees(folder, ctx.feeEvents);
  return (
    <div className="rounded-xl border-2 border-brown-600 bg-brown-900/40 overflow-hidden shadow-lg shadow-black/30">
      <button type="button" onClick={() => ctx.toggleExpandedCard(cardId)} className="w-full text-left px-4 py-3 flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${isPickup(sample) ? "bg-orange-500 text-white" : "bg-amber-400 text-blue-900"}`}>{typePillLabel(sample.type, sample.session_details)}</span>
            <PairedTag r={sample} ctx={ctx} />
            <span className="font-medium text-sm">{folderLabel(sample)}</span>
            {(() => { const da = daysAway(sample.booked_date); return da ? <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${da.cls}`}>{da.label}</span> : null; })()}
            {noShowCount > 0 && (
              <span className="rounded-full bg-orange-900/40 text-orange-400 px-2 py-0.5 text-xs font-medium">
                {noShowCount === folder.regs.length ? "no show" : `${noShowCount} no show${noShowCount === 1 ? "" : "s"}`}
              </span>
            )}
            {lateFees.length > 0 && (
              <span className="rounded-full bg-red-900/40 text-red-400 px-2 py-0.5 text-xs font-medium">
                {lateFees.length === 1 ? "late fee kept" : `${lateFees.length} late fees kept`}
              </span>
            )}
          </div>
          <div className="text-xs text-brown-400 mt-1">
            {timeLabel && <span>{timeLabel}</span>}{sample.booked_location ? ` · ${sample.booked_location}` : ""}
          </div>
        </div>
        <div className="shrink-0 flex flex-col items-end justify-between self-stretch gap-1">
          <span className={`text-brown-500 transition-transform duration-200 ${expanded ? "rotate-180" : ""}`}>▾</span>
          <span className="text-mesa-accent font-medium text-xs whitespace-nowrap">
            {folderCountLabel(folder)}
          </span>
        </div>
      </button>
      {expanded && (
        <div className="border-t border-brown-700 px-3 py-3 space-y-2 bg-brown-950/40">
          {lateFees.length > 0 && (
            <div className="rounded-lg border border-red-900/60 bg-red-950/30 px-3 py-2 text-xs">
              <p className="text-brown-500 uppercase tracking-wider mb-1">Late cancellation — fee kept</p>
              {lateFees.map((l, i) => <p key={i} className="text-brown-200 leading-relaxed">{l}</p>)}
            </div>
          )}
          {folder.regs.map((r) => <RegCard key={r.id} r={r} isPast={isPast} ctx={ctx} />)}
        </div>
      )}
    </div>
  );
}

function FolderAwareCardList({ list, isPast = false, ctx }: { list: Registration[]; isPast?: boolean; ctx: CardCtx }) {
  return (
    <div className="space-y-3">
      {buildFolders(list, ctx.weeklyCapacity, ctx.campCapacity).map((folder) =>
        folder.grouped
          ? <FolderCard key={folder.key} folder={folder} isPast={isPast} ctx={ctx} />
          : <RegCard key={folder.regs[0].id} r={folder.regs[0]} isPast={isPast} ctx={ctx} />
      )}
    </div>
  );
}


export default function AdminPage() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [registrations, setRegistrations] = useState<Registration[]>([]);
  const [profilesMap, setProfilesMap] = useState<Record<string, { phone: string; parentName: string; kids: ProfileKid[] }>>({});
  const [tab, setTab] = useState<"upcoming" | "past" | "clients" | "calendar" | "groups" | "schedule" | "stpauls" | "paired">("upcoming");
  const [typeFilter, setTypeFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [clientSearch, setClientSearch] = useState("");
  const [cancelling, setCancelling] = useState<string | null>(null);
  // Cancel now goes through a small confirm box instead of a browser prompt,
  // because it carries a real choice: refund as normal, or move no money at
  // all (for when the money was already settled outside the app).
  const [cancelPrompt, setCancelPrompt] = useState<Registration | null>(null);
  const [cancelNoRefund, setCancelNoRefund] = useState(false);
  // Where a refund goes. null = whatever's normal for this booking (the card
  // that paid, or the package slot back), so the box opens on the safe default
  // and only sends refundTo once a different destination is picked.
  const [cancelRefundTo, setCancelRefundTo] = useState<"original" | "credit" | "package" | null>(null);
  // Real dollar amounts for the open cancel box, from the server — the
  // browser can't compute these (no payment intent, and a package session's
  // money lives on the package row).
  const [cancelPreview, setCancelPreview] = useState<CancelPreview | null>(null);
  // Manual override of the refund figure, as typed. null = use the computed
  // amount, which is the normal case.
  const [cancelAmountOverride, setCancelAmountOverride] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [noShowConfirm, setNoShowConfirm] = useState<string | null>(null);
  const [noShowing, setNoShowing] = useState<string | null>(null);
  // RegCard/FolderCard are defined inside this component's body, so React
  // treats them as a brand-new component type on every render of THIS
  // component — any local useState inside them (e.g. an expanded/collapsed
  // toggle) gets reset on the very next re-render triggered by anything
  // else on the page (like clicking "No Show", which sets noShowConfirm
  // above). Keeping expanded/collapsed here instead survives that, since
  // this component itself never remounts.
  const [expandedCardIds, setExpandedCardIds] = useState<Set<string>>(new Set());
  // late_fee_events by registration id, merged from every history fetch
  // (Past windows, search, a client's profile) — read by the expanded cards.
  const [feeEvents, setFeeEvents] = useState<Map<string, FeeEvent[]>>(new Map());
  function absorbFeeEvents(list: FeeEvent[] | undefined) {
    if (!list || list.length === 0) return;
    setFeeEvents((prev) => {
      const next = new Map(prev);
      for (const [id, evs] of groupFeeEvents(list)) next.set(id, evs);
      return next;
    });
  }
  function toggleExpandedCard(id: string) {
    setExpandedCardIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  const [token, setToken] = useState<string | null>(null);
  const [authCtx, setAuthCtx] = useState<AuthContext | null>(null);
  const [myStPauls, setMyStPauls] = useState<MyStPaulsPractice[]>([]);
  const [stpaulsVersion, setStpaulsVersion] = useState(0); // bump to refetch after an approve/decline
  const [trainerFilter, setTrainerFilter] = useState("all");
  const [selectedClient, setSelectedClient] = useState<string | null>(null);
  // Opening a client swaps the (long) client list for a (shorter) profile
  // while the page keeps its scroll offset, so the viewport landed at the
  // bottom of the profile; going back did the reverse. Open at the top,
  // and put the reader back where they were in the list when they return.
  const clientListScrollY = useRef(0);
  useEffect(() => {
    if (tab !== "clients") return;
    const y = selectedClient ? 0 : clientListScrollY.current;
    const id = requestAnimationFrame(() => window.scrollTo({ top: y }));
    return () => cancelAnimationFrame(id);
  }, [selectedClient, tab]);
  const [stats, setStats] = useState<{ total: number; confirmed: number; cancelled: number; camps: number; groups: number } | null>(null);

  // Past tab: last-30-days by default (pastWindowRegs), "Load all" upgrades
  // to pastAllRegs, and typing a search term while on this tab bypasses the
  // window entirely (pastSearchRegs) — see api/admin/data's ?view=past for
  // why search can't just filter whatever's currently loaded.
  const [pastWindowRegs, setPastWindowRegs] = useState<Registration[] | null>(null);
  const [pastAllRegs, setPastAllRegs] = useState<Registration[] | null>(null);
  const [pastSearchRegs, setPastSearchRegs] = useState<Registration[] | null>(null);
  const [pastHasMore, setPastHasMore] = useState(false);
  const [pastLoading, setPastLoading] = useState(false);
  const [pastLoadingAll, setPastLoadingAll] = useState(false);
  const [pastSearchLoading, setPastSearchLoading] = useState(false);

  // Schedule tab: what a trainer is actually assigned to run, read straight
  // off the schedule sheet (api/admin/data's ?view=roster) — independent of
  // whether anyone's booked, unlike every other tab here which is bookings-
  // only. Refetched whenever the tab is opened or the trainer-filter
  // dropdown changes (admin/elevated only — a plain trainer always sees
  // just their own, server-enforced the same way every other view is).
  interface RosterGroupSession { date: string; startTime: string; endTime: string; location: string; group: string; trainer: string; maxSpots: number; enrolled: number }
  interface RosterPrivateWindow { date: string; startTime: string; endTime: string; location: string; trainer: string }
  const [rosterGroupSessions, setRosterGroupSessions] = useState<RosterGroupSession[] | null>(null);
  const [rosterPrivateWindows, setRosterPrivateWindows] = useState<RosterPrivateWindow[] | null>(null);
  const [rosterLoading, setRosterLoading] = useState(false);

  // Clients tab: the list itself is a lightweight per-client aggregate
  // (see api/admin/data's ?view=clients) fetched once per tab visit /
  // trainer-filter change, not derived from the full registrations
  // dataset. Clicking into one specific client fetches THAT client's full
  // history on demand (clientDetailRegs) — never preloaded for everyone.
  const [clientsList, setClientsList] = useState<ClientSummary[] | null>(null);
  const [clientsLoading, setClientsLoading] = useState(false);
  const [clientDetailRegs, setClientDetailRegs] = useState<Registration[] | null>(null);
  const [clientDetailProfile, setClientDetailProfile] = useState<{ phone: string; parent_name: string; kids: ProfileKid[]; video_consent: boolean | null } | null>(null);
  const [clientDetailLoading, setClientDetailLoading] = useState(false);
  const [clientDetailFor, setClientDetailFor] = useState<string | null>(null);

  // Groups tab state — which athlete row (keyed "email|athleteId") is
  // expanded to show parent info, and which group-assignment mutation (if
  // any) is currently in flight, to disable its button while saving.
  const [expandedGroupAthlete, setExpandedGroupAthlete] = useState<string | null>(null);
  const [groupActionPending, setGroupActionPending] = useState<string | null>(null);
  // profilesMap (site-wide, needed for groupBuckets) is fetched only once
  // Groups is actually visited — see the effect below — not bundled into
  // dashboard mount like it used to be.
  const [groupsLoaded, setGroupsLoaded] = useState(false);
  const [groupsLoading, setGroupsLoading] = useState(false);

  // "Spots open" text blast — manual only. blastPreview holds the computed
  // recipient list for blastDate; nothing is ever sent until the preview is
  // on screen and Send is pressed from it, so the confirm step is the
  // preview itself rather than a blind yes/no dialog.
  const [blastDate, setBlastDate] = useState("");
  const [blastPreview, setBlastPreview] = useState<BlastPreviewData | null>(null);
  const [blastBusy, setBlastBusy] = useState<"preview" | "send" | null>(null);
  // Set only by pressing the button inside the "already texted" warning.
  // Until then the Send button stays hidden for a date that's had a blast.
  const [blastRepeatOk, setBlastRepeatOk] = useState(false);
  const [blastError, setBlastError] = useState<string | null>(null);
  const [blastSent, setBlastSent] = useState<{ sent: number; failed: number } | null>(null);

  // Admin reschedule state
  const [reschedulingId, setReschedulingId] = useState<string | null>(null);
  // The full row being rescheduled, captured at the moment the modal opens
  // rather than re-looked-up from `registrations` later — `registrations`
  // now only ever holds upcoming bookings (see the lazy-loading effect
  // above), but Calendar's rows allow Reschedule on a past confirmed
  // session too, which that lookup would silently fail to find.
  const [reschedulingReg, setReschedulingReg] = useState<Registration | null>(null);
  const [rescheduleStep, setRescheduleStep] = useState<"edit" | "confirm">("edit");
  const [rescheduleForm, setRescheduleForm] = useState<RescheduleForm>({ group: "", date: "", start: "", end: "", location: "", trainer: "" });
  const [rescheduleSaving, setRescheduleSaving] = useState(false);
  const [rescheduleError, setRescheduleError] = useState<string | null>(null);
  const [scheduleData, setScheduleData] = useState<ScheduleData | null>(null);
  const [rescheduleConvertToPrivate, setRescheduleConvertToPrivate] = useState(false);
  const [rescheduleConvertToGroup, setRescheduleConvertToGroup] = useState(false);
  const [rescheduleKeepCredit, setRescheduleKeepCredit] = useState(true);
  // Opt-in, per-action — for a pure internal relabel (date/time/trainer
  // unchanged, only the group's display name is different) where a
  // "rescheduled" email/SMS would be misleading. Defaults off so every
  // normal reschedule keeps notifying exactly as before.
  const [rescheduleSuppressNotification, setRescheduleSuppressNotification] = useState(false);
  // Same idea as suppressNotification, for price — a pure relabel (e.g. a
  // bulk-discounted weekly booking whose rate has nothing to do with the
  // new group's live sheet price) shouldn't get repriced off the new
  // session's rate. Defaults off so every normal reschedule still recomputes
  // price exactly as before.
  const [rescheduleKeepPriceUnchanged, setRescheduleKeepPriceUnchanged] = useState(false);

  // Add-player state
  const [addPlayerOpenId, setAddPlayerOpenId] = useState<string | null>(null);
  const [addPlayerName, setAddPlayerName] = useState("");
  const [addPlayerSaving, setAddPlayerSaving] = useState(false);
  const [addPlayerError, setAddPlayerError] = useState<string | null>(null);

  // Time Change state
  const [tcResult, setTcResult] = useState<{ changesFound: { session: string; oldTime: string; newTime: string; count: number }[]; totalEmailsSent: number; totalSmsSent: number } | null>(null);

  useEffect(() => {
    authClient.auth.getSession().then(({ data: { session } }) => {
      const ctx = session ? resolveAuthRole(session.user.email) : null;
      if (!session || !ctx) {
        router.replace("/login");
        return;
      }
      setAuthCtx(ctx);
      setToken(session.access_token);

      // Upcoming is the only data the dashboard needs at mount — it's what
      // every role lands on, and Past/Calendar/Clients/Groups each fetch
      // their own scoped data lazily on first visit (see the effects
      // below). This used to also fire a second, unbounded all-time
      // registrations+profiles+packages+referral-credits+account-credits+
      // late-fee-events fetch on every single mount (re-enriching the
      // ENTIRE booking history every time, most of it never even read by
      // the UI) — that's what was making the dashboard feel slower and
      // slower as booking history grew. Reschedule/cancel/no-show and the
      // trainer-filter dropdown only ever act on an upcoming booking, so
      // this one fetch is genuinely all `registrations` state needs to hold
      // now.
      fetch(`/api/admin/data?view=upcoming`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      }).then((r) => r.json()).then((upcomingData) => {
        setRegistrations(upcomingData.registrations || []);
      }).catch(() => {}).finally(() => setLoading(false));

      // Time-change sync writes data — trainer accounts are read-only, so
      // only admin ever triggers this.
      if (ctx.role === "admin") {
        // Auto-sync time changes in the background — banner appears when it's done,
        // but it no longer holds up the rest of the dashboard from rendering.
        fetch("/api/admin/sync-time-changes", {
          method: "POST",
          headers: { Authorization: `Bearer ${session.access_token}` },
        }).then((r) => r.json()).then((syncResult) => {
          if (syncResult?.changesFound?.length > 0) {
            setTcResult(syncResult);
          }
        }).catch(() => {});
      }

      // Load the current schedule (groups/camps/private slots) — every role
      // needs this for folder capacity ("X/Y signed up"), not just admin's
      // reschedule modal. scope=all extends the public booking pages'
      // upcoming-only filter with a one-day lookback (today's sessions even
      // if already started, plus yesterday's), not the sheet's entire past —
      // capacity lookups elsewhere are unaffected since they're keyed
      // lookups against real registrations, not lists rendered directly
      // from this data.
      fetch("/api/schedule?scope=all").then((r) => r.json()).then((d) => {
        setScheduleData({
          weeklySchedule: d.weeklySchedule || [],
          camps: d.camps || [],
          privateSlots: d.privateSlots || [],
        });
      }).catch(() => {});
    });
  }, [router]);

  // Fetch the Past tab's default (last-30-days) window the first time it's
  // opened — not on mount, so a session that never visits Past never pays
  // for it.
  useEffect(() => {
    if (tab !== "past" || !token || pastWindowRegs !== null || pastLoading) return;
    setPastLoading(true);
    fetch("/api/admin/data?view=past&window=30d", { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((data) => {
        setPastWindowRegs(data.registrations || []);
        setPastHasMore(!!data.hasMore);
        absorbFeeEvents(data.lateFeeEvents);
      })
      .catch(() => setPastWindowRegs([]))
      .finally(() => setPastLoading(false));
  }, [tab, token, pastWindowRegs, pastLoading]);

  // Schedule tab — fetched on first visit, and re-fetched if the
  // trainer-filter dropdown changes (admin/elevated only; a plain trainer's
  // scope is fixed server-side regardless of this param).
  useEffect(() => {
    if (tab !== "schedule" || !token || rosterLoading) return;
    setRosterLoading(true);
    const params = trainerFilter !== "all" ? `&trainer=${encodeURIComponent(trainerFilter)}` : "";
    fetch(`/api/admin/data?view=roster${params}`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((data) => {
        setRosterGroupSessions(data.groupSessions || []);
        setRosterPrivateWindows(data.privateWindows || []);
      })
      .catch(() => {
        setRosterGroupSessions([]);
        setRosterPrivateWindows([]);
      })
      .finally(() => setRosterLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, token, trainerFilter]);

  // St. Paul's practices for the Upcoming list (the API already limits a
  // trainer to their own; filtered to the viewer's own name below), and for
  // the admin's pending-request count on the St. Paul's tab label.
  useEffect(() => {
    if (!token || !authCtx) return;
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    fetch(`/api/admin/stpauls?from=${today}`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => (r.ok ? r.json() : { practices: [] }))
      .then((d) => setMyStPauls(d.practices || []))
      .catch(() => {});
  }, [token, authCtx, tab, stpaulsVersion]);
  const stpaulsPending = authCtx?.role === "admin" ? myStPauls.filter((p) => !p.assignedTrainer).length : 0;

  // Paired times — the owner (every pair) and trainers (their own pairs, the
  // server filters them); not the elevated account. Loaded with the dashboard
  // (for the "Paired" tag on cards) and again whenever the tab is opened or refreshed.
  const seesPaired = authCtx?.role === "admin" || authCtx?.role === "trainer";
  const [pairedData, setPairedData] = useState<PairedData | null>(null);
  const [pairedError, setPairedError] = useState("");
  const [pairedVersion, setPairedVersion] = useState(0);
  useEffect(() => {
    if (!token || !seesPaired) return;
    setPairedError("");
    fetch("/api/admin/data?view=paired", { headers: { Authorization: `Bearer ${token}` } })
      .then(async (r) => { const d = await r.json(); if (!r.ok) throw new Error(d.error || "Couldn't load paired times."); setPairedData(d); })
      .catch((e) => setPairedError(e instanceof Error ? e.message : "Couldn't load paired times."));
  }, [token, authCtx, tab === "paired", pairedVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  const pairedClashes = pairedData ? pairedData.upcoming.filter((u) => u.status === "clash").length : 0;

  async function loadAllPast() {
    if (!token) return;
    setPastLoadingAll(true);
    try {
      const res = await fetch("/api/admin/data?view=past&window=all", { headers: { Authorization: `Bearer ${token}` } });
      const data = await res.json();
      setPastAllRegs(data.registrations || []);
      absorbFeeEvents(data.lateFeeEvents);
    } finally {
      setPastLoadingAll(false);
    }
  }

  // Typing into the shared search box while on the Past tab bypasses the
  // window entirely and queries full history server-side — debounced so
  // every keystroke doesn't fire its own request. Clearing the box (or
  // leaving the tab, then coming back with it still empty) reverts to
  // whatever's already loaded (pastAllRegs ?? pastWindowRegs) with no
  // re-fetch needed, since that data was never discarded.
  useEffect(() => {
    if (tab !== "past" || !token) return;
    if (!search.trim()) {
      setPastSearchRegs(null);
      return;
    }
    setPastSearchLoading(true);
    const handle = setTimeout(() => {
      fetch(`/api/admin/data?view=past&search=${encodeURIComponent(search.trim())}`, { headers: { Authorization: `Bearer ${token}` } })
        .then((r) => r.json())
        .then((data) => { setPastSearchRegs(data.registrations || []); absorbFeeEvents(data.lateFeeEvents); })
        .catch(() => setPastSearchRegs([]))
        .finally(() => setPastSearchLoading(false));
    }, 300);
    return () => clearTimeout(handle);
  }, [tab, search, token]);

  // Clients tab list — fetched on first visit, and re-fetched if the
  // trainer-filter dropdown changes (it narrows Clients too, same as
  // Upcoming/Past/Calendar) or nothing's loaded yet under the current
  // filter.
  useEffect(() => {
    if (tab !== "clients" || !token || clientsLoading) return;
    setClientsLoading(true);
    const params = trainerFilter !== "all" ? `&trainer=${encodeURIComponent(trainerFilter)}` : "";
    fetch(`/api/admin/data?view=clients${params}`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((data) => setClientsList(data.clients || []))
      .catch(() => setClientsList([]))
      .finally(() => setClientsLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, token, trainerFilter]);

  // Clicking into one specific client fetches THEIR full history on
  // demand — never preloaded for everyone else. Re-fetches if a different
  // client is selected; clearing the selection just hides the detail view,
  // no need to discard what was already loaded.
  useEffect(() => {
    if (!selectedClient || !token || selectedClient === clientDetailFor) return;
    setClientDetailLoading(true);
    fetch(`/api/admin/data?email=${encodeURIComponent(selectedClient)}&full=1`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((data) => {
        setClientDetailRegs(data.registrations || []);
        setClientDetailProfile(data.profile || null);
        setClientDetailFor(selectedClient);
        absorbFeeEvents(data.lateFeeEvents);
      })
      .catch(() => {
        setClientDetailRegs([]);
        setClientDetailProfile(null);
        setClientDetailFor(selectedClient);
      })
      .finally(() => setClientDetailLoading(false));
  }, [selectedClient, token, clientDetailFor]);

  // Groups tab's athlete list needs the site-wide profiles table (grade/DOB/
  // group assignments) — fetched once on first visit, same lazy pattern as
  // every other tab, not bundled into dashboard mount.
  useEffect(() => {
    if (tab !== "groups" || !token || groupsLoaded || groupsLoading) return;
    setGroupsLoading(true);
    fetch("/api/admin/data?view=groups", { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((data) => {
        const profMap: Record<string, { phone: string; parentName: string; kids: ProfileKid[] }> = {};
        for (const p of (data.profiles || [])) {
          if (!p.email) continue;
          profMap[p.email] = { phone: p.phone || "", parentName: p.parent_name || "", kids: Array.isArray(p.kids) ? p.kids : [] };
        }
        setProfilesMap(profMap);
        setGroupsLoaded(true);
      })
      .catch(() => {})
      .finally(() => setGroupsLoading(false));
  }, [tab, token, groupsLoaded, groupsLoading]);

  // Pulls the real amounts for the open cancel box. Read-only on the server;
  // nothing is cancelled or refunded until the button is pressed.
  useEffect(() => {
    const id = cancelPrompt?.id;
    if (!id || !token) {
      setCancelPreview(null);
      return;
    }
    let active = true;
    setCancelPreview(null);
    fetch("/api/admin/cancel-preview", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ id }),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => { if (active && data && !data.error) setCancelPreview(data as CancelPreview); })
      .catch(() => {});
    return () => { active = false; };
  }, [cancelPrompt?.id, token]);

  async function deleteRegistration(id: string) {
    if (!token) return;
    if (!confirm("Permanently delete this registration? This cannot be undone.")) return;
    setDeleting(id);
    const res = await fetch("/api/admin/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ id }),
    });
    if (res.ok) {
      setRegistrations((prev) => prev.filter((r) => r.id !== id));
    } else {
      const data = await res.json().catch(() => null);
      alert(data?.error || "Failed to delete this registration.");
    }
    setDeleting(null);
  }

  async function cancelRegistration(
    id: string,
    feeChoice?: "waive" | "charge",
    regHint?: Registration,
    noRefund?: boolean,
    refundTo?: "original" | "credit" | "package" | null,
    refundAmount?: number | null
  ) {
    if (!token) return;
    setCancelling(id);
    const res = await fetch("/api/admin/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        id,
        feeChoice,
        noRefund,
        refundTo: refundTo || undefined,
        refundAmount: refundAmount ?? undefined,
      }),
    });
    const data = await res.json().catch(() => null);
    if (res.ok) {
      setRegistrations((prev) => prev.map((r) => (r.id === id ? { ...r, status: "cancelled" } : r)));
      if (data?.noRefund) {
        alert("Cancelled with NO refund. Nothing was refunded or credited, and no package slot was returned.");
      } else if (data?.refundFailed) {
        alert("Cancelled, but the automatic refund failed — you'll need to refund this client manually in the Stripe dashboard.");
      } else if (data?.refundedAmount > 0 || data?.creditedAmount > 0) {
        const parts = [
          data.refundedAmount > 0 ? `$${data.refundedAmount} refunded to their card` : "",
          data.creditedAmount > 0 ? `$${data.creditedAmount} credited to their account` : "",
        ].filter(Boolean).join(", ");
        alert(`Cancelled${data.isLateCancel ? " (late fee charged)" : ""}. ${parts}.`);
      } else if (data?.packageSessionForfeited) {
        alert("Cancelled (late). The session was forfeited from their package — no fee, no refund.");
      } else if (data?.fullForfeitNoRefund) {
        alert("Cancelled (late). Full forfeiture — nothing refunded or credited.");
      } else if (data?.packageSlotReturned) {
        alert("Cancelled. The session went back to their package for them to rebook.");
      } else if (data?.isLateCancel) {
        alert("Cancelled (late fee applies) — nothing to auto-refund/credit for this booking.");
      }
    } else if (data?.needsFeeChoice) {
      setCancelling(null);
      // regHint (the row the click came from) covers Calendar's past
      // sessions too, which the now upcoming-only `registrations` state
      // wouldn't contain.
      const reg = regHint ?? registrations.find((x) => x.id === id);
      const feeExplainer = reg?.package_id
        ? "OK = CHARGE — the session is forfeited from their package (no fee, but no refund/carryover either).\n\nCancel = WAIVE the fee — the slot is freed back to their package, same as an on-time cancellation."
        : reg && isBulkDiscountedWeekly(reg, scheduleData?.weeklySchedule || [])
          ? "OK = CHARGE — full forfeiture, nothing refunded/credited (bulk-discounted booking).\n\nCancel = WAIVE the fee — full refund back to their card, same as an on-time cancellation."
          : "OK = CHARGE the standard late fee — half of what they paid is credited to their account, the other half is kept as the fee.\n\nCancel = WAIVE the fee — full refund back to their card, same as an on-time cancellation.";
      const charge = confirm(
        `This booking is within the 24-hour late-cancellation window.\n\n${feeExplainer}`
      );
      return cancelRegistration(id, charge ? "charge" : "waive", reg, false, refundTo, refundAmount);
    } else {
      alert(data?.error || "Failed to cancel.");
    }
    setCancelling(null);
  }

  async function markNoShow(id: string) {
    if (!token) return;
    setNoShowing(id);
    setNoShowConfirm(null);
    const res = await fetch("/api/admin/no-show", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ id }),
    });
    if (res.ok) {
      setRegistrations((prev) => prev.map((r) => (r.id === id ? { ...r, status: "no_show" } : r)));
    } else {
      const data = await res.json().catch(() => null);
      alert(data?.error || "Failed to mark as no-show.");
    }
    setNoShowing(null);
  }

  async function submitAddPlayer(id: string) {
    if (!token || !addPlayerName.trim()) {
      setAddPlayerError("Enter a player name.");
      return;
    }
    setAddPlayerSaving(true);
    setAddPlayerError(null);
    const res = await fetch("/api/admin/add-player", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ id, playerName: addPlayerName.trim() }),
    });
    const data = await res.json();
    setAddPlayerSaving(false);
    if (!res.ok) {
      setAddPlayerError(data.error || "Failed to add player.");
      return;
    }
    setRegistrations((prev) => prev.map((reg) => (reg.id === id ? {
      ...reg,
      kids: data.kids || reg.kids,
      total_participants: typeof data.totalParticipants === "number" ? data.totalParticipants : reg.total_participants,
      session_price: typeof data.sessionPrice === "number" ? data.sessionPrice : reg.session_price,
    } : reg)));
    setAddPlayerOpenId(null);
    setAddPlayerName("");
    if (data.creditGranted > 0) {
      alert(`Player added. $${data.creditGranted} was credited to their account (already paid at the old, lower price).`);
    } else if (data.autoChargedAmount > 0) {
      alert(`Player added. $${data.autoChargedAmount} (+ service fee) was automatically charged to their card on file.`);
    }
  }

  function openReschedule(r: Registration) {
    setReschedulingId(r.id);
    setReschedulingReg(r);
    setRescheduleStep("edit");
    setRescheduleError(null);
    setRescheduleConvertToPrivate(false);
    setRescheduleConvertToGroup(false);
    setRescheduleKeepCredit(true);
    setRescheduleSuppressNotification(false);
    setRescheduleKeepPriceUnchanged(false);
    // For weekly/camp we start the picker blank so the admin actively selects
    // from real sheet options rather than pre-filling with the (possibly
    // stale) current label. Private sessions still start pre-filled since
    // there's no "group" step for them to reconsider.
    const isGroupOrCamp = r.type === "weekly" || r.type === "camp";
    setRescheduleForm({
      group: "",
      date: isGroupOrCamp ? "" : (r.booked_date || ""),
      start: isGroupOrCamp ? "" : (r.booked_start_time || ""),
      end: isGroupOrCamp ? "" : (r.booked_end_time || ""),
      location: isGroupOrCamp ? "" : (r.booked_location || ""),
      trainer: r.booked_trainer || "",
    });
  }

  function closeReschedule() {
    setReschedulingId(null);
    setReschedulingReg(null);
  }

  function reviewReschedule() {
    const r = reschedulingReg;
    const convertingToPrivate = r?.type === "weekly" && rescheduleConvertToPrivate;
    const convertingToGroup = !!r && isPrivateTypeClient(r.type) && rescheduleConvertToGroup;
    const needsGroup = (r?.type === "weekly" && !convertingToPrivate) || r?.type === "camp" || convertingToGroup;
    const needsTrainer = convertingToPrivate || (!!r && isPrivateTypeClient(r.type) && !convertingToGroup);
    if ((needsGroup && !rescheduleForm.group.trim()) || !rescheduleForm.date.trim() || !rescheduleForm.start.trim() || !rescheduleForm.end.trim() || !rescheduleForm.location.trim()) {
      setRescheduleError("Please select all fields.");
      return;
    }
    // The trainer field can be legitimately blank mid-edit whenever more
    // than one trainer covers the picked window (see renderPrivateReschedule
    // Fields) — the server falls back to the OLD trainer when this is
    // omitted, which would silently leave a wrong assignment in place rather
    // than erroring, so this has to be caught here instead.
    if (needsTrainer && !rescheduleForm.trainer.trim()) {
      setRescheduleError("Please select which trainer this session belongs to.");
      return;
    }
    setRescheduleError(null);
    setRescheduleStep("confirm");
  }

  async function submitReschedule(feeChoice?: "waive" | "charge") {
    if (!token || !reschedulingId) return;
    const r = reschedulingReg;
    if (!r) return;
    setRescheduleSaving(true);
    setRescheduleError(null);

    const convertingToPrivate = r.type === "weekly" && rescheduleConvertToPrivate;
    const convertingToGroup = isPrivateTypeClient(r.type) && rescheduleConvertToGroup;
    const willBePrivate = convertingToPrivate || (isPrivateTypeClient(r.type) && !convertingToGroup);
    const showCreditCheckbox = !!r.used_referral_credit && willBePrivate;

    let bookedGroup: string | undefined;
    let sessionLabelPrefix: string | undefined;
    let newType: string | undefined;
    if (convertingToPrivate) {
      sessionLabelPrefix = "Private Session";
      newType = "private";
    } else if (convertingToGroup) {
      bookedGroup = rescheduleForm.group;
      sessionLabelPrefix = rescheduleForm.group;
      newType = "weekly";
    } else if (r.type === "weekly") {
      bookedGroup = rescheduleForm.group;
      sessionLabelPrefix = rescheduleForm.group;
    } else if (r.type === "camp" && scheduleData) {
      const opt = campOptions(scheduleData.camps).find((o) => o.key === rescheduleForm.group);
      if (opt) {
        bookedGroup = opt.camp.name;
        sessionLabelPrefix = opt.camp.gradeGroup ? `${opt.camp.name} — ${opt.camp.gradeGroup}` : opt.camp.name;
      }
    } else {
      sessionLabelPrefix = "Private Session";
    }

    const res = await fetch("/api/admin/reschedule", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        id: reschedulingId,
        bookedDate: rescheduleForm.date.trim(),
        bookedStartTime: rescheduleForm.start.trim(),
        bookedEndTime: rescheduleForm.end.trim(),
        bookedLocation: rescheduleForm.location.trim(),
        bookedGroup,
        bookedTrainer: rescheduleForm.trainer || undefined,
        sessionLabelPrefix,
        newType,
        keepReferralCredit: showCreditCheckbox ? rescheduleKeepCredit : undefined,
        feeChoice,
        suppressNotification: rescheduleSuppressNotification || undefined,
        keepPriceUnchanged: rescheduleKeepPriceUnchanged || undefined,
      }),
    });
    const data = await res.json();
    setRescheduleSaving(false);
    if (!res.ok) {
      if (data?.needsFeeChoice) {
        const feeExplainer = r.package_id
          ? "OK = CHARGE — the original session is forfeited from their package (no fee). If the package still has capacity, the new session is still covered; otherwise it's charged at full price.\n\nCancel = WAIVE the fee — reschedule at no cost, same as an on-time reschedule."
          : isBulkDiscountedWeekly(r, scheduleData?.weeklySchedule || [])
            ? "OK = CHARGE — the original session is fully forfeited (no refund/credit, bulk-discounted booking), and the new session is charged at full price.\n\nCancel = WAIVE the fee — reschedule at no cost, same as an on-time reschedule."
            : "OK = CHARGE the standard late fee — half of what they paid is credited to their account and applied toward the new session, the other half is kept as the fee.\n\nCancel = WAIVE the fee — reschedule at no cost, same as an on-time reschedule.";
        const charge = confirm(
          `The current session is within the 24-hour late-reschedule window.\n\n${feeExplainer}`
        );
        return submitReschedule(charge ? "charge" : "waive");
      }
      setRescheduleError(data.error || "Failed to reschedule.");
      return;
    }
    const id = reschedulingId;
    setRegistrations((prev) => prev.map((reg) => (reg.id === id ? {
      ...reg,
      type: data.newType || reg.type,
      booked_date: rescheduleForm.date.trim(),
      booked_start_time: rescheduleForm.start.trim(),
      booked_end_time: rescheduleForm.end.trim(),
      booked_location: rescheduleForm.location.trim(),
      booked_group: convertingToPrivate ? null : (bookedGroup ?? reg.booked_group),
      booked_trainer: rescheduleForm.trainer || reg.booked_trainer,
      session_price: typeof data.newSessionPrice === "number" ? data.newSessionPrice : reg.session_price,
      is_free: typeof data.newIsFree === "boolean" ? data.newIsFree : reg.is_free,
      used_referral_credit: typeof data.newUsedReferralCredit === "boolean" ? data.newUsedReferralCredit : reg.used_referral_credit,
      session_details: data.sessionDetails || reg.session_details,
    } : reg)));
    closeReschedule();
    const notes: string[] = [];
    if (data.packageSessionForfeited) {
      notes.push(`Original session forfeited from their package (late reschedule).${data.newSessionPackageCovered ? " New session still covered — nothing charged." : " Package had no capacity left for the new date."}`);
      if (data.autoChargedAmount > 0) {
        notes.push(`$${data.autoChargedAmount} (+ service fee) was automatically charged to their card on file for the new session.`);
      }
    } else if (data.fullForfeitNoRefund) {
      notes.push(`Original session fully forfeited (no refund/credit) — weekly late reschedule.`);
      if (data.autoChargedAmount > 0) {
        notes.push(`$${data.autoChargedAmount} (+ service fee) was automatically charged to their card on file for the new session at full price.`);
      }
    } else if (data.lateFeeCharged) {
      notes.push(`Late fee charged: $${data.lateFeeCredited} credited to ${r.parent_name}'s account (50% of what they paid)${data.lateFeeCreditApplied > 0 ? `, $${data.lateFeeCreditApplied} of it applied to the new session` : ""}.`);
      if (data.autoChargedAmount > 0) {
        notes.push(`$${data.autoChargedAmount} (+ service fee) was automatically charged to their card on file to cover the rest.`);
      }
    } else if (data.creditGranted > 0) {
      notes.push(`$${data.creditGranted} was credited to ${r.parent_name}'s account (new price is lower and they'd already paid).`);
    } else if (data.autoChargedAmount > 0) {
      notes.push(`$${data.autoChargedAmount} (+ service fee) was automatically charged to their card on file (new price is higher).`);
    }
    if (data.creditRefunded) {
      notes.push(`Their referral credit was refunded since it's no longer applied to this booking.`);
    }
    if (data.priceLookupFailed) {
      notes.push(`Couldn't verify the new price on the schedule sheet — the price was left unchanged, double-check it manually.`);
    }
    if (notes.length > 0) alert(`Rescheduled. ${notes.join(" ")}`);
  }

  // Cancel/Reschedule/Delete/Add-Player/payment edits are admin-only; No
  // Show is the one exception every trainer tier can still take (see RegCard
  // and CalendarView's regRowJSX) since a trainer is the one who'd actually
  // know a client didn't show up.
  const canEdit = authCtx?.role === "admin";

  // Everything the dashboard displays is scoped through this — "all" is a
  // no-op for a basic trainer account anyway, since the server already only
  // ever sent them their own sessions. within_package/weekly_discount_rate
  // are computed server-side (src/lib/admin-registration-enrichment.ts)
  // against each client's complete relevant history, not this filtered
  // view, so they stay correct regardless of what's shown here.
  // trainerNamesMatch (not ===) — booked_trainer is whatever casing was
  // live on the hand-typed schedule sheet at booking time, which can drift
  // row to row for the same real trainer (see the same fix already applied
  // server-side, e.g. checkGroupSessionCapacity). An exact-match filter
  // here would silently miss some of a trainer's own rows.
  const visibleRegistrations = useMemo(
    () => (trainerFilter === "all" ? registrations : registrations.filter((r) => trainerNamesMatch(r.booked_trainer, trainerFilter))),
    [registrations, trainerFilter]
  );

  // Seeded with the canonical trainer list (owner + every configured
  // trainer account) FIRST — so the owner and a trainer with zero sessions
  // booked yet (brand new, or just hasn't been assigned anything) still show
  // up as real filter options, not just names that happen to already appear
  // on a registration — then layered with whatever actually shows up in
  // registrations for anyone not already covered ("TBD", or a substitute not
  // yet added as a dashboard account). Deduped by normalized name so a
  // casing/whitespace variant never shows up as a separate, near-identical
  // option — one representative spelling per real trainer (the canonical
  // list's spelling wins when both exist), which visibleRegistrations above
  // then normalized-matches against every casing variant anyway. Sorted
  // owner-first-then-alphabetical, same as every other trainer dropdown
  // site-wide.
  const availableTrainers = useMemo(() => {
    const byNormalized = new Map<string, string>();
    for (const name of ALL_TRAINER_NAMES) {
      byNormalized.set(normalizeTrainerNameForComparison(name), name);
    }
    for (const r of registrations) {
      const raw = r.booked_trainer || "";
      if (!raw) continue;
      const key = normalizeTrainerNameForComparison(raw);
      if (!byNormalized.has(key)) byNormalized.set(key, raw);
    }
    return sortTrainerNames(Array.from(byNormalized.values()));
  }, [registrations]);

  const upcoming = useMemo(() => {
    const now = Date.now();
    return visibleRegistrations
      // pending_payment holds a real slot (someone's mid-checkout) — worth
      // seeing here, not just hidden until the webhook confirms it.
      .filter((r) => (r.status === "confirmed" || r.status === "pending_payment") && sessionMs(r.booked_date, r.booked_start_time) > now)
      .sort((a, b) => sessionMs(a.booked_date, a.booked_start_time) - sessionMs(b.booked_date, b.booked_start_time));
  }, [visibleRegistrations]);

  // Source: whichever of these is active — a search term (bypasses the
  // window entirely), else "Load all" if it's been clicked, else the
  // default last-30-days window. The payment_abandoned/cancelled-clutter/
  // status exclusions (see keepCancelledInHistory's old logic) are now
  // applied server-side (api/admin/data's ?view=past) — this just does the
  // trainer-filter-dropdown narrowing and the exact "has this specific
  // session's time actually passed yet" cut the server's coarse
  // date-only bound can't do on its own (same two-stage pattern as
  // ?view=upcoming).
  const past = useMemo(() => {
    const now = Date.now();
    const source = pastSearchRegs ?? pastAllRegs ?? pastWindowRegs ?? [];
    const scoped = trainerFilter === "all" ? source : source.filter((r) => trainerNamesMatch(r.booked_trainer, trainerFilter));
    return scoped
      .filter((r) => sessionMs(r.booked_date, r.booked_start_time) <= now)
      .sort((a, b) => sessionMs(b.booked_date, b.booked_start_time) - sessionMs(a.booked_date, a.booked_start_time));
  }, [pastSearchRegs, pastAllRegs, pastWindowRegs, trainerFilter]);

  // Fetched from api/admin/data's ?view=clients (see the effect above) —
  // the server-side aggregate this useMemo used to compute client-side over
  // the full registrations dataset. clientMatchesSearch's name/kid-token
  // matching stays client-side since it's just filtering an already-small,
  // already-loaded list — no reason to round-trip that to the server too.
  const clients = useMemo(() => clientsList ?? [], [clientsList]);
  const filteredClients = useMemo(
    () => clients.filter((c) => clientMatchesSearch(c, clientSearch)),
    [clients, clientSearch]
  );

  // Buckets every saved athlete directly by their PERSISTED groups field —
  // never recomputed live from grade/gender — so an athlete assigned to two
  // groups (e.g. transitioning between Middle School and High School)
  // intentionally appears in both sections, and the owner's manual
  // add/move/remove edits are exactly what's reflected here.
  const groupBuckets = useMemo(() => {
    const buckets: Record<CanonicalGroupId | "all-else", { email: string; parentName: string; athlete: ProfileKid; displayName: string; sortLastName: string }[]> = {
      junior: [], ms: [], "hs-girls": [], "jv-boys": [], "varsity-boys": [], "all-else": [],
    };
    for (const [email, profile] of Object.entries(profilesMap)) {
      for (const kid of profile.kids) {
        if (!kid.name || !kid.id || kid.hidden) continue;
        const { displayName, sortLastName } = groupsTabDisplayName(kid.name, profile.parentName);
        const row = { email, parentName: profile.parentName, athlete: kid, displayName, sortLastName };
        const groups = kid.groups || [];
        if (groups.length === 0) {
          buckets["all-else"].push(row);
          continue;
        }
        for (const g of groups) buckets[g]?.push(row);
      }
    }
    for (const key of Object.keys(buckets) as (CanonicalGroupId | "all-else")[]) {
      // Last name first (so siblings land next to each other), full display
      // name as a stable tiebreaker among same-last-name siblings.
      buckets[key].sort((a, b) => a.sortLastName.localeCompare(b.sortLastName) || a.displayName.localeCompare(b.displayName));
    }
    return buckets;
  }, [profilesMap]);

  async function setAthleteGroup(email: string, athleteId: string, groupId: CanonicalGroupId, action: "add" | "remove") {
    const actionKey = `${email}|${athleteId}|${groupId}`;
    setGroupActionPending(actionKey);
    try {
      const res = await fetch("/api/admin/athletes/group", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ email, athleteId, groupId, action }),
      });
      if (res.ok) {
        const data = await res.json();
        setProfilesMap((prev) => ({ ...prev, [email]: { ...prev[email], kids: data.kids } }));
      }
    } finally {
      setGroupActionPending(null);
    }
  }

  // Builds the recipient list for the chosen day. Sends nothing.
  async function previewGroupBlast() {
    if (!blastDate) return;
    setBlastBusy("preview");
    setBlastError(null);
    setBlastSent(null);
    setBlastPreview(null);
    setBlastRepeatOk(false);
    try {
      const res = await fetch("/api/admin/group-blast", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ date: blastDate }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not build the preview.");
      setBlastPreview(data);
    } catch (err) {
      setBlastError(err instanceof Error ? err.message : "Could not build the preview.");
    } finally {
      setBlastBusy(null);
    }
  }

  // The only path that actually texts anyone. Reachable only from a preview
  // that is already on screen, and the server recomputes the list again
  // before sending, so a family who booked in the meantime drops out.
  async function sendGroupBlast() {
    if (!blastDate || !blastPreview || blastPreview.recipients.length === 0) return;
    setBlastBusy("send");
    setBlastError(null);
    try {
      const res = await fetch("/api/admin/group-blast", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ date: blastDate, confirm: true }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Send failed.");
      setBlastSent({ sent: data.sent ?? 0, failed: (data.failed || []).length });
      setBlastPreview(null);
    } catch (err) {
      setBlastError(err instanceof Error ? err.message : "Send failed.");
    } finally {
      setBlastBusy(null);
    }
  }

  // Cosmetic-only: removes an athlete from the Groups tab's rendered list.
  // Does not touch their `groups` (still drives reminder emails) or
  // anything on the client's own account.
  async function hideAthleteFromGroupsTab(email: string, athleteId: string) {
    const actionKey = `hide|${email}|${athleteId}`;
    setGroupActionPending(actionKey);
    try {
      const res = await fetch("/api/admin/athletes/visibility", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ email, athleteId, hidden: true }),
      });
      if (res.ok) {
        const data = await res.json();
        setProfilesMap((prev) => ({ ...prev, [email]: { ...prev[email], kids: data.kids } }));
        if (expandedGroupAthlete === `${email}|${athleteId}`) setExpandedGroupAthlete(null);
      }
    } finally {
      setGroupActionPending(null);
    }
  }

  // Merges two saved-athlete entries within the same client that are
  // actually the same kid recorded under two different name spellings
  // across past bookings (e.g. "Remy" vs "Remy Trudeau") — unions their
  // groups, keeps keepId, deletes mergeId. Always an explicit two-athlete
  // choice, never automatic — a real athlete legitimately in two groups is
  // already just one entry and never needs this.
  async function mergeAthletes(email: string, keepId: string, mergeId: string) {
    const actionKey = `merge|${email}|${mergeId}`;
    setGroupActionPending(actionKey);
    try {
      const res = await fetch("/api/admin/athletes/merge", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ email, keepId, mergeId }),
      });
      if (res.ok) {
        const data = await res.json();
        setProfilesMap((prev) => ({ ...prev, [email]: { ...prev[email], kids: data.kids } }));
      }
    } finally {
      setGroupActionPending(null);
    }
  }

  // Fetched on demand when a client is clicked (see the effect above) —
  // already exact-email-filtered, payment_abandoned-excluded, and
  // date-descending sorted server-side. Every real registration has an
  // email (verified against live data — 0 of 429 rows lack one), so the
  // legacy "guest keyed by parent_name" case the old client-side filter
  // defensively handled is not reachable in practice.
  const clientRegistrations = clientDetailFor === selectedClient ? (clientDetailRegs ?? []) : [];

  // Apply type filter + search to a list
  // skipSearch: the Past tab's search is handled server-side (its `past`
  // source is already the search-matched result once a term is typed —
  // see the pastSearchRegs effect) — re-applying this client-side search
  // on top would be redundant at best and could disagree at the edges
  // with the server's own matching, so Past always passes true here.
  function applyFilters(list: Registration[], skipSearch = false) {
    return list.filter((r) => {
      if (typeFilter === "pickup") {
        if (!isPickup(r)) return false;
      } else if (typeFilter === "weekly") {
        if (r.type !== "weekly" || isPickup(r)) return false;
      } else if (typeFilter !== "all") {
        if (r.type !== typeFilter) return false;
      }
      if (!skipSearch && search.trim()) {
        // Whitespace-normalized name match (a stray double space in a saved
        // name shouldn't hide it from a normally-typed search) and
        // digits-only phone match (so searching "5551234567" finds a client
        // stored as "(555) 123-4567" and vice versa) — same normalization
        // classes already established elsewhere in this codebase for
        // exactly this reason.
        const q = search.trim().toLowerCase().replace(/\s+/g, " ");
        const qDigits = search.replace(/\D/g, "");
        const nameMatch = !!r.parent_name?.toLowerCase().replace(/\s+/g, " ").includes(q);
        const emailMatch = !!r.email?.toLowerCase().includes(q);
        const phoneMatch = !!qDigits && !!r.phone?.replace(/\D/g, "").includes(qDigits);
        if (!nameMatch && !emailMatch && !phoneMatch) return false;
      }
      return true;
    });
  }

  // Fetched from a dedicated aggregate-count endpoint (src/app/api/admin/stats)
  // instead of computed by .length-ing the full registrations dataset —
  // admin-only, same as the tiles themselves, and independent of whatever
  // subset of history is currently loaded for the active tab. Re-fetches
  // when the trainer-filter dropdown changes, preserving the same
  // "narrow the whole page (including these tiles) to one trainer" behavior
  // the old client-side version had.
  useEffect(() => {
    if (!token || authCtx?.role !== "admin") return;
    const params = trainerFilter !== "all" ? `?trainer=${encodeURIComponent(trainerFilter)}` : "";
    fetch(`/api/admin/stats${params}`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((data) => setStats(data))
      .catch(() => {});
  }, [token, authCtx, trainerFilter]);


  // Session-slot capacity from the live schedule sheet, keyed the same way
  // folders are — powers the "X signed up / Y" folder header.
  const weeklyCapacity = useMemo(() => buildWeeklyCapacityMap(scheduleData?.weeklySchedule || []), [scheduleData]);
  const campCapacity = useMemo(() => buildCampCapacityMap(scheduleData?.camps || []), [scheduleData]);
  const cardCtx: CardCtx = {
    canEdit, authCtx, expandedCardIds, toggleExpandedCard,
    addPlayerOpenId, addPlayerName, setAddPlayerName, submitAddPlayer, addPlayerSaving, setAddPlayerOpenId, addPlayerError, setAddPlayerError,
    setCancelNoRefund, setCancelRefundTo, setCancelAmountOverride, setCancelPrompt, cancelling, openReschedule, noShowConfirm, setNoShowConfirm, noShowing, markNoShow, deleteRegistration, deleting,
    weeklyCapacity, campCapacity, feeEvents,
    pairedTimes: seesPaired ? (pairedData?.pairs ?? null) : null,
  };

  if (loading) {
    return <div className="min-h-screen bg-brown-950 flex items-center justify-center"><p className="text-brown-400">Loading...</p></div>;
  }

  // Practices assigned to whoever is viewing (Artemios included, when he
  // assigns himself) — shown in Upcoming; every other practice stays in
  // the St. Paul's Practices tab only.
  const myName = authCtx?.role === "admin" ? OWNER_TRAINER_NAME : authCtx?.trainerName || null;
  const stpaulsNow = stpaulsNyNow();
  const shownStPauls = !myName || search.trim() || typeFilter !== "all" || (trainerFilter !== "all" && !trainerNamesMatch(trainerFilter, myName))
    ? []
    : myStPauls
      .filter((p) => trainerNamesMatch(p.assignedTrainer, myName))
      .filter((p) => p.date > stpaulsNow.date || (p.date === stpaulsNow.date && stpaulsToMinutes(p.start) > stpaulsNow.minutes))
      .sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));

  const displayedUpcoming = applyFilters(upcoming);
  const displayedPast = applyFilters(past, true);

  return (
    <div className="min-h-screen bg-brown-950 text-white flex flex-col w-full max-w-full">
      {/* Header */}
      <div className="border-b border-gray-200 bg-white px-4 sm:px-6 py-3 sm:py-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Link href="/" className="h-10 w-10 sm:h-14 sm:w-14 shrink-0 rounded-full bg-white border border-gray-100 overflow-hidden flex items-center justify-center hover:opacity-80 transition">
              <img src="/logo.png" alt="Mesa" className="h-10 w-10 sm:h-14 sm:w-14 object-contain scale-125" />
            </Link>
            <div className="min-w-0">
              <p className="font-[family-name:var(--font-oswald)] text-base sm:text-xl font-bold tracking-wide text-mesa-dark leading-tight">ADMIN</p>
              <p className="text-xs text-brown-500 leading-tight">Dashboard</p>
            </div>
          </div>
        </div>
      </div>
      {/* Mobile tab bar */}
      <div className="md:hidden border-b border-gray-200 bg-white px-4 flex items-center gap-1 overflow-x-auto">
        <Link href="/admin" className="shrink-0 px-3 py-2.5 text-sm font-semibold text-mesa-dark border-b-2 border-mesa-dark">Dashboard</Link>
        {authCtx?.role === "admin" && <Link href="/admin/payments" className="shrink-0 px-3 py-2.5 text-sm text-brown-400 border-b-2 border-transparent">Payments</Link>}
        <Link href="/admin/packages" className="shrink-0 px-3 py-2.5 text-sm text-brown-400 border-b-2 border-transparent">Packages</Link>
        {authCtx?.role === "admin" && <Link href="/admin/virtual-training" className="shrink-0 px-3 py-2.5 text-sm text-brown-400 border-b-2 border-transparent">Virtual Training</Link>}
        {authCtx?.role === "admin" && <Link href="/admin/virtual-training/drills" className="shrink-0 px-3 py-2.5 text-sm text-brown-400 border-b-2 border-transparent">Drills</Link>}
        <div className="ml-auto flex items-center gap-3 shrink-0 pl-2">
          <Link href="/" className="text-xs text-brown-400">← Site</Link>
        </div>
      </div>

      <div className="flex flex-1 min-w-0 w-full">
        {/* Sidebar — desktop only */}
        <aside className="hidden md:flex flex-col w-52 shrink-0 border-r border-brown-800 bg-brown-900/30 px-3 py-6 sticky top-0 h-screen">
          <nav className="flex-1 space-y-1">
            <Link href="/admin" className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-semibold bg-brown-800 text-white">
              Dashboard
            </Link>
            {authCtx?.role === "admin" && (
              <Link href="/admin/payments" className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-brown-400 hover:text-white hover:bg-brown-800 transition">
                Payments
              </Link>
            )}
            <Link href="/admin/packages" className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-brown-400 hover:text-white hover:bg-brown-800 transition">
              Packages
            </Link>
            {authCtx?.role === "admin" && (
              <>
                <Link href="/admin/virtual-training" className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-brown-400 hover:text-white hover:bg-brown-800 transition">
                  Virtual Training
                </Link>
                <Link href="/admin/virtual-training/drills" className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-brown-400 hover:text-white hover:bg-brown-800 transition">
                  Drills
                </Link>
              </>
            )}
          </nav>
          <div className="border-t border-brown-800 pt-4 mt-4 space-y-1">
            <Link href="/" className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-brown-400 hover:text-white hover:bg-brown-800 transition">
              ← Back to Site
            </Link>
            <button
              onClick={() => authClient.auth.signOut().then(() => router.push("/login"))}
              className="w-full text-left px-3 py-2 rounded-lg text-sm text-brown-400 hover:text-white hover:bg-brown-800 transition"
            >
              Sign Out
            </button>
          </div>
        </aside>

      <div className="flex-1 min-w-0 px-4 sm:px-6 py-8">
        {/* Stats — admin only */}
        {authCtx?.role === "admin" && (
          <div className="grid grid-cols-2 md:grid-cols-5 gap-4 mb-8">
            {[
              { label: "Total", value: stats?.total },
              { label: "Confirmed", value: stats?.confirmed },
              { label: "Cancelled", value: stats?.cancelled },
              { label: "Camp Bookings", value: stats?.camps },
              { label: "Group Bookings", value: stats?.groups },
            ].map((s) => (
              <div key={s.label} className="rounded-xl border border-brown-700 bg-brown-900/40 px-4 py-4 text-center">
                <p className="font-[family-name:var(--font-oswald)] text-3xl font-bold text-mesa-accent">{s.value ?? "—"}</p>
                <p className="text-xs text-brown-400 mt-1">{s.label}</p>
              </div>
            ))}
          </div>
        )}

        {/* Time Change Sync — auto-runs on load, button is manual re-run */}
        {tcResult && tcResult.changesFound.length > 0 && (
          <div className="mb-6 rounded-xl border border-green-800 bg-green-950/40 px-4 py-3 flex flex-wrap items-center gap-3">
            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold text-green-300">Time change detected and handled</p>
              <div className="text-xs text-green-400/80 mt-0.5 space-y-0.5">
                {tcResult.changesFound.map((c, i) => (
                  <p key={i}>{c.session}: {c.oldTime} → {c.newTime} — {c.count} registrant{c.count !== 1 ? "s" : ""} notified</p>
                ))}
              </div>
            </div>
            <span className="text-xs text-green-500 shrink-0">{tcResult.totalEmailsSent} email{tcResult.totalEmailsSent !== 1 ? "s" : ""}, {tcResult.totalSmsSent} SMS sent</span>
          </div>
        )}

        {/* Tabs */}
        <div className="flex flex-wrap gap-2 mb-6">
          {(authCtx?.role === "admin" ? (["upcoming", "schedule", "past", "calendar", "clients", "groups", "stpauls", "paired"] as const) : (authCtx?.role === "trainer" ? (["upcoming", "schedule", "past", "calendar", "stpauls", "paired"] as const) : (["upcoming", "schedule", "past", "calendar", "stpauls"] as const))).map((t) => (
            <button
              key={t}
              onClick={() => { setTab(t); setSelectedClient(null); }}
              className={`px-3 py-2 rounded-lg text-sm font-semibold capitalize transition ${tab === t ? "bg-mesa-accent text-white" : "bg-brown-900 text-brown-400 hover:text-white"}`}
            >
              {t === "upcoming" ? `Upcoming (${upcoming.length + shownStPauls.length})` : t === "schedule" ? "My Schedule" : t === "past" ? "Past" : t === "calendar" ? (
                <span className="flex items-center gap-1.5">
                  <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
                  Calendar
                </span>
              ) : t === "clients" ? "Clients" : t === "stpauls" ? (
                <>St. Paul&apos;s Practices{stpaulsPending > 0 && <span className="ml-1.5 rounded-full bg-amber-500 px-1.5 py-0.5 text-[10px] font-bold text-brown-950">{stpaulsPending} pending</span>}</>
              ) : t === "paired" ? (
                <>Paired Times{pairedClashes > 0 && <span className="ml-1.5 rounded-full bg-red-500 px-1.5 py-0.5 text-[10px] font-bold text-white">{pairedClashes} clash</span>}</>
              ) : "Groups"}
            </button>
          ))}
        </div>

        {/* Trainer filter — admin and elevated trainer accounts only; applies across Upcoming/Past/Calendar (admin also gets Clients, elevated trainer does not) */}
        {(authCtx?.role === "admin" || authCtx?.role === "elevated_trainer") && availableTrainers.length > 0 && tab !== "stpauls" && tab !== "paired" && (
          <div className="flex flex-wrap items-center gap-2 mb-6">
            <span className="text-xs uppercase tracking-wider text-brown-500">Trainer</span>
            <select
              value={trainerFilter}
              onChange={(e) => setTrainerFilter(e.target.value)}
              className="rounded-lg border border-brown-700 bg-brown-800/60 px-3 py-1.5 text-sm text-white focus:border-mesa-accent focus:outline-none"
            >
              <option value="all">All Trainers</option>
              {availableTrainers.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </div>
        )}

        {/* Filters — list tabs only */}
        {(tab === "upcoming" || tab === "past") && (
          <div className="flex flex-wrap gap-3 mb-6">
            <input
              type="text"
              placeholder="Search by name, email, or phone..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="rounded-lg border border-brown-700 bg-brown-800/60 px-4 py-2 text-sm text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none w-full sm:w-64"
            />
            <div className="flex flex-wrap gap-1">
              {["all", "weekly", "pickup", "camp", "private", "group-private"].map((t) => (
                <button key={t} onClick={() => setTypeFilter(t)} className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${typeFilter === t ? "bg-mesa-accent text-white" : "border border-brown-700 text-brown-400 hover:text-white"}`}>
                  {t === "all" ? "All Types" : TYPE_LABELS[t] || t}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* St. Paul's team practices — own table, never mixed into the tabs above */}
        {tab === "paired" && (authCtx?.role === "admin" || authCtx?.role === "trainer") && (
          <PairedTimesTab data={pairedData} error={pairedError} onRefresh={() => setPairedVersion((v) => v + 1)} showTrainerFilter={authCtx?.role === "admin"} />
        )}

        {tab === "stpauls" && token && (
          <StPaulsPracticesTab token={token} isAdmin={authCtx?.role === "admin"} onChanged={() => setStpaulsVersion((v) => v + 1)} />
        )}

        {/* Upcoming */}
        {tab === "upcoming" && (
          <>
            {(() => {
              const todayKey = todayKeyET();
              const todayLabel = new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "America/New_York" });
              const todaySessions = displayedUpcoming.filter(r => r.booked_date && parseDateKey(r.booked_date) === todayKey);
              const futureSessions = displayedUpcoming.filter(r => !r.booked_date || parseDateKey(r.booked_date) !== todayKey);
              // visibleRegistrations (unlike displayedUpcoming/upcoming) isn't cut
              // by "has this session's start time already passed" — the server's
              // ?view=upcoming query only bounds by date (today-or-later), so a
              // today-dated row whose time already passed is still in here. That
              // makes this the right source to tell "genuinely nothing was ever
              // scheduled today" apart from "today's sessions already happened."
              const hadSessionsToday = applyFilters(
                visibleRegistrations.filter(r => r.booked_date && parseDateKey(r.booked_date) === todayKey)
              ).length > 0;
              const openPractices = () => setTab("stpauls");
              const todayPractices = shownStPauls.filter((p) => p.date === todayKey);
              const futurePractices = shownStPauls.filter((p) => p.date !== todayKey);
              // Session date groups plus any date that only has a practice.
              const sessionGroups = groupByDate(futureSessions);
              const dayKeys = Array.from(new Set([
                ...sessionGroups.map((g) => (g.key === "__none__" ? "__none__" : parseDateKey(g.key) || g.key)),
                ...futurePractices.map((p) => p.date),
              ])).sort((a, b) => (a === "__none__" ? -1 : b === "__none__" ? 1 : a.localeCompare(b)));
              const total = displayedUpcoming.length + shownStPauls.length;
              return (
                <>
                  <p className="text-xs text-brown-500 mb-3">{total} session{total !== 1 ? "s" : ""}</p>
                  <div className="space-y-4">
                    <div>
                      <div className="text-xs font-semibold text-mesa-accent border-b border-brown-700 pb-1.5 mb-2">Today — {todayLabel}</div>
                      {todayPractices.map((p) => <StPaulsUpcomingCard key={p.id} p={p} onOpen={openPractices} />)}
                      {todaySessions.length === 0
                        ? todayPractices.length === 0 && <p className="text-xs text-brown-500 italic py-1">{hadSessionsToday ? "No more sessions scheduled for today." : "No sessions scheduled for today."}</p>
                        : <FolderAwareCardList list={todaySessions} ctx={cardCtx} />
                      }
                    </div>
                    {dayKeys.map((dayKey) => {
                      const sessions = sessionGroups.filter((g) => (g.key === "__none__" ? "__none__" : parseDateKey(g.key) || g.key) === dayKey).flatMap((g) => g.sessions);
                      const practices = futurePractices.filter((p) => p.date === dayKey);
                      return (
                        <div key={dayKey}>
                          <div className="text-xs font-semibold text-mesa-accent border-b border-brown-700 pb-1.5 mb-2">{dayKey === "__none__" ? "No Date" : formatDateHeader(dayKey)}</div>
                          {practices.map((p) => <StPaulsUpcomingCard key={p.id} p={p} onOpen={openPractices} />)}
                          {sessions.length > 0 && <FolderAwareCardList list={sessions} ctx={cardCtx} />}
                        </div>
                      );
                    })}
                  </div>
                </>
              );
            })()}
          </>
        )}

        {/* Schedule — what's actually assigned on the schedule sheet,
            regardless of whether anyone's booked it yet */}
        {tab === "schedule" && (
          <>
            {rosterLoading && rosterGroupSessions === null ? (
              <div className="rounded-xl border border-brown-700 bg-brown-900/40 px-4 py-8 text-center text-brown-500 text-sm">Loading…</div>
            ) : (() => {
              type RosterEntry =
                | ({ kind: "group" } & RosterGroupSession)
                | ({ kind: "private" } & RosterPrivateWindow);
              const groups = rosterGroupSessions || [];
              const privates = rosterPrivateWindows || [];
              const dayMap = new Map<string, { label: string; ms: number; entries: RosterEntry[] }>();
              const ensureDay = (date: string) => {
                if (!dayMap.has(date)) {
                  dayMap.set(date, { label: formatDateHeader(date), ms: new Date(date).getTime() || 0, entries: [] });
                }
                return dayMap.get(date)!;
              };
              groups.forEach((g) => ensureDay(g.date).entries.push({ kind: "group", ...g }));
              privates.forEach((p) => ensureDay(p.date).entries.push({ kind: "private", ...p }));
              const days = Array.from(dayMap.values()).sort((a, b) => a.ms - b.ms);
              days.forEach((day) => day.entries.sort((a, b) => timeMins(a.startTime) - timeMins(b.startTime)));
              const showTrainerLabel = trainerFilter === "all" && (authCtx?.role === "admin" || authCtx?.role === "elevated_trainer");

              if (days.length === 0) {
                return <div className="rounded-xl border border-brown-700 bg-brown-900/40 px-4 py-8 text-center text-brown-500 text-sm">Nothing scheduled.</div>;
              }

              return (
                <div className="space-y-4">
                  {days.map((day) => (
                    <div key={day.label}>
                      <div className="text-xs font-semibold text-mesa-accent border-b border-brown-700 pb-1.5 mb-2">{day.label}</div>
                      <div className="space-y-2">
                        {day.entries.map((entry, i) => entry.kind === "group" ? (
                          <div key={i} className="rounded-xl border-2 border-brown-600 bg-brown-900/40 shadow-lg shadow-black/30 px-4 py-3 flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                <span className="font-medium text-sm">{entry.group}</span>
                                <span className="rounded-full px-2 py-0.5 text-xs font-semibold bg-amber-400 text-blue-900">Group</span>
                              </div>
                              <div className="flex flex-wrap gap-x-3 mt-1 text-xs text-brown-500">
                                <span>{entry.startTime}–{entry.endTime}</span>
                                <span>{entry.location}</span>
                                {showTrainerLabel && <span className="text-mesa-accent">{entry.trainer}</span>}
                              </div>
                            </div>
                            <span className={`shrink-0 text-xs font-semibold rounded-full px-2 py-0.5 ${entry.enrolled === 0 ? "bg-brown-700 text-brown-300" : "bg-mesa-accent/20 text-mesa-accent"}`}>
                              {entry.enrolled}/{entry.maxSpots} signed up
                            </span>
                          </div>
                        ) : (
                          <div key={i} className="rounded-xl border-2 border-brown-600 bg-brown-900/40 shadow-lg shadow-black/30 px-4 py-3">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                              <span className="font-medium text-sm">Private Availability</span>
                              <span className="rounded-full px-2 py-0.5 text-xs font-semibold bg-teal-900/40 text-teal-400">Private</span>
                            </div>
                            <div className="flex flex-wrap gap-x-3 mt-1 text-xs text-brown-500">
                              <span>{entry.startTime}–{entry.endTime}</span>
                              <span>{entry.location}</span>
                              {showTrainerLabel && <span className="text-mesa-accent">{entry.trainer}</span>}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              );
            })()}
          </>
        )}

        {/* Past */}
        {tab === "past" && (
          <>
            {pastLoading && pastWindowRegs === null ? (
              <div className="rounded-xl border border-brown-700 bg-brown-900/40 px-4 py-8 text-center text-brown-500 text-sm">Loading…</div>
            ) : (
              <>
                <p className="text-xs text-brown-500 mb-3">
                  {displayedPast.length} session{displayedPast.length !== 1 ? "s" : ""}
                  {!search.trim() && !pastAllRegs && " (last 30 days)"}
                  {pastSearchLoading && " — searching…"}
                </p>
                <div className="space-y-4">
                  {displayedPast.length === 0 && <div className="rounded-xl border border-brown-700 bg-brown-900/40 px-4 py-8 text-center text-brown-500 text-sm">No past sessions.</div>}
                  {groupByDate(displayedPast).map(({ key, label, sessions }) => (
                    <div key={key}>
                      <div className="text-xs font-semibold text-mesa-accent border-b border-brown-700 pb-1.5 mb-2">{label}</div>
                      <FolderAwareCardList list={sessions} isPast ctx={cardCtx} />
                    </div>
                  ))}
                </div>
                {!search.trim() && !pastAllRegs && pastHasMore && (
                  <button
                    onClick={loadAllPast}
                    disabled={pastLoadingAll}
                    className="mt-4 w-full rounded-lg border border-brown-700 px-4 py-2.5 text-sm text-brown-300 hover:text-white hover:border-mesa-accent transition disabled:opacity-50"
                  >
                    {pastLoadingAll ? "Loading…" : "Load all past sessions"}
                  </button>
                )}
              </>
            )}
          </>
        )}

        {/* Calendar — all sessions combined */}
        {tab === "calendar" && (
          <div className="rounded-xl border border-brown-700 bg-brown-900/20 p-4">
            <CalendarView
              token={token}
              trainerFilter={trainerFilter}
              weeklyCapacity={weeklyCapacity}
              campCapacity={campCapacity}
              canEdit={canEdit}
              cancelRegistration={cancelRegistration}
            requestCancel={(r: Registration) => { setCancelNoRefund(false); setCancelRefundTo(null); setCancelAmountOverride(null); setCancelPrompt(r); }}
              markNoShow={markNoShow}
              openReschedule={openReschedule}
              deleteRegistration={deleteRegistration}
              cancelling={cancelling}
              noShowing={noShowing}
              noShowConfirm={noShowConfirm}
              setNoShowConfirm={setNoShowConfirm}
              deleting={deleting}
            />
          </div>
        )}

        {/* Clients */}
        {tab === "clients" && authCtx?.role === "admin" && !selectedClient && (
          <>
            <input
              type="text"
              placeholder="Search by parent or player first or last name..."
              value={clientSearch}
              onChange={(e) => setClientSearch(e.target.value)}
              className="mb-4 rounded-lg border border-brown-700 bg-brown-800/60 px-4 py-2 text-sm text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none w-full sm:w-80"
            />
            <div className="space-y-2">
              {clientsLoading && clientsList === null && (
                <p className="text-sm text-brown-500 py-4 text-center">Loading…</p>
              )}
              {!(clientsLoading && clientsList === null) && filteredClients.length === 0 && (
                <p className="text-sm text-brown-500 py-4 text-center">No clients found.</p>
              )}
              {filteredClients.map((c) => (
              <button
                key={c.email || c.name}
                onClick={() => { clientListScrollY.current = window.scrollY; setSelectedClient(c.email || c.name); }}
                className="w-full text-left rounded-xl border-2 border-brown-600 bg-brown-900/40 hover:bg-brown-800/60 px-4 py-3 transition shadow-lg shadow-black/30"
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-medium text-sm">{c.name}</div>
                    <div className="text-xs text-brown-400 mt-0.5">{c.kids}</div>
                    <div className="flex flex-col gap-0.5 mt-1 text-xs text-brown-500">
                      <span>{c.phone}</span>
                      <span className="truncate">{c.email}</span>
                    </div>
                  </div>
                  <div className="shrink-0 text-right space-y-1">
                    <div className="text-mesa-accent font-bold text-sm">{c.count}</div>
                    <div className="text-xs text-brown-500">session{c.count !== 1 ? "s" : ""}</div>
                    {c.athleteCount > 0 && (
                      <div className="text-xs text-brown-500">{c.athleteCount} athlete{c.athleteCount !== 1 ? "s" : ""}</div>
                    )}
                    {c.referralsTotal > 0 && (
                      <div className="rounded-full px-2 py-0.5 text-xs font-medium bg-purple-900/40 text-purple-300">
                        {c.referralsAvailable} avail / {c.referralsTotal} total ref{c.referralsTotal !== 1 ? "s" : ""}
                      </div>
                    )}
                    {c.videoConsent !== null && (
                      <div className={`rounded-full px-2 py-0.5 text-xs font-medium ${c.videoConsent ? "bg-green-900/40 text-green-400" : "bg-red-900/40 text-red-400"}`}>
                        {c.videoConsent ? "filming ✓" : "no filming"}
                      </div>
                    )}
                  </div>
                </div>
              </button>
              ))}
            </div>
          </>
        )}

        {/* Client detail */}
        {tab === "clients" && authCtx?.role === "admin" && selectedClient && (() => {
          const clientData = clients.find((c) => (c.email || c.name) === selectedClient);
          const profile = clientDetailFor === selectedClient ? clientDetailProfile : undefined;
          const kids: ProfileKid[] = profile?.kids?.length
            ? profile.kids
            : clientData && clientData.kids !== "—"
              ? clientData.kids.split(",").map((n) => ({ name: n.trim(), dob: "", grade: "" }))
              : [];
          const phone = profile?.phone || clientData?.phone || "";
          return (
            <>
              <button onClick={() => setSelectedClient(null)} className="text-sm text-mesa-accent hover:underline mb-4 inline-block">← All Clients</button>
              {clientData && (
                <div className="mb-4 rounded-xl border-2 border-brown-600 bg-brown-900/40 px-4 py-3 shadow-lg shadow-black/30">
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0">
                      <p className="font-semibold text-base text-white">{clientData.name}</p>
                      <div className="mt-1 text-sm text-brown-300 space-y-0.5">
                        <p className="break-all">{clientData.email || "—"}</p>
                        <p>{phone || "—"}</p>
                      </div>
                    </div>
                    {kids.length > 0 && (
                      <div className="min-w-0">
                        <p className="text-brown-500 uppercase tracking-wider text-[10px] mb-1">Players</p>
                        <div className="space-y-0.5">
                          {kids.map((k, i) => (
                            <div key={i} className="text-sm text-brown-200">
                              <p>
                                <span className="font-medium">{k.name}</span>
                                {k.dob && <span className="text-brown-400"> · DOB {k.dob}</span>}
                                {k.grade && <span className="text-brown-400"> · Grade {k.grade}</span>}
                                {k.gender && <span className="text-brown-400"> · {k.gender}</span>}
                              </p>
                              {k.groups && k.groups.length > 0 && (
                                <div className="flex flex-wrap gap-1 mt-0.5">
                                  {k.groups.map((g) => (
                                    <span key={g} className="rounded-full px-2 py-0.5 text-[10px] font-medium bg-mesa-accent/20 text-mesa-accent">
                                      {CANONICAL_GROUPS.find((cg) => cg.id === g)?.label || g}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
              {clientData && (
                <div className="mb-4 rounded-xl border-2 border-brown-600 bg-brown-900/40 px-4 py-3 flex items-center gap-6 shadow-lg shadow-black/30">
                  <div className="text-center">
                    <p className="text-mesa-accent font-bold text-xl leading-none">{clientData.count}</p>
                    <p className="text-xs text-brown-500 mt-1">session{clientData.count !== 1 ? "s" : ""}</p>
                  </div>
                  <div className="w-px h-8 bg-brown-700" />
                  <div className="text-center">
                    <p className="text-purple-300 font-bold text-xl leading-none">{clientData.referralsAvailable}</p>
                    <p className="text-xs text-brown-500 mt-1">credit{clientData.referralsAvailable !== 1 ? "s" : ""} available</p>
                  </div>
                  <div className="w-px h-8 bg-brown-700" />
                  <div className="text-center">
                    <p className="text-purple-400 font-bold text-xl leading-none">{clientData.referralsTotal}</p>
                    <p className="text-xs text-brown-500 mt-1">total referral{clientData.referralsTotal !== 1 ? "s" : ""} given</p>
                  </div>
                </div>
              )}
              <div className="space-y-3">
                {clientDetailLoading && clientDetailFor !== selectedClient ? (
                  <p className="text-brown-500 text-sm">Loading…</p>
                ) : (
                  <>
                    {clientRegistrations.map((r) => <RegCard key={r.id} r={r} isPast={sessionMs(r.booked_date, r.booked_start_time) < Date.now()} ctx={cardCtx} />)}
                    {clientRegistrations.length === 0 && <p className="text-brown-500 text-sm">No registrations found.</p>}
                  </>
                )}
              </div>
            </>
          );
        })()}

        {/* Groups */}
        {tab === "groups" && authCtx?.role === "admin" && !groupsLoaded && (
          <p className="text-sm text-brown-500 py-4 text-center">Loading…</p>
        )}
        {tab === "groups" && authCtx?.role === "admin" && groupsLoaded && (
          <div className="space-y-6">
            {/* Manual "spots open" text blast. Nothing here is scheduled —
                a text only goes out from the Send button inside a preview
                that is already on screen. */}
            <div className="rounded-xl border-2 border-brown-600 bg-brown-900/40 p-4 shadow-lg shadow-black/30">
              <h3 className="text-lg font-extrabold uppercase tracking-wide text-mesa-accent">
                Text “spots open” for a day
              </h3>
              <p className="mt-1 text-xs text-brown-400">
                For quiet days. Texts every opted-in parent whose kid is in a group running that
                day and who isn’t already booked into it. Nothing sends until you review the list.
              </p>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <input
                  id="blast-date"
                  type="date"
                  value={blastDate}
                  onChange={(e) => {
                    setBlastDate(e.target.value);
                    setBlastPreview(null);
                    setBlastSent(null);
                    setBlastError(null);
                    setBlastRepeatOk(false);
                  }}
                  className="rounded-lg border-2 border-brown-600 bg-brown-950 px-3 py-2 text-sm text-brown-100"
                />
                <button
                  type="button"
                  onClick={previewGroupBlast}
                  disabled={!blastDate || blastBusy !== null}
                  className="rounded-lg bg-mesa-accent px-4 py-2 text-sm font-bold uppercase tracking-wide text-brown-900 disabled:opacity-50"
                >
                  {blastBusy === "preview" ? "Checking…" : "Check who'd get it"}
                </button>
              </div>

              {blastError && <p className="mt-3 text-sm text-red-400">{blastError}</p>}

              {blastSent && (
                <p className="mt-3 text-sm font-semibold text-green-400">
                  Sent {blastSent.sent} text{blastSent.sent === 1 ? "" : "s"}.
                  {blastSent.failed > 0 && ` ${blastSent.failed} failed.`}
                </p>
              )}

              {blastPreview && (
                <div className="mt-4 space-y-3">
                  <p className="text-sm text-brown-200">
                    <strong className="text-mesa-accent">{blastPreview.dateLabel}</strong> —{" "}
                    {blastPreview.sessionsOnDate} session
                    {blastPreview.sessionsOnDate === 1 ? "" : "s"}
                    {blastPreview.groupsOnDate.length > 0 && ` (${blastPreview.groupsOnDate.join(", ")})`}
                  </p>

                  {blastPreview.previousSends.length > 0 && (
                    <p className="rounded-lg border border-yellow-600/60 bg-yellow-900/20 px-3 py-2 text-xs text-yellow-300">
                      Already texted for this date{" "}
                      {blastPreview.previousSends.length === 1 ? "once" : `${blastPreview.previousSends.length} times`}
                      {" "}({blastPreview.previousSends.map((p) => `${p.textsSent} on ${new Date(p.sentAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`).join("; ")}).
                      Sending again will text them a second time.
                      {!blastRepeatOk && (
                        <button
                          type="button"
                          onClick={() => setBlastRepeatOk(true)}
                          className="ml-2 rounded border border-yellow-500 px-2 py-1 text-[11px] font-bold uppercase tracking-wide text-yellow-200 hover:bg-yellow-900/40"
                        >
                          Text them again anyway
                        </button>
                      )}
                    </p>
                  )}

                  {blastPreview.recipients.length === 0 ? (
                    <p className="text-sm text-brown-400">
                      Nobody to text for this day
                      {blastPreview.skippedAlreadyBooked > 0 && " — everyone who matches is already booked in"}
                      {blastPreview.sessionsOnDate === 0 && " — no group sessions on the schedule"}.
                    </p>
                  ) : (
                    <>
                      <p className="text-sm font-semibold text-brown-100">
                        {blastPreview.recipients.length} parent
                        {blastPreview.recipients.length === 1 ? "" : "s"} would be texted
                        {blastPreview.skippedAlreadyBooked > 0 && ` · ${blastPreview.skippedAlreadyBooked} skipped (already booked)`}
                        {blastPreview.skippedNoConsent.length > 0 && ` · ${blastPreview.skippedNoConsent.length} skipped (no texts)`}
                      </p>

                      <div className="max-h-80 space-y-2 overflow-y-auto">
                        {blastPreview.recipients.map((r) => (
                          <div key={r.email} className="rounded-lg border border-brown-700 bg-brown-950/60 px-3 py-2">
                            <p className="text-xs font-bold text-mesa-accent">
                              {r.parentName || r.email}{" "}
                              <span className="font-normal text-brown-400">{r.phone}</span>
                            </p>
                            <pre className="mt-1 whitespace-pre-wrap font-sans text-xs leading-relaxed text-brown-200">
                              {r.message}
                            </pre>
                          </div>
                        ))}
                      </div>

                      {blastPreview.previousSends.length > 0 && !blastRepeatOk ? (
                        <p className="text-xs text-brown-400">
                          Confirm above to text this date again.
                        </p>
                      ) : (
                      <button
                        type="button"
                        onClick={sendGroupBlast}
                        disabled={blastBusy !== null}
                        className="rounded-lg bg-red-700 px-4 py-2 text-sm font-bold uppercase tracking-wide text-white disabled:opacity-50"
                      >
                        {blastBusy === "send"
                          ? "Sending…"
                          : `Confirm — send ${blastPreview.recipients.length} text${blastPreview.recipients.length === 1 ? "" : "s"}`}
                      </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

            {[...CANONICAL_GROUPS, { id: "all-else" as const, label: "All Else" }].map((g) => {
              const rows = groupBuckets[g.id];
              return (
                <div key={g.id}>
                  <h3 className="mb-3 rounded-lg bg-mesa-accent px-4 py-3 text-xl font-extrabold uppercase tracking-wide text-brown-900 shadow-lg shadow-black/30">
                    {g.label} <span className="text-base font-semibold normal-case text-brown-800">({rows.length})</span>
                  </h3>
                  {rows.length === 0 ? (
                    <p className="text-sm text-brown-500">No athletes.</p>
                  ) : (
                    <div className="space-y-2">
                      {rows.map(({ email, parentName, athlete, displayName }) => {
                        const rowKey = `${email}|${athlete.id}`;
                        const isExpanded = expandedGroupAthlete === rowKey;
                        const otherKids = (profilesMap[email]?.kids || []).filter((k) => k.id !== athlete.id);
                        const hidePending = groupActionPending === `hide|${email}|${athlete.id}`;
                        return (
                          <div key={rowKey} className="rounded-xl border-2 border-brown-600 bg-brown-900/40 px-4 py-3 shadow-lg shadow-black/30">
                            <div className="flex items-center justify-between gap-3">
                              <button
                                type="button"
                                onClick={() => setExpandedGroupAthlete(isExpanded ? null : rowKey)}
                                className="flex-1 min-w-0 text-left flex items-center justify-between gap-3"
                              >
                                <div className="min-w-0">
                                  <span className="font-medium text-sm text-white">{displayName}</span>
                                  <span className="text-brown-400 text-xs ml-2">
                                    {athlete.grade ? `Grade ${athlete.grade}` : ""}{athlete.grade && athlete.gender ? " · " : ""}{athlete.gender || ""}
                                  </span>
                                </div>
                                <span className="text-brown-500 text-xs shrink-0">{isExpanded ? "▲" : "▼"}</span>
                              </button>
                              <button
                                type="button"
                                disabled={hidePending || !athlete.id}
                                onClick={() => athlete.id && hideAthleteFromGroupsTab(email, athlete.id)}
                                title="Remove from this view (doesn't affect their account)"
                                className="shrink-0 text-brown-500 hover:text-red-400 text-lg leading-none disabled:opacity-50"
                              >
                                &times;
                              </button>
                            </div>
                            {isExpanded && (
                              <div className="mt-3 pt-3 border-t border-brown-700 space-y-3">
                                <div className="text-sm">
                                  <p className="text-white font-medium">{parentName || "—"}</p>
                                  <p className="text-brown-400 text-xs break-all">{email}</p>
                                </div>
                                {otherKids.length > 0 && (
                                  <div>
                                    <p className="text-brown-500 uppercase tracking-wider text-[10px] mb-1">
                                      Other Athletes <span className="normal-case text-brown-600">(same kid under a different spelling? merge them)</span>
                                    </p>
                                    <div className="space-y-1">
                                      {otherKids.map((k) => {
                                        const mergePending = groupActionPending === `merge|${email}|${k.id}`;
                                        const otherDisplayName = groupsTabDisplayName(k.name, parentName).displayName;
                                        return (
                                          <div key={k.id} className="flex items-center justify-between gap-2 text-xs text-brown-300">
                                            <span>{otherDisplayName}{k.grade ? ` · Grade ${k.grade}` : ""}{k.gender ? ` · ${k.gender}` : ""}</span>
                                            <button
                                              type="button"
                                              disabled={mergePending || !athlete.id || !k.id}
                                              onClick={() => athlete.id && k.id && mergeAthletes(email, athlete.id!, k.id!)}
                                              className="shrink-0 text-mesa-accent hover:text-yellow-300 disabled:opacity-50"
                                            >
                                              {mergePending ? "Merging..." : `Merge into ${displayName}`}
                                            </button>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </div>
                                )}
                                <div>
                                  <p className="text-brown-500 uppercase tracking-wider text-[10px] mb-1">Groups</p>
                                  <div className="flex flex-wrap gap-1.5">
                                    {CANONICAL_GROUPS.map((cg) => {
                                      const assigned = (athlete.groups || []).includes(cg.id);
                                      const actionKey = `${email}|${athlete.id}|${cg.id}`;
                                      const pending = groupActionPending === actionKey;
                                      return (
                                        <button
                                          key={cg.id}
                                          type="button"
                                          disabled={pending || !athlete.id}
                                          onClick={() => athlete.id && setAthleteGroup(email, athlete.id, cg.id, assigned ? "remove" : "add")}
                                          className={`rounded-full px-2.5 py-1 text-xs font-medium transition disabled:opacity-50 ${
                                            assigned ? "bg-mesa-accent text-white" : "bg-brown-800 text-brown-400 hover:text-white"
                                          }`}
                                        >
                                          {assigned ? "✓ " : "+ "}{cg.label}
                                        </button>
                                      );
                                    })}
                                  </div>
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

      </div>
      </div>

      {/* Admin reschedule modal */}
      {reschedulingId && (() => {
        const r = reschedulingReg;
        if (!r) return null;

        // For the confirm-step "To" label: converting clears the group in favor
        // of "Private Session" (or vice versa); weekly uses the group name as-is;
        // camp resolves the picked option key back to "Name — GradeGroup".
        const convertingToPrivate = r.type === "weekly" && rescheduleConvertToPrivate;
        const convertingToGroup = isPrivateTypeClient(r.type) && rescheduleConvertToGroup;
        const toGroupLabel = convertingToPrivate
          ? "Private Session"
          : convertingToGroup
            ? rescheduleForm.group
            : r.type === "weekly"
              ? rescheduleForm.group
              : r.type === "camp" && scheduleData
                ? campOptions(scheduleData.camps).find((o) => o.key === rescheduleForm.group)?.label
                : undefined;

        if (rescheduleStep === "confirm") {
          return (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4" onClick={() => closeReschedule()}>
              <div className="w-full max-w-sm rounded-xl bg-brown-900 border border-brown-700 p-5" onClick={(e) => e.stopPropagation()}>
                <h3 className="text-sm font-semibold text-white mb-1">Confirm Reschedule</h3>
                <p className="text-xs text-brown-400 mb-3">{r.parent_name} — {athleteNames(r.kids || "")}</p>
                <div className="rounded-lg border border-brown-700 bg-brown-950 p-3 space-y-2 text-xs">
                  <div>
                    <p className="text-brown-500 uppercase tracking-wider text-[10px] mb-0.5">From</p>
                    {r.booked_group && <p className="text-brown-300">{r.booked_group}</p>}
                    <p className="text-brown-300">{formatDate(r.booked_date)} · {r.booked_start_time}{r.booked_end_time ? `-${r.booked_end_time}` : ""}</p>
                    <p className="text-brown-400">{r.booked_location}</p>
                  </div>
                  <div className="border-t border-brown-800 pt-2">
                    <p className="text-brown-500 uppercase tracking-wider text-[10px] mb-0.5">To</p>
                    {toGroupLabel && <p className="text-white font-medium">{toGroupLabel}</p>}
                    <p className="text-white font-medium">{rescheduleForm.date} · {rescheduleForm.start}-{rescheduleForm.end}</p>
                    <p className="text-mesa-accent">{rescheduleForm.location}</p>
                  </div>
                </div>
                {(() => {
                  const targetIsPrivate = convertingToPrivate || (isPrivateTypeClient(r.type) && !convertingToGroup);
                  const targetIsWeekly = convertingToGroup || (r.type === "weekly" && !convertingToPrivate);
                  let newFull: number | undefined;
                  if (rescheduleKeepPriceUnchanged) {
                    // Mirrors the server: keepPriceUnchanged leaves newFullPrice
                    // undefined there too, which falls back to the existing
                    // price — shown here as an explicit "same as before" rather
                    // than silently previewing a recompute that won't happen.
                    newFull = r.session_price ?? undefined;
                  } else if (targetIsPrivate) {
                    const durationMins = Math.max(60, parseTimeToMinsClient(rescheduleForm.end) - parseTimeToMinsClient(rescheduleForm.start));
                    newFull = calcPrivatePricePreview(durationMins, r.total_participants || 1, getTrainerTier(rescheduleForm.trainer || r.booked_trainer));
                    // Mirrors the server: a trainer swap made from admin never
                    // raises the client's price (the lower of the two rates).
                    if (isPrivateTypeClient(r.type) && (rescheduleForm.trainer || r.booked_trainer) !== r.booked_trainer) {
                      newFull = Math.min(newFull, calcPrivatePricePreview(durationMins, r.total_participants || 1, getTrainerTier(r.booked_trainer)));
                    }
                  } else if (targetIsWeekly && typeof rescheduleForm.price === "number") {
                    newFull = Math.round(rescheduleForm.price * (r.total_participants || 1));
                  }
                  if (newFull === undefined) {
                    return <p className="text-[11px] text-brown-500 mt-2">Price isn&apos;t auto-tracked for camps — adjust manually if needed.</p>;
                  }

                  // A package session isn't paid per session, so the delta
                  // below doesn't apply to it. Mirrors the server: it stays
                  // covered (any trainer) within the package's dates (its
                  // calendar month, or its 30 days), and only a move past them
                  // charges the regular price — unless "Keep the same price"
                  // is ticked, which keeps it in the package regardless.
                  if (r.package_id) {
                    const oldKey = parseDateKey(r.booked_date || ""), newKey = parseDateKey(rescheduleForm.date);
                    const sameMonth = r.package_first_day && r.package_last_day
                      ? !!newKey && newKey >= r.package_first_day && newKey <= r.package_last_day
                      : !!oldKey && !!newKey && oldKey.slice(0, 7) === newKey.slice(0, 7);
                    const covered = rescheduleKeepPriceUnchanged || (targetIsPrivate && (r.total_participants || 1) <= 3 && sameMonth);
                    return (
                      <div className="rounded-lg border border-brown-700 bg-brown-950 p-3 mt-2 text-xs">
                        <p className="text-brown-500 uppercase tracking-wider text-[10px] mb-1">Price</p>
                        {covered ? (
                          <p className="text-green-400 font-medium">Still covered by their package — no charge.</p>
                        ) : (
                          <p className="text-orange-400 font-medium">
                            Leaves the package{!sameMonth ? (r.package_last_day ? ` (past its last day, ${new Date(r.package_last_day + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" })})` : " (different month)") : ""} — their card on file will be charged ${newFull} plus the card fee. Tick &quot;Keep the same price&quot; to keep it in the package.
                          </p>
                        )}
                        <p className="text-brown-500 mt-1">A late reschedule you choose to charge still forfeits the original session from the package.</p>
                      </div>
                    );
                  }

                  const showCreditCheckbox = !!r.used_referral_credit && targetIsPrivate;
                  // Discounts only apply to private sessions — moving away from
                  // private always drops it, regardless of the checkbox.
                  const newIsFreePreview = !targetIsPrivate ? false : (showCreditCheckbox ? rescheduleKeepCredit : !!r.is_free);

                  const appliedCredit = r.applied_account_credit || 0;
                  const oldAmount = Math.max(0, effectiveAmountPreview(r.session_price ?? 0, !!r.is_free, isPrivateTypeClient(r.type), !!r.used_referral_credit) - appliedCredit);
                  const newAmount = Math.max(0, effectiveAmountPreview(newFull, newIsFreePreview, targetIsPrivate, !!r.used_referral_credit) - appliedCredit);
                  const delta = newAmount - oldAmount;

                  return (
                    <>
                      <div className="rounded-lg border border-brown-700 bg-brown-950 p-3 mt-2 text-xs">
                        <p className="text-brown-500 uppercase tracking-wider text-[10px] mb-1">Price</p>
                        <p className="text-brown-300">${oldAmount} → <span className="text-white font-medium">${newAmount}</span></p>
                        {delta !== 0 ? (
                          <p className={`mt-1 font-medium ${delta > 0 ? "text-orange-400" : "text-green-400"}`}>
                            {delta > 0 ? `$${delta} owed` : `$${-delta} credited for next booking`}
                          </p>
                        ) : (
                          <p className="text-brown-500 mt-1">No price change.</p>
                        )}
                      </div>
                      {showCreditCheckbox && !rescheduleKeepCredit && (
                        <p className="text-[11px] text-amber-400 mt-1">1 referral credit will be refunded to their account.</p>
                      )}
                    </>
                  );
                })()}
                {rescheduleError && <p className="text-xs text-red-400 mt-2">{rescheduleError}</p>}
                <label className="flex items-center gap-2 mt-3 text-xs text-brown-300">
                  <input
                    type="checkbox"
                    checked={rescheduleSuppressNotification}
                    onChange={(e) => setRescheduleSuppressNotification(e.target.checked)}
                    className="rounded border-brown-600 accent-mesa-accent h-3.5 w-3.5"
                  />
                  Don&apos;t notify the client (internal relabel only — date/time/trainer unchanged)
                </label>
                <label className="flex items-center gap-2 mt-2 text-xs text-brown-300">
                  <input
                    type="checkbox"
                    checked={rescheduleKeepPriceUnchanged}
                    onChange={(e) => setRescheduleKeepPriceUnchanged(e.target.checked)}
                    className="rounded border-brown-600 accent-mesa-accent h-3.5 w-3.5"
                  />
                  Keep the same price (nothing charged or credited; a package session stays in its package, even past its last day)
                </label>
                <p className="text-[11px] text-brown-500 mt-2">
                  {rescheduleKeepPriceUnchanged
                    ? "Price will NOT change and nothing is charged or credited — this registration keeps exactly what it already has. Swapping the trainer from here never charges the client more either way."
                    : rescheduleSuppressNotification
                    ? "The client will NOT be emailed or texted about this change."
                    : "If the current session is within 24 hours, you’ll be asked whether to waive or charge the late fee. The client will get an email/text about the change."}
                </p>
                <div className="flex gap-3 mt-4">
                  <button onClick={() => submitReschedule()} disabled={rescheduleSaving} className="flex-1 rounded-lg bg-mesa-accent text-white text-sm font-semibold py-2 disabled:opacity-50">
                    {rescheduleSaving ? "Sending..." : "Confirm & Send"}
                  </button>
                  <button onClick={() => setRescheduleStep("edit")} disabled={rescheduleSaving} className="rounded-lg border border-brown-700 text-brown-300 text-sm px-4 py-2 disabled:opacity-50">
                    Back
                  </button>
                </div>
                <button onClick={() => closeReschedule()} disabled={rescheduleSaving} className="mt-2 w-full text-center text-xs text-brown-500 hover:text-brown-300 transition disabled:opacity-50">
                  Cancel
                </button>
              </div>
            </div>
          );
        }

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4" onClick={() => closeReschedule()}>
            <div className="w-full max-w-sm rounded-xl bg-brown-900 border border-brown-700 p-5" onClick={(e) => e.stopPropagation()}>
              <h3 className="text-sm font-semibold text-white mb-1">Reschedule Session</h3>
              <p className="text-xs text-brown-400 mb-3">{r.parent_name} — {athleteNames(r.kids || "")}</p>
              {r.type === "weekly" && (
                <div className="flex rounded-lg border border-brown-700 overflow-hidden mb-3 text-xs font-medium">
                  <button
                    onClick={() => { setRescheduleConvertToPrivate(false); setRescheduleForm({ group: "", date: "", start: "", end: "", location: "", trainer: "" }); }}
                    className={`flex-1 py-1.5 transition ${!rescheduleConvertToPrivate ? "bg-mesa-accent text-white" : "bg-brown-950 text-brown-400 hover:text-white"}`}
                  >
                    Group Session
                  </button>
                  <button
                    onClick={() => { setRescheduleConvertToPrivate(true); setRescheduleForm({ group: "", date: "", start: "", end: "", location: "", trainer: "" }); }}
                    className={`flex-1 py-1.5 transition ${rescheduleConvertToPrivate ? "bg-mesa-accent text-white" : "bg-brown-950 text-brown-400 hover:text-white"}`}
                  >
                    Convert to Private
                  </button>
                </div>
              )}
              {isPrivateTypeClient(r.type) && (
                <div className="flex rounded-lg border border-brown-700 overflow-hidden mb-3 text-xs font-medium">
                  <button
                    onClick={() => { setRescheduleConvertToGroup(false); setRescheduleForm({ group: "", date: r.booked_date || "", start: r.booked_start_time || "", end: r.booked_end_time || "", location: r.booked_location || "", trainer: r.booked_trainer || "" }); }}
                    className={`flex-1 py-1.5 transition ${!rescheduleConvertToGroup ? "bg-mesa-accent text-white" : "bg-brown-950 text-brown-400 hover:text-white"}`}
                  >
                    Private Session
                  </button>
                  <button
                    onClick={() => { setRescheduleConvertToGroup(true); setRescheduleForm({ group: "", date: "", start: "", end: "", location: "", trainer: "" }); }}
                    className={`flex-1 py-1.5 transition ${rescheduleConvertToGroup ? "bg-mesa-accent text-white" : "bg-brown-950 text-brown-400 hover:text-white"}`}
                  >
                    Convert to Group
                  </button>
                </div>
              )}
              <div className="space-y-2">
                {!scheduleData ? (
                  <p className="text-xs text-brown-500">Loading available sessions…</p>
                ) : (scheduleData.weeklySchedule.length === 0 && scheduleData.camps.length === 0 && scheduleData.privateSlots.length === 0) ? (
                  renderManualRescheduleFields(rescheduleForm, setRescheduleForm)
                ) : r.type === "weekly" && rescheduleConvertToPrivate ? (
                  renderPrivateRescheduleFields(scheduleData.privateSlots, rescheduleForm, setRescheduleForm)
                ) : r.type === "weekly" ? (
                  renderWeeklyRescheduleFields(scheduleData.weeklySchedule, rescheduleForm, setRescheduleForm)
                ) : r.type === "camp" ? (
                  renderCampRescheduleFields(scheduleData.camps, rescheduleForm, setRescheduleForm)
                ) : isPrivateTypeClient(r.type) && rescheduleConvertToGroup ? (
                  renderWeeklyRescheduleFields(scheduleData.weeklySchedule, rescheduleForm, setRescheduleForm)
                ) : (
                  // Preserve the original booking's own duration (e.g. a 90
                  // or 120-min session) rather than defaulting to 60 — the
                  // time picker only offers starts that leave at least that
                  // much room in the window.
                  renderPrivateRescheduleFields(
                    scheduleData.privateSlots,
                    rescheduleForm,
                    setRescheduleForm,
                    Math.max(60, parseTimeToMinsClient(r.booked_end_time || "") - parseTimeToMinsClient(r.booked_start_time || ""))
                  )
                )}
              </div>
              {rescheduleConvertToPrivate && (
                <p className="text-[11px] text-amber-400 mt-2">Price will be recalculated for a private session based on duration and player count.</p>
              )}
              {isPrivateTypeClient(r.type) && rescheduleConvertToGroup && (
                <p className="text-[11px] text-amber-400 mt-2">Price will be recalculated using the new group&apos;s rate.</p>
              )}
              {!!r.used_referral_credit && ((r.type === "weekly" && rescheduleConvertToPrivate) || (isPrivateTypeClient(r.type) && !rescheduleConvertToGroup)) && (
                <label className="flex items-start gap-2 mt-2 text-xs text-brown-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={rescheduleKeepCredit}
                    onChange={(e) => setRescheduleKeepCredit(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>{`Apply the same referral credit used on the original booking ($${REFERRAL_CREDIT_SESSION_PRICE} flat)`}</span>
                </label>
              )}
              {rescheduleError && <p className="text-xs text-red-400 mt-2">{rescheduleError}</p>}
              <p className="text-[11px] text-brown-500 mt-3">If the current session is within 24 hours, you&apos;ll be asked whether to waive or charge the late fee. If the new session costs more, the difference (or the fee remainder) is charged automatically to the card on file. The client will get an email/text about the change.</p>
              <div className="flex gap-3 mt-4">
                <button onClick={reviewReschedule} disabled={!scheduleData} className="flex-1 rounded-lg bg-mesa-accent text-white text-sm font-semibold py-2 disabled:opacity-50">
                  Review Change
                </button>
                <button onClick={() => closeReschedule()} className="rounded-lg border border-brown-700 text-brown-300 text-sm px-4 py-2">
                  Cancel
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {cancelPrompt && (() => {
        const r = cancelPrompt;
        const paidVia = r.paid_via ?? (r.is_paid ? "manual" : "none");
        const paid = r.was_paid ?? !!r.is_paid;
        const paidLabel = {
          card: "Paid by card",
          package: "Covered by their package",
          credit: "Paid with account credit",
          manual: "Marked paid",
          none: "Nothing paid",
        }[paidVia];
        const fromPackage = paidVia === "package";
        const dest = cancelRefundTo ?? (fromPackage ? "package" : "original");
        const pv = cancelPreview;
        const overrideNum = cancelAmountOverride === null ? null : parseFloat(cancelAmountOverride);
        const overrideValid = overrideNum != null && isFinite(overrideNum) && overrideNum >= 0
          && (!pv || overrideNum <= pv.maxRefundAmount);
        const amount = overrideValid ? overrideNum! : (pv?.onTimeAmount ?? 0);

        // The plain-English bottom line: exactly which money moves where, in
        // dollars, for the destination currently selected.
        let outcome: string | null = null;
        if (cancelNoRefund) {
          outcome = "Nothing moves — no card refund, no account credit, no package slot returned.";
        } else if (!pv) {
          outcome = null; // still loading
        } else if (pv.previewUnavailable) {
          outcome = "This is a full-camp booking — the amount is worked out across every day of the camp when you cancel.";
        } else {
          const parts: string[] = [];
          if (dest === "package") {
            parts.push("the session goes back to their package");
          } else {
            const toCard = dest === "original" && pv.hasOriginalCard ? amount : 0;
            const toCredit = amount - toCard;
            if (toCard > 0) parts.push(`${usd(toCard)} back to their card`);
            if (toCredit > 0) parts.push(`${usd(toCredit)} as account credit`);
          }
          if (pv.appliedCreditReturned > 0) {
            parts.push(`${usd(pv.appliedCreditReturned)} account credit returned`);
          }
          if (pv.referralCreditReturned) parts.push("their referral credit returned");
          outcome = parts.length > 0
            ? `${parts.join(", plus ")}.`
            : "Nothing to move on this booking.";
        }

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4" onClick={() => setCancelPrompt(null)}>
            <div className="w-full max-w-sm rounded-xl bg-brown-900 border border-brown-700 p-5" onClick={(e) => e.stopPropagation()}>
              <h3 className="text-sm font-semibold text-white mb-1">Cancel this session?</h3>
              <p className="text-xs text-brown-400 mb-3">{r.parent_name} — {athleteNames(r.kids || "")}</p>
              <div className="rounded-lg border border-brown-700 bg-brown-950 p-3 text-xs space-y-1">
                {r.booked_group && <p className="text-brown-300">{r.booked_group}</p>}
                <p className="text-white font-medium">{formatDate(r.booked_date)} · {r.booked_start_time}{r.booked_end_time ? `-${r.booked_end_time}` : ""}</p>
                {r.booked_location && <p className="text-brown-400">{r.booked_location}</p>}
                {/* Always shown, including "Nothing on record" — when a booking
                    was definitely paid for but this says otherwise, the row
                    itself is missing its payment reference, and that's worth
                    seeing here rather than silently becoming "no refund". */}
                <p className={paid ? "text-brown-400" : "text-amber-400"}>
                  Payment on record: {paid ? paidLabel : "nothing on record"}
                </p>
              </div>

              <label className="flex items-start gap-2 mt-4 text-xs text-brown-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={cancelNoRefund}
                  onChange={(e) => setCancelNoRefund(e.target.checked)}
                  className="mt-0.5 accent-mesa-accent"
                />
                <span>
                  <span className="font-semibold text-white">No refund</span>
                  <span className="block text-brown-400">
                    Cancels the session and moves no money — no refund to their card, no account credit,
                    no package slot returned. Use this when the money was already sorted out somewhere else.
                  </span>
                </span>
              </label>

              {!cancelNoRefund && paid && (
                <div className="mt-3 rounded-lg border border-brown-700 bg-brown-950 p-3">
                  <p className="text-[11px] uppercase tracking-wide text-brown-500">Refund as</p>
                  {[
                    ...(fromPackage ? [{ v: "package" as const, label: "Session back to their package", hint: "No money moves — the session returns to their package to rebook." }] : []),
                    {
                      v: "original" as const,
                      label: "Refund the original payment method",
                      hint: !pv
                        ? "Back to whatever paid for it."
                        : pv.hasOriginalCard
                          ? `${usd(amount)} back to their card.`
                          : `No card on file for this booking, so this lands as ${usd(amount)} account credit.`,
                    },
                    {
                      v: "credit" as const,
                      label: "Account credit only",
                      hint: pv ? `${usd(amount)} on file for a future booking.` : "Kept on file for a future booking.",
                    },
                  ].map((opt) => (
                    <label key={opt.v} className="flex items-start gap-2 mt-2 text-xs text-brown-200 cursor-pointer">
                      <input
                        type="radio"
                        name="cancelRefundTo"
                        checked={(cancelRefundTo ?? (fromPackage ? "package" : "original")) === opt.v}
                        onChange={() => setCancelRefundTo(opt.v)}
                        className="mt-0.5 accent-mesa-accent"
                      />
                      <span>
                        <span className="font-semibold text-white">{opt.label}</span>
                        <span className="block text-brown-400">{opt.hint}</span>
                      </span>
                    </label>
                  ))}
                </div>
              )}

              <div className="mt-3 rounded-lg bg-brown-950 border border-brown-700 p-3">
                <p className="text-[11px] uppercase tracking-wide text-brown-500">What happens</p>
                <p className="text-xs text-white mt-1">
                  {outcome ?? "Working out the amounts…"}
                </p>
                {!cancelNoRefund && pv && !pv.previewUnavailable && (
                  <div className="mt-2 pt-2 border-t border-brown-800">
                    {cancelAmountOverride === null ? (
                      <button
                        onClick={() => setCancelAmountOverride(pv.onTimeAmount.toFixed(2))}
                        className="text-[11px] text-mesa-accent hover:underline"
                      >
                        Refund a different amount
                      </button>
                    ) : (
                      <div>
                        <label className="flex items-center gap-2 text-xs text-brown-200">
                          <span>Refund</span>
                          <span className="text-brown-400">$</span>
                          <input
                            id="cancel-amount-override"
                            type="number"
                            min="0"
                            step="0.01"
                            max={pv.maxRefundAmount}
                            value={cancelAmountOverride}
                            onChange={(e) => setCancelAmountOverride(e.target.value)}
                            className="w-24 rounded border border-brown-700 bg-brown-900 px-2 py-1 text-white"
                          />
                          <button
                            onClick={() => setCancelAmountOverride(null)}
                            className="text-[11px] text-brown-400 hover:text-brown-200 underline"
                          >
                            use {usd(pv.onTimeAmount)}
                          </button>
                        </label>
                        {!overrideValid ? (
                          <p className="text-[11px] text-red-400 mt-1">
                            Enter an amount between $0 and {usd(pv.maxRefundAmount)} — what this booking actually cost.
                          </p>
                        ) : (
                          <p className="text-[11px] text-brown-500 mt-1">
                            Overriding the amount leaves their other sessions priced as they are — the
                            bundle isn&apos;t re-priced.
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}
                {!cancelNoRefund && pv && !pv.previewUnavailable && pv.isLate && (
                  <p className="text-[11px] text-amber-400 mt-2">
                    Within 24 hours — you&apos;ll be asked about the late fee first. Charge it and
                    {pv.lateAmount > 0
                      ? ` $${pv.lateAmount.toFixed(2)} goes to account credit instead, with $${pv.lateFeeKept.toFixed(2)} kept as the fee.`
                      : ` the fee takes the full amount — nothing is refunded or credited.`}
                  </p>
                )}
                {pv?.paidViaBatch && (
                  <p className="text-[11px] text-brown-400 mt-2">
                    This session was rescheduled at some point, so the card charge is recorded on the
                    original booking rather than this one. The refund goes to that same card.
                  </p>
                )}
                {cancelNoRefund && (
                  <p className="text-[11px] text-brown-500 mt-2">
                    They&apos;ll get a cancellation email and text saying the payment was handled separately.
                  </p>
                )}
              </div>

              <div className="flex gap-3 mt-4">
                <button
                  onClick={() => {
                    const noRefund = cancelNoRefund;
                    const refundTo = cancelRefundTo;
                    const custom = overrideValid ? overrideNum : null;
                    setCancelPrompt(null);
                    cancelRegistration(r.id, undefined, r, noRefund, refundTo, custom);
                  }}
                  disabled={cancelAmountOverride !== null && !overrideValid}
                  className={`flex-1 rounded-lg text-white text-sm font-semibold py-2 disabled:opacity-50 ${cancelNoRefund ? "bg-red-700" : "bg-mesa-accent"}`}
                >
                  {cancelNoRefund ? "Cancel — no refund" : "Cancel session"}
                </button>
                <button onClick={() => setCancelPrompt(null)} className="rounded-lg border border-brown-700 text-brown-300 text-sm px-4 py-2">
                  Back
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
