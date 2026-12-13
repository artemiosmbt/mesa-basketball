"use client";

import { useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import Image from "next/image";
import { authClient, ADMIN_EMAIL } from "@/lib/auth";
import LandingNav from "@/app/LandingNav";
import { goToCheckout, watchForCheckoutReturn } from "@/lib/checkout-return";
import { REFERRAL_PROGRAM_ENABLED, REFERRAL_CREDIT_REDEMPTION_ENABLED, NEW_CLIENT_DISCOUNT_ENABLED, ARTEMIOS_PACKAGES_AVAILABLE } from "@/lib/feature-flags";
import { getTrainerBioSlug, getTrainerTier, normalizeTrainerTier, formatTrainerForDisplay, athleteTriggersCoachZNcaaNotice, COACH_Z_NCAA_NOTICE_MESSAGE, trainerNamesMatch, OWNER_TRAINER_NAME, ALL_TRAINER_NAMES, sortTrainerNames, type TrainerTier } from "@/lib/trainers";
import { calcServiceFee, serviceFeeLabel, serviceFeeItemName, isPercentServiceFee, SERVICE_FEE_PERCENT_TEXT, packagePrice, PRIVATE_RATE_BY_TIER, GROUP_PRIVATE_RATE_BY_TIER, calcPrivatePrice as getPrivatePrice, REFERRAL_CREDIT_SESSION_PRICE, packageCoversTrainerTier } from "@/lib/pricing";
import { PACKAGE_DAYS, formatYmdLong, rollingWindowFromPurchase, sessionDateYmd } from "@/lib/package-window";
import { ALL_GRADES, normalizedAthleteName } from "@/lib/athletes";
import { getSessionGender } from "@/lib/group-matching";
import { isEarlyBirdActive, earlyBirdEndsLabel, isFullCampOnly, fullCampPrice, priceNumber } from "@/lib/camp-pricing";

const SUBSTITUTE_TRAINER_LABEL = "Any Available Trainer";

function sameTrainerSet(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((t, i) => t === b[i]);
}

const LOCATION_LINKS: Record<string, { name: string; url: string }> = {
  "St. Pauls": { name: "St. Paul's Cathedral", url: "https://share.google/kgiqMxAj2iAFEAGI6" },
  "St. Paul's": { name: "St. Paul's Cathedral", url: "https://share.google/kgiqMxAj2iAFEAGI6" },
  "St. Paul's Cathedral": { name: "St. Paul's Cathedral", url: "https://share.google/kgiqMxAj2iAFEAGI6" },
  "Cherry Valley": { name: "Cherry Valley Sports", url: "https://share.google/YKRoCTFuLP33bpSUZ" },
  "Cherry Valley Sports": { name: "Cherry Valley Sports", url: "https://share.google/YKRoCTFuLP33bpSUZ" },
  "Holy Resurrection": { name: "Holy Resurrection Brookville", url: "https://www.google.com/search?q=holy+resurrection+brookville" },
  "Holy Resurrection Brookville": { name: "Holy Resurrection Brookville", url: "https://www.google.com/search?q=holy+resurrection+brookville" },
  "Diamond Charter": { name: "Diamond Charter School", url: "https://www.google.com/maps/search/?api=1&query=Diamond+Charter+School+12+Westminster+Rd+West+Hempstead+NY+11552" },
  "Diamond Charter School": { name: "Diamond Charter School", url: "https://www.google.com/maps/search/?api=1&query=Diamond+Charter+School+12+Westminster+Rd+West+Hempstead+NY+11552" },
};

// Balance/package lookups must prove identity via the caller's own session —
// the server rejects a bare ?email= now, so every such fetch needs this header.
async function authedJsonFetch(path: string): Promise<Record<string, unknown>> {
  const { data: { session } } = await authClient.auth.getSession();
  const headers: HeadersInit = session ? { Authorization: `Bearer ${session.access_token}` } : {};
  const res = await fetch(path, { headers });
  return res.json();
}

// Same auth attachment as above, but for POST bodies (registration/package
// submission) — the server now verifies this session's own email before
// ever letting a request spend that email's account credit, so any submit
// that sets applyAccountCredit must carry this header or credit silently
// never applies, even for its rightful owner.
async function authedPostHeaders(): Promise<HeadersInit> {
  const { data: { session } } = await authClient.auth.getSession();
  return {
    "Content-Type": "application/json",
    ...(session ? { Authorization: `Bearer ${session.access_token}` } : {}),
  };
}

// The server always resolves the balance to the SESSION's own email,
// ignoring the ?email= query param entirely (that's the point — it can't be
// trusted to prove ownership). So if a logged-in user types a DIFFERENT
// email into the booking form (booking for a friend/relative under another
// parent's account), fetching would silently preview the LOGGED-IN user's
// own balance under the typed email's banner — a real person's credit could
// look available here but never actually apply to this booking. Callers
// should skip the fetch entirely unless the typed email matches the
// session's own email (or there's no session at all, e.g. a guest checkout).
async function sessionEmailMatches(typedEmailLower: string): Promise<boolean> {
  const { data: { session } } = await authClient.auth.getSession();
  const sessionEmail = session?.user?.email?.toLowerCase().trim();
  return !sessionEmail || sessionEmail === typedEmailLower;
}

function parseDateForDisplay(dateStr: string): Date {
  // ISO format (YYYY-MM-DD) needs T12:00:00 appended to avoid UTC midnight off-by-one
  // All other formats (e.g. "April 25, 2026", "4/25/2026") parse fine with a space suffix
  return /^\d{4}-\d{2}-\d{2}$/.test(dateStr)
    ? new Date(dateStr + "T12:00:00")
    : new Date(dateStr + " 12:00:00");
}

// Day-of-week for a sheet date string, safe from anywhere in the world.
// parseDateForDisplay anchors at LOCAL noon (see above), so reading it back
// with the LOCAL .getDay() (not .getUTCDay()) never crosses a midnight
// boundary. new Date(dateStr).getUTCDay() — the pattern this replaces —
// parses non-ISO strings ("August 16, 2026") at LOCAL midnight and then
// reads the UTC day back, silently rolling to the previous day for anyone
// in a timezone ahead of UTC (confirmed from Athens: a real Sunday session
// was showing as Saturday).
function dayOfWeekFor(dateStr: string): number {
  return parseDateForDisplay(dateStr).getDay();
}

function fmtPrice(price: string): string {
  const trimmed = price.trim();
  return trimmed.startsWith("$") ? trimmed : `$${trimmed}`;
}

function fmtDate(dateStr: string): string {
  return parseDateForDisplay(dateStr).toLocaleDateString("en-US", {
    weekday: "long", month: "long", day: "numeric", year: "numeric",
  });
}

function fmtDateShort(dateStr: string): string {
  return parseDateForDisplay(dateStr).toLocaleDateString("en-US", {
    weekday: "short", month: "short", day: "numeric", year: "numeric",
  });
}

function campDayRange(campDays: string[]): string | null {
  if (campDays.length === 0) return null;
  const first = parseDateForDisplay(campDays[0]).toLocaleDateString("en-US", { weekday: "long" });
  if (campDays.length === 1) return first;
  const last = parseDateForDisplay(campDays[campDays.length - 1]).toLocaleDateString("en-US", { weekday: "long" });
  return first === last ? first : `${first}-${last}`;
}

function injectDayIntoDetails(details: string, bookedDate?: string | null): string {
  if (!bookedDate) return details;
  // ISO format (YYYY-MM-DD) — used in supabase-stored session details
  const isoMatch = details.match(/\d{4}-\d{2}-\d{2}/);
  if (isoMatch) return details.replace(isoMatch[0], fmtDate(bookedDate));
  // Non-ISO (e.g. "April 25, 2026") — direct replace of the raw date string
  if (details.includes(bookedDate)) return details.replace(bookedDate, fmtDate(bookedDate));
  return details;
}

function FitTitle({ text, className, maxSize = 20, minSize = 13 }: { text: string; className?: string; maxSize?: number; minSize?: number }) {
  const ref = useRef<HTMLHeadingElement>(null);
  const [fontSize, setFontSize] = useState(maxSize);

  useLayoutEffect(() => {
    const el = ref.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;

    function fit() {
      let size = maxSize;
      el!.style.fontSize = `${size}px`;
      while (size > minSize && el!.scrollWidth > parent!.clientWidth) {
        size -= 1;
        el!.style.fontSize = `${size}px`;
      }
      setFontSize(size);
    }
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(parent);
    return () => ro.disconnect();
  }, [text, maxSize, minSize]);

  return (
    <h3 ref={ref} className={className} style={{ whiteSpace: "nowrap", fontSize }}>
      {text}
    </h3>
  );
}

function LocationLink({ location, className }: { location: string; className?: string }) {
  const link = LOCATION_LINKS[location];
  if (link) {
    return (
      <a href={link.url} target="_blank" rel="noopener noreferrer" className={`underline hover:text-mesa-accent ${className || ""}`}>
        {link.name}
      </a>
    );
  }
  return <span className={className}>{location}</span>;
}

// Only renders once the trainer has a bio section on /about — see
// TRAINER_BIO_SLUGS. stopPropagation keeps a click from also toggling the
// checkbox when this sits inside a session-row <label>.
function TrainerBioLink({ trainer }: { trainer: string }) {
  const slug = getTrainerBioSlug(trainer);
  if (!slug) return null;
  return (
    <a
      href={`/about#${slug}`}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
      className="ml-1 underline hover:text-mesa-accent"
    >
      Show Bio
    </a>
  );
}

interface WeeklySession {
  group: string;
  date: string;
  startTime: string;
  endTime: string;
  location: string;
  maxSpots: number;
  price: number;
  trainer?: string;
}

interface Camp {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  time: string;
  location: string;
  maxSpots: number;
  currentEnrolled: number;
  price: string;
  description: string;
  gradeGroup: string;
  earlyBirdPrice: string;
  dropInPrice: string;
  campDays: string[];
  earlyBirdDeadline: string;
}

function splitName(full: string): { first: string; last: string } {
  const parts = full.trim().split(/\s+/);
  if (parts.length <= 1) return { first: parts[0] || "", last: "" };
  return { first: parts.slice(0, -1).join(" "), last: parts[parts.length - 1] };
}

function normalizeDob(dob: string): string {
  const iso = dob.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[2]}/${iso[3]}/${iso[1]}`;
  return dob;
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
    <div className="flex items-center w-full rounded-lg border border-mesa-accent/40 bg-brown-800 text-sm text-white focus-within:border-mesa-accent pl-3">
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

// December camps get the winter look (card and registration form).
function isFestiveCamp(camp: Camp | undefined): boolean {
  return !!camp && parseDateForDisplay(camp.campDays[0] || camp.startDate).getMonth() === 11;
}

// Falling snowflakes on December camp cards — fixed values so server and
// browser render the same thing.
const FESTIVE_FLAKES = [
  { left: 1.3, size: 1.1, opacity: 0.69, duration: 9.3, delay: -7.6 },
  { left: 6.0, size: 1.9, opacity: 0.57, duration: 12.6, delay: -0.5 },
  { left: 13.0, size: 0.9, opacity: 0.63, duration: 12.9, delay: -0.8 },
  { left: 19.2, size: 1.1, opacity: 0.77, duration: 13.1, delay: -0.8 },
  { left: 24.9, size: 0.9, opacity: 0.89, duration: 9.3, delay: -8.0 },
  { left: 29.4, size: 1.1, opacity: 0.74, duration: 13.0, delay: -7.3 },
  { left: 36.6, size: 0.9, opacity: 0.75, duration: 13.5, delay: -5.0 },
  { left: 41.7, size: 0.9, opacity: 0.75, duration: 13.3, delay: -6.6 },
  { left: 47.3, size: 1.3, opacity: 0.71, duration: 15.5, delay: -5.6 },
  { left: 51.8, size: 1.1, opacity: 0.79, duration: 10.7, delay: -6.1 },
  { left: 58.6, size: 1.3, opacity: 0.81, duration: 11.0, delay: -10.8 },
  { left: 62.6, size: 1.6, opacity: 0.61, duration: 11.4, delay: -10.6 },
  { left: 69.5, size: 2.2, opacity: 0.58, duration: 12.9, delay: -10.2 },
  { left: 76.7, size: 1.3, opacity: 0.79, duration: 13.2, delay: -7.7 },
  { left: 80.9, size: 0.9, opacity: 0.88, duration: 12.3, delay: -8.2 },
  { left: 84.9, size: 2.2, opacity: 0.66, duration: 13.0, delay: -8.9 },
  { left: 92.1, size: 2.2, opacity: 0.69, duration: 13.7, delay: -0.3 },
  { left: 97.8, size: 1.1, opacity: 0.76, duration: 12.5, delay: -2.7 },
];

// Dollars saved by registering early bird, or 0.
function earlyBirdSavings(camp: Camp): number {
  const regular = priceNumber(camp.price) || 0;
  const early = priceNumber(camp.earlyBirdPrice) || 0;
  return regular > early && early > 0 ? regular - early : 0;
}

function calcCampPrice(daysSelected: number, totalDays: number, camp: Camp, kidCount: number = 1): string {
  if (daysSelected === 0) return "";
  const count = Math.max(1, kidCount);
  const fullBaseStr = fullCampPrice(camp);
  const fullBase = (priceNumber(fullBaseStr) || 0) * count;
  if (daysSelected === totalDays) {
    return count === 1 ? fullBaseStr : `$${fullBase}`;
  }
  const perDay = priceNumber(camp.dropInPrice) || 100;
  const dropInTotal = perDay * daysSelected * count;
  return `$${Math.min(dropInTotal, fullBase)}`;
}

interface PrivateSlot {
  id: string;
  date: string;
  startTime: string;
  endTime: string;
  location: string;
  available: boolean;
  trainer: string;
}

type BookingType = "weekly" | "camp" | "private" | "group-private";

// All session times are Eastern Time. This returns the current clock in ET so
// visitors in other timezones (e.g. Greece) see the same sessions as someone in New York.
function nowET() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", hour12: false,
  }).formatToParts(now);
  const get = (t: string) => parseInt(parts.find(p => p.type === t)?.value ?? "0");
  const hour = get("hour") % 24; // hour12:false can return 24 at midnight on some browsers
  return { year: get("year"), month: get("month"), day: get("day"), totalMins: hour * 60 + get("minute") };
}

// Parse "4:00 PM" → minutes since midnight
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

// Parse a camp time range like "8-10am", "12-2pm", "8:00 AM - 10:00 AM" → start minutes since midnight
function parseCampStartMins(campTime: string): number {
  // Split on hyphen(s) with optional surrounding spaces
  const parts = campTime.split(/\s*-\s*/);
  const startRaw = parts[0]?.trim() ?? campTime;
  const endRaw = parts[parts.length - 1]?.trim() ?? "";

  // Try existing parseTime first (handles "8:00 AM" format)
  const fromExisting = parseTime(startRaw);
  if (fromExisting > 0) return fromExisting;

  // Infer AM/PM: look for it on start first, then fall back to end token
  const periodOf = (s: string) => s.match(/\b(am|pm)\b/i)?.[1]?.toLowerCase();
  const period = periodOf(startRaw) ?? periodOf(endRaw);

  const numMatch = startRaw.match(/^(\d+)(?::(\d+))?/);
  if (!numMatch) return 0;

  let h = parseInt(numMatch[1]);
  const m = numMatch[2] ? parseInt(numMatch[2]) : 0;

  if (period === "pm" && h !== 12) h += 12;
  else if (period === "am" && h === 12) h = 0;
  else if (!period && h < 8) h += 12; // bare "1", "2" etc. are afternoon for camps

  return h * 60 + m;
}

// Minutes since midnight → "4:30 PM"
function formatTimeFromMins(mins: number): string {
  const h24 = Math.floor(mins / 60);
  const m = mins % 60;
  const period = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 === 0 ? 12 : h24 > 12 ? h24 - 12 : h24;
  return `${h12}:${m.toString().padStart(2, "0")} ${period}`;
}

function formatPrice(amount: number): string {
  return amount % 1 === 0 ? `$${amount}` : `$${amount.toFixed(2)}`;
}

// Groups weekly sessions by their own `group` name and prices each group
// using ONE shared volume-discount tier (10% at 4+, 15% at 8+) based on the
// TOTAL number of sessions across the whole selection — a selection can span
// more than one group at once (e.g. siblings booked into different groups at
// the same time, or a group skills session plus its cross-sold companion
// pickup slot), and the combined batch should qualify for the discount just
// like one big group booking would. Mirrors the server's per-batch count in
// src/app/api/register/route.ts (totalSessionCount) so the preview matches
// what's actually charged.
function calcWeeklyGroupBreakdown(sessions: { group: string; price: number }[], kidCount: number) {
  // Sums each session's OWN price rather than assuming every session in a
  // group shares one flat rate — the sheet stores a price per row, so the
  // same group can legitimately differ across dates (a holiday rate, a
  // one-off adjustment). The server already prices each row independently
  // this same way; this just keeps the client-side estimate matching it
  // instead of quietly diverging whenever prices aren't uniform.
  const byGroup = new Map<string, { count: number; totalBasePrice: number }>();
  for (const s of sessions) {
    const existing = byGroup.get(s.group);
    if (existing) { existing.count++; existing.totalBasePrice += s.price; }
    else byGroup.set(s.group, { count: 1, totalBasePrice: s.price });
  }
  const totalSessionCount = sessions.length;
  const discountPct = totalSessionCount >= 8 ? 0.15 : totalSessionCount >= 4 ? 0.10 : 0;
  const items: { group: string; count: number; unitPrice: number; subtotal: number; savings: number }[] = [];
  for (const [group, { count, totalBasePrice }] of byGroup) {
    const subtotal = Math.round(totalBasePrice * (1 - discountPct) * kidCount * 100) / 100;
    const fullSubtotal = Math.round(totalBasePrice * kidCount * 100) / 100;
    const unitPrice = Math.round((totalBasePrice / count) * (1 - discountPct) * 100) / 100;
    items.push({ group, count, unitPrice, subtotal, savings: Math.round((fullSubtotal - subtotal) * 100) / 100 });
  }
  const total = Math.round(items.reduce((sum, it) => sum + it.subtotal, 0) * 100) / 100;
  const savings = Math.round(items.reduce((sum, it) => sum + it.savings, 0) * 100) / 100;
  return { items, total, savings };
}

interface SelectedGroupSession {
  date: string;
  startTime: string;
  endTime: string;
  location: string;
  group: string;
  maxSpots: number;
  price: number;
  trainer?: string;
}

interface BookingModal {
  open: boolean;
  type: BookingType;
  sessionIndex: number;
  sessionDetails: string;
  bookedDate?: string;
  bookedStartTime?: string;
  bookedEndTime?: string;
  bookedLocation?: string;
  bookedTrainer?: string;
  selectedDuration?: number;
  windowTotalMins?: number;
  remainingAfterSelection?: number;
  // Weekly multi-session
  selectedGroupSessions?: SelectedGroupSession[];
  weeklyTotalPrice?: number;
  weeklySavings?: number;
}

// Combo sessions — a single trainer covering two groups at once on a day
// with only one trainer working (e.g. "JV & Varsity Boys") — never get their
// own card. Instead the same session object is filed under BOTH member
// groups' cards, so it renders as an ordinary row in each. Its `s.group`
// field stays the literal combo text either way, so capacity/enrollment
// (keyed off s.group, see getEnrollmentCount/getGroupSessionKey) is one
// shared pool no matter which card it's viewed or booked from.
const COMBO_GROUPS: Record<string, string[]> = {
  "jv & varsity boys": ["JV Boys", "Varsity Boys"],
};

// A combo session's `s.group` stays the literal raw text ("JV & Varsity
// Boys") no matter which member card it was booked from (see COMBO_GROUPS
// above), so anywhere that raw text would otherwise leak into booking-facing
// copy (the registration modal, itemized session lists), show the specific
// card the parent actually clicked into instead — falling back to the raw
// group for any session that isn't a combo.
function displayGroupLabel(rawGroup: string, activeCardGroup: string): string {
  const comboMembers = COMBO_GROUPS[rawGroup.trim().toLowerCase()];
  if (comboMembers && comboMembers.includes(activeCardGroup)) return activeCardGroup;
  return rawGroup;
}

// Group weekly sessions by group name
function groupByGroup(sessions: WeeklySession[]) {
  const groups: Record<string, WeeklySession[]> = {};
  sessions.forEach((s) => {
    const comboMembers = COMBO_GROUPS[s.group.trim().toLowerCase()];
    const targets = comboMembers || [s.group];
    for (const key of targets) {
      if (!groups[key]) groups[key] = [];
      groups[key].push(s);
    }
  });
  return groups;
}

// Merge slots on the same day/location into available windows. Trainers are
// NOT part of the grouping key — two trainers offering the same date/
// location/time render as ONE card with a trainer choice on it, rather than
// splitting into separate cards (less confusing for the client, since both
// really are "the same slot"). Each window instead carries the full set of
// trainers available for its exact time range; a client picks one via a
// dropdown when booking.
interface TimeWindow {
  date: string;
  location: string;
  trainers: string[]; // sorted: owner first (if present), then alphabetical
  startMins: number;
  endMins: number;
  startLabel: string;
  endLabel: string;
}

interface TrainerSegment {
  start: number;
  end: number;
  trainers: string[];
}

function segmentsToWindows(date: string, location: string, segments: TrainerSegment[]): TimeWindow[] {
  // Merge consecutive segments that share the exact same trainer set into
  // one continuous window, same as the old "merge consecutive slots" rule —
  // just keyed on trainer SET equality instead of a single trainer name.
  const windows: TimeWindow[] = [];
  let cur: TrainerSegment | null = null;
  for (const seg of segments) {
    if (cur !== null && cur.end === seg.start && sameTrainerSet(cur.trainers, seg.trainers)) {
      cur = { start: cur.start, end: seg.end, trainers: cur.trainers };
    } else {
      if (cur !== null) {
        const closed: TrainerSegment = cur;
        windows.push({ date, location, trainers: closed.trainers, startMins: closed.start, endMins: closed.end, startLabel: formatTimeFromMins(closed.start), endLabel: formatTimeFromMins(closed.end) });
      }
      cur = { start: seg.start, end: seg.end, trainers: seg.trainers };
    }
  }
  if (cur !== null) {
    const closed: TrainerSegment = cur;
    windows.push({ date, location, trainers: closed.trainers, startMins: closed.start, endMins: closed.end, startLabel: formatTimeFromMins(closed.start), endLabel: formatTimeFromMins(closed.end) });
  }
  return windows;
}

function buildTimeWindows(slots: PrivateSlot[]): TimeWindow[] {
  // Group by date + location only now.
  const groups: Record<string, PrivateSlot[]> = {};
  slots.forEach((s) => {
    const key = `${s.date}|${s.location}`;
    if (!groups[key]) groups[key] = [];
    groups[key].push(s);
  });

  const windows: TimeWindow[] = [];
  Object.values(groups).forEach((group) => {
    const [date, location] = [group[0].date, group[0].location];
    // Every distinct start/end minute mark across every trainer's slots —
    // the elementary intervals between consecutive marks are exactly the
    // ranges where the set of available trainers can't change mid-range.
    const bounds = new Set<number>();
    group.forEach((s) => {
      bounds.add(parseTime(s.startTime));
      bounds.add(parseTime(s.endTime));
    });
    const sortedBounds = Array.from(bounds).sort((a, b) => a - b);

    const segments: TrainerSegment[] = [];
    for (let i = 0; i < sortedBounds.length - 1; i++) {
      const segStart = sortedBounds[i];
      const segEnd = sortedBounds[i + 1];
      // "TBD" is a real, selectable option here — it means the client is
      // open to whichever trainer ends up covering the session, not that
      // the slot is unbookable. Displayed as "Any Available Trainer" (see
      // formatTrainerForDisplay) rather than the bare letters "TBD".
      const trainersHere = sortTrainerNames(Array.from(new Set(
        group
          .filter((s) => parseTime(s.startTime) <= segStart && parseTime(s.endTime) >= segEnd)
          .map((s) => s.trainer)
      )));
      if (trainersHere.length > 0) segments.push({ start: segStart, end: segEnd, trainers: trainersHere });
    }
    windows.push(...segmentsToWindows(date, location, segments));
  });

  return windows;
}

// Removes already-booked trainers from a window's set for whatever
// sub-range they're actually booked in — splitting the window into pieces
// with different remaining trainer sets where needed, and dropping a piece
// entirely once no trainer is left available for it.
// Deliberately NOT filtered by location: a trainer can only be in one place
// at a time, so a booking at any location blocks that trainer's other
// locations for the same overlapping time too.
function subtractBookingsFromWindow(
  w: TimeWindow,
  bookedSlots: { date: string; startTime: string; endTime: string; location: string; trainer: string }[]
): TimeWindow[] {
  // Trainer compared via trainerNamesMatch, not exact string equality — see
  // trainers.ts for why (hand-typed sheet cell casing/whitespace drift must
  // never make this miss a real conflict for the same trainer).
  const relevant = bookedSlots.filter(
    (b) =>
      b.date === w.date &&
      w.trainers.some((t) => trainerNamesMatch(t, b.trainer)) &&
      parseTime(b.startTime) < w.endMins &&
      parseTime(b.endTime) > w.startMins
  );
  if (relevant.length === 0) return [w];

  const bounds = new Set<number>([w.startMins, w.endMins]);
  relevant.forEach((b) => {
    bounds.add(Math.max(w.startMins, parseTime(b.startTime)));
    bounds.add(Math.min(w.endMins, parseTime(b.endTime)));
  });
  const sortedBounds = Array.from(bounds).sort((a, b) => a - b);

  const segments: TrainerSegment[] = [];
  for (let i = 0; i < sortedBounds.length - 1; i++) {
    const segStart = sortedBounds[i];
    const segEnd = sortedBounds[i + 1];
    const bookedTrainersHere = relevant
      .filter((b) => parseTime(b.startTime) <= segStart && parseTime(b.endTime) >= segEnd)
      .map((b) => b.trainer);
    const remaining = w.trainers.filter((t) => !bookedTrainersHere.some((bt) => trainerNamesMatch(t, bt)));
    if (remaining.length > 0) segments.push({ start: segStart, end: segEnd, trainers: remaining });
  }
  return segmentsToWindows(w.date, w.location, segments);
}

// Generate 15-min increment start times within a window
function getStartOptions(window: TimeWindow, minDuration: number, minStart?: number): number[] {
  const options: number[] = [];
  // Latest possible start = window end minus minimum duration
  const latestStart = window.endMins - minDuration;
  const effectiveStart = minStart !== undefined
    ? Math.max(window.startMins, Math.ceil(minStart / 15) * 15)
    : window.startMins;
  for (let t = effectiveStart; t <= latestStart; t += 15) {
    options.push(t);
  }
  return options;
}

// Generate duration options given a start time and window end
// Fixed options: 1 hr, 1 hr 15 min, 1 hr 30 min, 2 hr (capped at 120 min)
function getDurationOptions(startMins: number, windowEnd: number): number[] {
  const maxDuration = Math.min(windowEnd - startMins, 120);
  return [60, 75, 90, 120].filter((d) => d <= maxDuration);
}

function formatDuration(mins: number): string {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (m === 0) return `${h} hr`;
  return `${h} hr ${m} min`;
}

// Upsell: extra time at 50% off when window has ≤120 min and user picks 60 min
function getUpsellOptions(
  selectedDuration: number,
  windowTotalMins: number,
  remainingAfterSelection: number,
  trainerTier: TrainerTier
): { extraMins: number; savings: number }[] {
  if (selectedDuration > 60) return []; // only upsell on base 60 min
  if (remainingAfterSelection < 15 || remainingAfterSelection > 30) return []; // only show when 15-30 min left in window
  const options: { extraMins: number; savings: number }[] = [];
  for (const extra of [15, 30]) {
    if (extra <= remainingAfterSelection) {
      const fullPrice = getPrivatePrice(extra, 1, trainerTier);
      options.push({ extraMins: extra, savings: fullPrice / 2 });
    }
  }
  return options;
}

function MiniCalendar({
  month,
  onMonthChange,
  highlightedDates,
  selectedDate,
  onSelectDate,
}: {
  month: Date;
  onMonthChange: (d: Date) => void;
  highlightedDates: Set<string>;
  selectedDate: string | null;
  onSelectDate: (d: string | null) => void;
}) {
  const year = month.getUTCFullYear();
  const mon = month.getUTCMonth();
  const firstDay = new Date(Date.UTC(year, mon, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, mon + 1, 0)).getUTCDate();
  const today = new Date();
  const todayUTC = new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()));
  const cells: (number | null)[] = [];
  for (let i = 0; i < firstDay; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);

  return (
    <div className="rounded-lg border border-brown-700 bg-brown-900/40 p-4 w-72">
      <div className="flex items-center justify-between mb-3">
        <button onClick={() => onMonthChange(new Date(Date.UTC(year, mon - 1, 1)))} className="text-brown-400 hover:text-white px-2 text-lg leading-none">‹</button>
        <span className="text-sm font-semibold">{month.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })}</span>
        <button onClick={() => onMonthChange(new Date(Date.UTC(year, mon + 1, 1)))} className="text-brown-400 hover:text-white px-2 text-lg leading-none">›</button>
      </div>
      <div className="grid grid-cols-7 text-center mb-2">
        {["Su","Mo","Tu","We","Th","Fr","Sa"].map((d) => (
          <span key={d} className="text-xs text-brown-500 font-medium">{d}</span>
        ))}
      </div>
      <div className="grid grid-cols-7 text-center gap-y-1">
        {cells.map((day, i) => {
          if (!day) return <span key={i} />;
          const cellDate = new Date(Date.UTC(year, mon, day));
          const dateStr = cellDate.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
          const hasSlot = highlightedDates.has(dateStr);
          const isSelected = selectedDate === dateStr;
          const isPast = cellDate < todayUTC;
          return (
            <button
              key={i}
              disabled={!hasSlot}
              onClick={() => onSelectDate(isSelected ? null : dateStr)}
              className={`text-xs rounded-full w-8 h-8 mx-auto flex items-center justify-center transition ${
                isSelected ? "bg-mesa-accent text-white font-bold" :
                hasSlot ? "bg-brown-700 text-white hover:bg-brown-600 font-medium cursor-pointer" :
                isPast ? "text-brown-800 cursor-default" :
                "text-brown-700 cursor-default"
              }`}
            >
              {day}
            </button>
          );
        })}
      </div>
      {selectedDate && (
        <button onClick={() => onSelectDate(null)} className="mt-2 w-full text-xs text-brown-500 hover:text-brown-400">
          Clear date
        </button>
      )}
    </div>
  );
}

// ── Add to Calendar helpers ──────────────────────────────────────────────────

type CalSession = { date: string; startTime: string; endTime: string; location: string; title: string };

function calDateStr(dateStr: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return dateStr.replace(/-/g, "");
  const withYear = /\d{4}/.test(dateStr) ? dateStr : `${dateStr}, ${new Date().getFullYear()}`;
  const d = new Date(withYear);
  if (!isNaN(d.getTime())) {
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  }
  return "";
}

function calTimeStr(timeStr: string): string {
  if (!timeStr) return "000000";
  const m = timeStr.match(/(\d+)(?::(\d+))?\s*(am|pm)?/i);
  if (!m) return "000000";
  let h = parseInt(m[1]);
  const min = parseInt(m[2] || "0");
  const period = (m[3] || "").toLowerCase();
  if (period === "pm" && h !== 12) h += 12;
  if (period === "am" && h === 12) h = 0;
  return `${String(h).padStart(2, "0")}${String(min).padStart(2, "0")}00`;
}

function buildGoogleCalUrl(s: CalSession): string {
  const d = calDateStr(s.date);
  const start = calTimeStr(s.startTime);
  const end = calTimeStr(s.endTime);
  return `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(s.title)}&dates=${d}T${start}/${d}T${end}&ctz=America%2FNew_York&location=${encodeURIComponent(s.location)}&details=${encodeURIComponent("Mesa Basketball Training")}`;
}

function downloadICS(sessions: CalSession[]) {
  const events = sessions.map((s, i) => {
    const d = calDateStr(s.date);
    const start = calTimeStr(s.startTime);
    const end = calTimeStr(s.endTime);
    return [
      "BEGIN:VEVENT",
      `UID:mesa-${d}-${start}-${i}@mesabasketballtraining.com`,
      `DTSTART;TZID=America/New_York:${d}T${start}`,
      `DTEND;TZID=America/New_York:${d}T${end}`,
      `SUMMARY:${s.title}`,
      `LOCATION:${s.location}`,
      "DESCRIPTION:Mesa Basketball Training",
      "END:VEVENT",
    ].join("\r\n");
  }).join("\r\n");
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Mesa Basketball Training//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", events, "END:VCALENDAR"].join("\r\n");
  const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "mesa-basketball.ics";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// ─────────────────────────────────────────────────────────────────────────────

export default function Home() {
  const [schedule, setSchedule] = useState<WeeklySession[]>([]);
  const [camps, setCamps] = useState<Camp[]>([]);
  const [privateSlots, setPrivateSlots] = useState<PrivateSlot[]>([]);
  const [bookedSlots, setBookedSlots] = useState<
    { date: string; startTime: string; endTime: string; location: string; trainer: string }[]
  >([]);
  const [groupEnrollment, setGroupEnrollment] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Camp day selection state
  const [campSelectedDays, setCampSelectedDays] = useState<Set<string>>(new Set());

  // Group session selection state: key = "group|date|startTime"
  const [selectedGroupKeys, setSelectedGroupKeys] = useState<Set<string>>(new Set());
  const [activeGroup, setActiveGroup] = useState<string>("");
  const [groupDayFilter, setGroupDayFilter] = useState<Set<number>>(new Set());

  // Per-window booking state: windowIndex → { start, duration, trainer }
  const [windowSelections, setWindowSelections] = useState<
    Record<number, { start: number; duration: number; trainer: string }>
  >({});

  const [modal, setModal] = useState<BookingModal>({
    open: false,
    type: "weekly",
    sessionIndex: 0,
    sessionDetails: "",
  });

  // Form state
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const parentName = [firstName.trim(), lastName.trim()].filter(Boolean).join(" ");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [smsConsent, setSmsConsent] = useState(false);
  const [isReturningClient, setIsReturningClient] = useState(false);
  const [kids, setKids] = useState<{ id?: string; name: string; firstName?: string; lastName?: string; dob: string; grade: string; gender: string }[]>([{ name: "", firstName: "", lastName: "", dob: "", grade: "", gender: "" }]);
  // The parent's full saved athlete roster (from their profile), independent
  // of `kids` above which reflects only what's in THIS booking — used to
  // offer "add a saved athlete" instead of retyping when they're not
  // already part of the current booking.
  const [savedAthletes, setSavedAthletes] = useState<{ id?: string; name: string; dob: string; grade: string; gender?: string }[]>([]);
  // Indices into `kids` that are showing their full edit fields. A picked
  // saved athlete starts collapsed (already valid); a brand-new blank entry
  // starts expanded (needs input) — see addKid/addSavedAthlete below.
  const [expandedKids, setExpandedKids] = useState<Set<number>>(new Set([0]));
  const [showGenderWarning, setShowGenderWarning] = useState(false);
  // Set when the client has an active package this month, but for a
  // DIFFERENT trainer tier than the one they're about to book with — e.g.
  // a package bought for "Any Available Trainer" won't cover a session with
  // Artemios himself, or vice versa. Booking is never blocked, just warned
  // (see the "Continue Anyway" flow, same shape as the gender mismatch
  // warning below) — allocatePackageCoverage on the server already refuses
  // to apply a mismatched-tier package regardless, so this is purely an
  // informational heads-up before that happens.
  const [mismatchedPackageTier, setMismatchedPackageTier] = useState<TrainerTier | null>(null);
  const [showPackageTierWarning, setShowPackageTierWarning] = useState(false);
  // Not a block — Coach Z can still be booked for a grades-9-12 female
  // athlete, this just surfaces the NCAA heads-up before checkout so the
  // client can make an informed call (same shape as the warnings above).
  const [showCoachZNotice, setShowCoachZNotice] = useState(false);
  // New-gym heads-up (Diamond Charter, from November 2026): families are
  // used to every session being at St. Paul's. The first time someone books
  // a session there, they confirm the new address before paying.
  const [newGymNoticeDates, setNewGymNoticeDates] = useState<string[] | null>(null);
  // Who to text/call if they can't find it (the trainer running it).
  const [newGymContacts, setNewGymContacts] = useState<{ name: string; phone: string }[]>([]);
  const [isGroupRate, setIsGroupRate] = useState(false);
  const [hideUpsell, setHideUpsell] = useState(false);
  const [filterDays, setFilterDays] = useState<Set<number>>(new Set());
  const [filterMonth, setFilterMonth] = useState<string>("");
  const [filterTrainer, setFilterTrainer] = useState<string>("");
  const [calendarMonth, setCalendarMonth] = useState<Date>(() => {
    const now = new Date();
    return new Date(Date.UTC(now.getFullYear(), now.getMonth(), 1));
  });
  const [calendarSelectedDate, setCalendarSelectedDate] = useState<string | null>(null);
  const [showAllPrivate, setShowAllPrivate] = useState(false);
  const [showAllRecurring, setShowAllRecurring] = useState(false);
  const [showCalendar, setShowCalendar] = useState(false);
  const [showAllGroups, setShowAllGroups] = useState<Set<string>>(new Set());
  // Collapsing a long "view more" list removes rows above the viewport's
  // bottom edge while the page keeps its absolute scroll offset — so the
  // reader was left far below the card they had just closed, somewhere down
  // the programs page. After the collapse commits, bring that card back.
  function keepCardInView(e: { currentTarget: HTMLElement }) {
    const anchor = e.currentTarget.closest("[data-scroll-anchor]") ?? e.currentTarget.parentElement;
    requestAnimationFrame(() => anchor?.scrollIntoView({ block: "nearest" }));
  }
  const [groupTab, setGroupTab] = useState<"skills" | "pickup">("skills");
  const [upsellExtra, setUpsellExtra] = useState(0); // extra minutes accepted
  const [referralCode, setReferralCode] = useState("");
  const [referralCodeError, setReferralCodeError] = useState("");
  const [referralCodeChecking, setReferralCodeChecking] = useState(false);
  const [creditBalance, setCreditBalance] = useState<number | null>(null);
  const [useReferralCredit, setUseReferralCredit] = useState(false);
  const [accountCreditBalance, setAccountCreditBalance] = useState<number | null>(null);
  const [applyAccountCredit, setApplyAccountCredit] = useState(true);
  const [packageSessionsRemaining, setPackageSessionsRemaining] = useState(0);

  // Load hideUpsell from localStorage
  useEffect(() => {
    if (typeof window !== "undefined") {
      setHideUpsell(localStorage.getItem("mesa_hide_upsell") === "true");
    }
  }, []);

  // Fetch referral credit balance when email is set and modal is private type
  useEffect(() => {
    const isPrivate = modal.type === "private" || modal.type === "group-private";
    if (!modal.open || !isPrivate || !isReturningClient) { setCreditBalance(null); return; }
    const trimmed = email.trim().toLowerCase();
    if (!trimmed || !trimmed.includes("@")) { setCreditBalance(null); return; }
    let cancelled = false;
    sessionEmailMatches(trimmed).then((matches) => {
      if (cancelled) return;
      if (!matches) { setCreditBalance(null); return; }
      authedJsonFetch(`/api/referral-credits?email=${encodeURIComponent(trimmed)}`)
        .then((d) => { if (!cancelled) setCreditBalance((d.credits as number) ?? 0); })
        .catch(() => { if (!cancelled) setCreditBalance(0); });
    });
    return () => { cancelled = true; };
  }, [email, modal.open, modal.type, isReturningClient]);

  // Fetch account credit balance (dollar credit, e.g. from a partial camp cancellation)
  // whenever the modal is open with a valid email — applies to any booking type.
  useEffect(() => {
    if (!modal.open) { setAccountCreditBalance(null); return; }
    const trimmed = email.trim().toLowerCase();
    if (!trimmed || !trimmed.includes("@")) { setAccountCreditBalance(null); return; }
    let cancelled = false;
    sessionEmailMatches(trimmed).then((matches) => {
      if (cancelled) return;
      if (!matches) { setAccountCreditBalance(null); return; }
      authedJsonFetch(`/api/account-credits?email=${encodeURIComponent(trimmed)}`)
        .then((d) => { if (!cancelled) setAccountCreditBalance((d.balance as number) ?? 0); })
        .catch(() => { if (!cancelled) setAccountCreditBalance(0); });
    });
    return () => { cancelled = true; };
  }, [email, modal.open]);

  // Fetch the client's active monthly package (if any) for the booked
  // date's month — a package-covered private session never needs Stripe at
  // all, regardless of credit, so the button/fee copy needs to know this
  // too, not just the account credit balance. Packages never cover
  // group-private (4+ kid) sessions, so those don't bother fetching one.
  useEffect(() => {
    const isPrivate = modal.type === "private" || modal.type === "group-private";
    const effectiveGroup = isGroupRate || kids.length >= 4;
    if (!modal.open || !isPrivate || effectiveGroup || !modal.bookedDate) { setPackageSessionsRemaining(0); setMismatchedPackageTier(null); return; }
    const trimmed = email.trim().toLowerCase();
    if (!trimmed || !trimmed.includes("@")) { setPackageSessionsRemaining(0); setMismatchedPackageTier(null); return; }
    const bookedDate = modal.bookedDate;
    let cancelled = false;
    sessionEmailMatches(trimmed).then((matches) => {
      if (cancelled) return;
      if (!matches) { setPackageSessionsRemaining(0); setMismatchedPackageTier(null); return; }
      // The packages a session on this date can use — a package's own
      // calendar month, or its 30 days from purchase (server decides).
      authedJsonFetch(`/api/packages?email=${encodeURIComponent(trimmed)}&date=${encodeURIComponent(bookedDate)}`)
        .then((d) => {
          if (cancelled) return;
          const candidates = (d.packages || (d.package ? [d.package] : [])) as { package_type: number; sessions_used: number; trainer_tier?: string }[];
          const bookedTierForPick = getTrainerTier(modal.bookedTrainer);
          // Prefer one with sessions left that covers this trainer, same as
          // the server's allocation; otherwise show the first for the warning.
          const pkg = candidates.find((p) => p.sessions_used < p.package_type && packageCoversTrainerTier(normalizeTrainerTier(p.trainer_tier), bookedTierForPick))
            ?? candidates.find((p) => p.sessions_used < p.package_type)
            ?? candidates[0] ?? null;
          // Coverage is asymmetric, not a strict tier match (see
          // packageCoversTrainerTier) — an Artemios-tier package also covers
          // a substitute trainer, but an "Any Available Trainer" package
          // never covers Artemios himself. When there IS an active package
          // but it doesn't cover the trainer being booked, surface that
          // mismatch separately so the booking form can warn (not block)
          // instead of just silently showing the full price.
          const pkgTier: TrainerTier = normalizeTrainerTier(pkg?.trainer_tier);
          const bookedTier = getTrainerTier(modal.bookedTrainer);
          const covers = !!pkg && packageCoversTrainerTier(pkgTier, bookedTier);
          setPackageSessionsRemaining(covers && pkg ? Math.max(0, pkg.package_type - pkg.sessions_used) : 0);
          setMismatchedPackageTier(!!pkg && !covers ? pkgTier : null);
        })
        .catch(() => { if (!cancelled) { setPackageSessionsRemaining(0); setMismatchedPackageTier(null); } });
    });
    return () => { cancelled = true; };
  }, [email, modal.open, modal.type, modal.bookedDate, modal.bookedTrainer, isGroupRate, kids.length]);

  // The client's active packages with their dates — lets the private session
  // list itself say "Included in your package" instead of "From $150" for
  // logged-in clients with sessions left on that date, before they ever open
  // the modal. (Populated further down, once userEmail is in scope.)
  const [myPackages, setMyPackages] = useState<{ remaining: number; trainerTier: TrainerTier; firstDay: string; lastDay: string }[]>([]);

  const [recurringWeeks, setRecurringWeeks] = useState<
    { date: string; startTime: string; endTime: string; location: string; trainer: string; availableTrainers: string[]; selected: boolean }[]
  >([]);
  const [submitting, setSubmitting] = useState(false);
  const [submitResult, setSubmitResult] = useState<{
    success: boolean;
    message: string;
  } | null>(null);

  // Package enrollment state
  const [pkgModal, setPkgModal] = useState<{ open: boolean; packageType: 4 | 8 | null; trainerTier: TrainerTier }>({ open: false, packageType: null, trainerTier: "other" });
  const [pkgFirstName, setPkgFirstName] = useState("");
  const [pkgLastName, setPkgLastName] = useState("");
  const pkgName = [pkgFirstName.trim(), pkgLastName.trim()].filter(Boolean).join(" ");
  const [pkgEmail, setPkgEmail] = useState("");
  const [pkgPhone, setPkgPhone] = useState("");
  const [pkgReferralCode, setPkgReferralCode] = useState("");
  const [pkgReferralCodeError, setPkgReferralCodeError] = useState("");
  const [pkgReferralCodeChecking, setPkgReferralCodeChecking] = useState(false);
  const [pkgSubmitting, setPkgSubmitting] = useState(false);
  const [pkgResult, setPkgResult] = useState<{ success: boolean; message: string } | null>(null);
  const [pkgAccountCreditBalance, setPkgAccountCreditBalance] = useState<number | null>(null);
  const [pkgApplyAccountCredit, setPkgApplyAccountCredit] = useState(true);

  // Fetch account credit balance for the package enrollment modal — same
  // pattern as the private/group booking modal's own credit fetch above.
  useEffect(() => {
    if (!pkgModal.open) { setPkgAccountCreditBalance(null); return; }
    const trimmed = pkgEmail.trim().toLowerCase();
    if (!trimmed || !trimmed.includes("@")) { setPkgAccountCreditBalance(null); return; }
    let cancelled = false;
    sessionEmailMatches(trimmed).then((matches) => {
      if (cancelled) return;
      if (!matches) { setPkgAccountCreditBalance(null); return; }
      authedJsonFetch(`/api/account-credits?email=${encodeURIComponent(trimmed)}`)
        .then((d) => { if (!cancelled) setPkgAccountCreditBalance((d.balance as number) ?? 0); })
        .catch(() => { if (!cancelled) setPkgAccountCreditBalance(0); });
    });
    return () => { cancelled = true; };
  }, [pkgEmail, pkgModal.open]);

  // How much credit actually applies to the package enrollment (capped at
  // the package price) and what's left to charge via Stripe — mirrors what
  // /api/packages computes server-side, same as creditAppliedToOrder above.
  const pkgTotalPrice = packagePrice(pkgModal.packageType || 4, pkgModal.trainerTier);
  const pkgCreditApplied = pkgAccountCreditBalance !== null && pkgAccountCreditBalance > 0 && pkgApplyAccountCredit
    ? Math.min(pkgAccountCreditBalance, pkgTotalPrice)
    : 0;
  const pkgAmountToCharge = Math.max(0, pkgTotalPrice - pkgCreditApplied);

  const [calendarSessions, setCalendarSessions] = useState<CalSession[]>([]);
  const [showReferralInfo, setShowReferralInfo] = useState(false);

  useEffect(() => {
    const load = () => fetch("/api/schedule")
      .then((r) => r.json())
      .then((data) => {
        if (data.error) {
          setError(data.error);
        } else {
          setSchedule(data.weeklySchedule || []);
          setCamps(data.camps || []);
          setPrivateSlots(data.privateSlots || []);
          setBookedSlots(data.bookedSlots || []);
          setGroupEnrollment(data.groupEnrollment || {});
        }
      })
      .catch(() => setError("Failed to load schedule"))
      .finally(() => setLoading(false));
    // Coming back from Stripe without paying: end that checkout first (frees
    // the slot), then load availability. A back-button return restores this
    // page as it was, mid-"Redirecting", so unstick the form too.
    return watchForCheckoutReturn(() => {
      setSubmitting(false);
      setPkgSubmitting(false);
      load();
    });
  }, []);

  // Scroll to hash anchor after data loads (fixes mobile layout-shift issue)
  useEffect(() => {
    if (!loading && typeof window !== "undefined" && window.location.hash) {
      const el = document.querySelector(window.location.hash);
      if (el) el.scrollIntoView({ behavior: "smooth" });
    }
  }, [loading]);

  const [userEmail, setUserEmail] = useState<string | null>(null);
  const isAdmin = userEmail === ADMIN_EMAIL;
  const [authPrompt, setAuthPrompt] = useState(false);
  const [pendingGroupOpen, setPendingGroupOpen] = useState(false);
  const profileRef = useRef<{ firstName: string; lastName: string; phone: string; smsConsent: boolean; kids: { name: string; dob: string; grade: string; gender: string }[] } | null>(null);
  const pendingBookingRef = useRef<{
    kind: "modal"; type: BookingType; sessionIndex: number; details: string;
  } | {
    kind: "private";
    windowDate: string; windowLocation: string; windowStartMins: number;
    savedStart: number; savedDuration: number; savedTrainer: string;
  } | {
    kind: "group"; savedGroup: string; savedKeys: string[];
  } | null>(null);

  // Read any pending booking from sessionStorage on mount
  useEffect(() => {
    const raw = typeof window !== "undefined" ? sessionStorage.getItem("mesa_pending_booking") : null;
    if (raw) {
      pendingBookingRef.current = JSON.parse(raw);
      sessionStorage.removeItem("mesa_pending_booking");
    }
  }, []);

  function showAuthPrompt(data: typeof pendingBookingRef.current) {
    if (data) sessionStorage.setItem("mesa_pending_booking", JSON.stringify(data));
    setAuthPrompt(true);
  }

  // Merges only the athletes present in THIS booking into the parent's
  // saved roster — never overwrites the whole array, so removing a kid from
  // view for one booking (e.g. only booking the daughter this time) can't
  // wipe a sibling's saved data. bookedGroupLabels, when given, auto-adds
  // those canonical groups to every booked athlete's persisted assignment
  // (an array since one weekly booking can span multiple distinct groups).
  async function saveProfile(bookedGroupLabels?: string[]) {
    if (typeof window !== "undefined" && email.trim()) {
      localStorage.setItem("mesa_parent_email", email.toLowerCase().trim());
    }
    const { data: { session } } = await authClient.auth.getSession();
    if (!session) return;
    fetch("/api/profile/athletes", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify({ parentName, phone, bookedGroupLabels, athletes: kids }),
    });
  }

  // Pre-fill form from saved profile if logged in
  useEffect(() => {
    authClient.auth.getSession().then(({ data: { session } }) => {
      setUserEmail(session?.user?.email ?? null);
      if (!session) return;
      fetch("/api/profile", {
        headers: { Authorization: `Bearer ${session.access_token}` },
      })
        .then((r) => r.json())
        .then((profile) => {
          const nameSplit = splitName(profile.parent_name || "");
          if (nameSplit.first) setFirstName(nameSplit.first);
          if (nameSplit.last) setLastName(nameSplit.last);
          if (profile.email) setEmail(profile.email);
          if (profile.phone) setPhone(profile.phone);
          const normalizedKids = profile.kids?.length
            ? profile.kids.map((k: { id?: string; name: string; dob: string; grade: string; gender?: string; groups?: string[] }) => {
                const split = splitName(k.name || "");
                return { gender: "", ...k, firstName: split.first, lastName: split.last, dob: normalizeDob(k.dob) };
              })
            : [{ name: "", firstName: "", lastName: "", dob: "", grade: "", gender: "" }];
          if (profile.kids?.length) {
            setKids(normalizedKids);
            setSavedAthletes(normalizedKids);
            // Every prefilled row already has valid saved data — collapse
            // all of them rather than defaulting to the single-blank-row
            // expanded state set at mount.
            setExpandedKids(new Set());
          }
          if (profile.sms_consent) setSmsConsent(true);
          if (profile.is_returning_client) setIsReturningClient(true);
          profileRef.current = {
            firstName: nameSplit.first,
            lastName: nameSplit.last,
            phone: profile.phone || "",
            smsConsent: !!profile.sms_consent,
            kids: normalizedKids,
          };
        });
    });
  }, []);

  // A package bought now is good through this day (30 days after today, ET).
  // The server stamps the real dates from the moment payment goes through.
  const pkgLastDayLabel = formatYmdLong(rollingWindowFromPurchase().expires_on);

  const timeWindows = useMemo(() => {
    const windows = buildTimeWindows(privateSlots);
    if (bookedSlots.length === 0) return windows;
    return windows.flatMap((w) => subtractBookingsFromWindow(w, bookedSlots));
  }, [privateSlots, bookedSlots]);

  useEffect(() => {
    if (!userEmail) { setMyPackages([]); return; }
    let cancelled = false;
    authedJsonFetch(`/api/packages?email=${encodeURIComponent(userEmail)}&all=1`)
      .then((d) => {
        const pkgs = (d.packages || []) as { package_type: number; sessions_used: number; trainer_tier?: string; first_day: string; last_day: string }[];
        if (!cancelled) setMyPackages(pkgs.map((p) => ({
          remaining: Math.max(0, p.package_type - p.sessions_used),
          trainerTier: normalizeTrainerTier(p.trainer_tier),
          firstDay: p.first_day,
          lastDay: p.last_day,
        })));
      })
      .catch(() => { if (!cancelled) setMyPackages([]); });
    return () => { cancelled = true; };
  }, [userEmail]);

  function updateWindowSelection(
    windowIdx: number,
    field: "start" | "duration",
    value: number,
    window: TimeWindow
  ) {
    setWindowSelections((prev) => {
      const current = prev[windowIdx] || { start: window.startMins, duration: 60, trainer: "" };
      const updated = { ...current, [field]: value };
      // If changing start, clamp duration to max available
      if (field === "start") {
        const maxDur = window.endMins - value;
        if (updated.duration > maxDur) {
          updated.duration = maxDur;
        }
        // Ensure minimum 30 min
        if (updated.duration < 60) {
          updated.duration = 60;
        }
      }
      return { ...prev, [windowIdx]: updated };
    });
  }

  function updateWindowTrainer(windowIdx: number, window: TimeWindow, trainer: string) {
    setWindowSelections((prev) => {
      const current = prev[windowIdx] || { start: window.startMins, duration: 60, trainer: "" };
      return { ...prev, [windowIdx]: { ...current, trainer } };
    });
  }

  function openPrivateBooking(windowIdx: number, window: TimeWindow, overrideSel?: { start: number; duration: number; trainer: string }) {
    if (!userEmail) {
      const sel = windowSelections[windowIdx] || { start: window.startMins, duration: 60, trainer: window.trainers[0] };
      showAuthPrompt({
        kind: "private",
        windowDate: window.date,
        windowLocation: window.location,
        windowStartMins: window.startMins,
        savedStart: sel.start,
        savedDuration: sel.duration,
        savedTrainer: sel.trainer,
      });
      return;
    }
    const sel = overrideSel || windowSelections[windowIdx] || {
      start: window.startMins,
      duration: Math.min(60, window.endMins - window.startMins),
      trainer: window.trainers[0],
    };
    const selectedTrainer = window.trainers.includes(sel.trainer) ? sel.trainer : window.trainers[0];
    const endMins = sel.start + sel.duration;
    const startLabel = formatTimeFromMins(sel.start);
    const endLabel = formatTimeFromMins(endMins);
    const details = `Private Session — ${window.date} ${startLabel}-${endLabel} (${sel.duration} min) at ${window.location}`;

    // Find future weeks with matching day and time. The series stays with
    // the same trainer when they're still available that week; when they're
    // not, the week is still offered (not silently dropped) with whichever
    // trainer(s) the sheet actually has for that slot — a single name is
    // pre-filled automatically, multiple options are left for the parent to
    // choose via a dropdown, same as the primary slot's own trainer picker.
    const selectedDate = new Date(window.date);
    const dayOfWeek = dayOfWeekFor(window.date);
    const futureWeeks: typeof recurringWeeks = [];

    for (const w of timeWindows) {
      if (w.date === window.date) continue; // skip current
      const wDate = new Date(w.date);
      if (dayOfWeekFor(w.date) !== dayOfWeek) continue;
      if (wDate <= selectedDate) continue;
      // Check if the selected time range fits in this window
      if (sel.start >= w.startMins && endMins <= w.endMins) {
        const defaultTrainer = w.trainers.includes(selectedTrainer) ? selectedTrainer : (w.trainers[0] || "");
        futureWeeks.push({
          date: w.date,
          startTime: startLabel,
          endTime: endLabel,
          location: w.location,
          trainer: defaultTrainer,
          availableTrainers: w.trainers,
          selected: false,
        });
      }
    }

    setRecurringWeeks(futureWeeks);
    setModal({
      open: true,
      type: "private",
      sessionIndex: windowIdx,
      sessionDetails: details,
      bookedDate: window.date,
      bookedStartTime: startLabel,
      bookedEndTime: endLabel,
      bookedLocation: window.location,
      bookedTrainer: selectedTrainer,
      selectedDuration: sel.duration,
      windowTotalMins: window.endMins - window.startMins,
      remainingAfterSelection: window.endMins - endMins,
    });
    setSubmitResult(null);
    setFirstName(profileRef.current?.firstName ?? "");
    setLastName(profileRef.current?.lastName ?? "");
    setPhone(profileRef.current?.phone ?? "");
    setSmsConsent(profileRef.current?.smsConsent ?? false);
    setShowAllRecurring(false);
    setKids(profileRef.current?.kids ?? [{ name: "", dob: "", grade: "", gender: "" }]);
    setIsGroupRate(false);
    setUpsellExtra(0);
    setReferralCode("");
    setReferralCodeError("");
    setUseReferralCredit(false);
    setApplyAccountCredit(true);
    setCreditBalance(null);
  }

  function openModal(type: BookingType, sessionIndex: number, details: string) {
    if (!userEmail) { showAuthPrompt({ kind: "modal", type, sessionIndex, details }); return; }
    setModal({ open: true, type, sessionIndex, sessionDetails: details });
    setSubmitResult(null);
    setFirstName(profileRef.current?.firstName ?? "");
    setLastName(profileRef.current?.lastName ?? "");
    setPhone(profileRef.current?.phone ?? "");
    setSmsConsent(profileRef.current?.smsConsent ?? false);
    setShowAllRecurring(false);
    setKids(profileRef.current?.kids ?? [{ name: "", dob: "", grade: "", gender: "" }]);
    setIsGroupRate(false);
    setUpsellExtra(0);
    setReferralCode("");
    setReferralCodeError("");
    setUseReferralCredit(false);
    setApplyAccountCredit(true);
    setCreditBalance(null);
    // Pre-select future days only for camps with day selection
    if (type === "camp") {
      const camp = camps[sessionIndex];
      if (camp?.campDays?.length > 0) {
        const futureDays = camp.campDays.filter((d) => isFutureCampDay(d, camp.time));
        setCampSelectedDays(new Set(futureDays));
      } else {
        setCampSelectedDays(new Set());
      }
    }
  }

  function closeModal() {
    setModal((m) => ({ ...m, open: false }));
    setCalendarSessions([]);
  }

  function addKid() {
    setKids((k) => {
      setExpandedKids((s) => new Set(s).add(k.length));
      return [...k, { name: "", firstName: "", lastName: "", dob: "", grade: "", gender: "" }];
    });
  }

  // Saved athletes not already part of this booking — offered as a
  // pick-instead-of-retype option next to "add another player".
  const availableSavedAthletes = useMemo(() => {
    return savedAthletes.filter((sa) => !kids.some((k) =>
      (sa.id && k.id === sa.id) || normalizedAthleteName(k.name) === normalizedAthleteName(sa.name)
    ));
  }, [savedAthletes, kids]);

  // Adds a previously-saved athlete to this booking, pre-filled and
  // collapsed (their info is already known/valid). No-op if they're
  // somehow already in the current booking.
  function addSavedAthlete(sa: { id?: string; name: string; dob: string; grade: string; gender?: string }) {
    setKids((k) => {
      if (sa.id && k.some((kid) => kid.id === sa.id)) return k;
      const split = splitName(sa.name || "");
      return [...k, { id: sa.id, name: sa.name, firstName: split.first, lastName: split.last, dob: normalizeDob(sa.dob), grade: sa.grade, gender: sa.gender || "" }];
    });
  }

  function removeKid(i: number) {
    setKids((k) => k.filter((_, idx) => idx !== i));
    setExpandedKids((s) => {
      const next = new Set<number>();
      s.forEach((idx) => {
        if (idx < i) next.add(idx);
        else if (idx > i) next.add(idx - 1);
      });
      return next;
    });
  }

  function toggleKidExpanded(i: number) {
    setExpandedKids((s) => {
      const next = new Set(s);
      if (next.has(i)) next.delete(i);
      else next.add(i);
      return next;
    });
  }

  // Collapses (never re-expands) — used for "click anywhere on an expanded
  // card to close it" so it stays idempotent even if a click bubbles up
  // from more than one place at once.
  function collapseKid(i: number) {
    setExpandedKids((s) => {
      if (!s.has(i)) return s;
      const next = new Set(s);
      next.delete(i);
      return next;
    });
  }

  function updateKid(i: number, field: "name" | "dob" | "grade" | "gender", value: string) {
    setKids((k) => k.map((kid, idx) => (idx === i ? { ...kid, [field]: value } : kid)));
  }

  // Keeps the combined `name` (what actually gets saved/matched) in sync
  // with the two required First/Last inputs — same first+last join
  // convention already used for the parent's own name.
  function updateKidName(i: number, part: "first" | "last", value: string) {
    setKids((k) => k.map((kid, idx) => {
      if (idx !== i) return kid;
      const firstName = part === "first" ? value : kid.firstName;
      const lastName = part === "last" ? value : kid.lastName;
      return { ...kid, firstName, lastName, name: [firstName?.trim(), lastName?.trim()].filter(Boolean).join(" ") };
    }));
  }

  function getModalSessionGender(): "boys" | "girls" | null {
    if (modal.type === "weekly" && modal.selectedGroupSessions?.length) {
      return getSessionGender(modal.selectedGroupSessions[0].group);
    }
    return null;
  }

  function referralNote(applied: boolean, code = referralCode): string {
    return code.trim() && !applied
      ? " Note: the referral code you entered wasn't applied — it may be invalid, or you may already have an account with us."
      : "";
  }

  const REFERRAL_INVALID_MESSAGES: Record<string, string> = {
    not_found: "That referral code doesn't match any Mesa family — check the spelling, or leave it blank.",
    self: "That's your own referral code — you can't refer yourself.",
    not_eligible: "That referral code can't be applied to your account.",
  };

  // Validates against the exact same rule /api/register uses to award the credit, so
  // "valid" here always means it will actually apply. Fails open on a network error —
  // an infra hiccup shouldn't block someone from booking.
  async function checkReferralCode(code: string, checkEmail: string, checkPhone: string): Promise<string> {
    if (!code.trim()) return "";
    try {
      const params = new URLSearchParams({ code: code.trim() });
      if (checkEmail.trim()) params.set("email", checkEmail.trim());
      if (checkPhone.trim()) params.set("phone", checkPhone.trim());
      const res = await fetch(`/api/referral-check?${params.toString()}`);
      const data = await res.json();
      if (data.valid) return "";
      return REFERRAL_INVALID_MESSAGES[data.reason] || "That referral code couldn't be applied.";
    } catch {
      return "";
    }
  }

  // The sessions in this booking that are at Diamond Charter (date + who runs it).
  function diamondCharterSessions(): { date: string; trainer?: string }[] {
    const isDiamond = (loc?: string) => !!loc && loc.toLowerCase().includes("diamond charter");
    if (modal.type === "weekly") return (modal.selectedGroupSessions || []).filter((x) => isDiamond(x.location)).map((x) => ({ date: x.date, trainer: x.trainer }));
    if (modal.type === "camp") {
      const camp = camps[modal.sessionIndex];
      return camp && isDiamond(camp.location) ? (camp.campDays?.length ? camp.campDays.filter((d) => campSelectedDays.has(d)) : [camp.startDate]).map((d) => ({ date: d })) : [];
    }
    return [
      { date: modal.bookedDate, location: modal.bookedLocation, trainer: modal.bookedTrainer },
      ...recurringWeeks.filter((w) => w.selected).map((w) => ({ date: w.date, location: w.location, trainer: w.trainer })),
    ].filter((x) => isDiamond(x.location)).map((x) => ({ date: x.date || "", trainer: x.trainer }));
  }
  const newGymAckKey = () => `mesa-new-gym-ack:diamond:${email.trim().toLowerCase()}`;

  // The last step before booking/payment, after every other warning: the
  // new-gym heads-up, once per person (per browser).
  async function submitAfterNotices() {
    const there = diamondCharterSessions();
    let acked = false;
    try { acked = localStorage.getItem(newGymAckKey()) === "1"; } catch { /* storage blocked: show it */ }
    if (there.length > 0 && !acked) {
      const trainers = Array.from(new Set(there.map((x) => x.trainer || "")));
      const found = await Promise.all(trainers.map((t) =>
        fetch(`/api/new-gym-contact?trainer=${encodeURIComponent(t)}`).then((r) => r.json()).catch(() => null)
      ));
      const byPhone = new Map<string, { name: string; phone: string }>();
      for (const c of found) if (c?.phone) byPhone.set(c.phone, c);
      setNewGymContacts(Array.from(byPhone.values()));
      setNewGymNoticeDates(there.map((x) => x.date));
      return;
    }
    await performSubmit();
  }

  async function performSubmit() {
    setSubmitting(true);
    setSubmitResult(null);

    const totalParticipants = kids.length;
    let bookingType = modal.type;

    if (bookingType === "private" || bookingType === "group-private") {
      bookingType = (isGroupRate || totalParticipants >= 4) ? "group-private" : "private";
    }

    const kidsStr = kids.map((k) => `${k.name} (DOB: ${k.dob}, Grade: ${k.grade}${k.gender ? `, Gender: ${k.gender === "male" ? "Male" : "Female"}` : ""})`).join(", ");

    try {
      // Weekly multi-session registration
      if (bookingType === "weekly" && modal.selectedGroupSessions && modal.selectedGroupSessions.length > 0) {
        const res = await fetch("/api/register", {
          method: "POST",
          headers: await authedPostHeaders(),
          body: JSON.stringify({
            parentName,
            email,
            phone,
            smsConsent,
            kids: kidsStr,
            type: "weekly",
            sessionDetails: modal.sessionDetails,
            totalParticipants,
            weeklySessions: modal.selectedGroupSessions,
            weeklyTotalPrice: (modal.weeklyTotalPrice || 0) * kids.length,
            submittedReferralCode: referralCode.trim() || undefined,
            applyAccountCredit: accountCreditBalance !== null && accountCreditBalance > 0 && applyAccountCredit,
          }),
        });
        const result = await res.json();
        if (!res.ok) {
          setSubmitResult({ success: false, message: result.error || "Registration failed." });
          setSubmitting(false);
          return;
        }
        // Weekly bookings that owe money get sent to Stripe Checkout instead
        // of being confirmed immediately — the booking finalizes once payment
        // succeeds via the webhook.
        if (result?.checkoutUrl) {
          goToCheckout(result.checkoutUrl);
          return;
        }
        setCalendarSessions((modal.selectedGroupSessions || []).map((s) => ({
          date: s.date, startTime: s.startTime, endTime: s.endTime, location: s.location,
          title: `Mesa Basketball — ${s.group}`,
        })));
        setSubmitResult({
          success: true,
          message: `${modal.selectedGroupSessions.length} sessions booked! A confirmation email has been sent to ${email}.${referralNote(!!result.referralApplied)}`,
        });
        saveProfile(Array.from(new Set((modal.selectedGroupSessions || []).map((s) => s.group))));
        // Clear selections
        setSelectedGroupKeys(new Set());
        const fresh = await fetch("/api/schedule").then((r) => r.json());
        setSchedule(fresh.weeklySchedule || []);
        setCamps(fresh.camps || []);
        setPrivateSlots(fresh.privateSlots || []);
        setBookedSlots(fresh.bookedSlots || []);
        setGroupEnrollment(fresh.groupEnrollment || {});
        setSubmitting(false);
        return;
      }

      // Camp multi-day registration
      if (bookingType === "camp" && campSelectedDays.size > 0) {
        const camp = camps[modal.sessionIndex];
        if (camp?.campDays?.length > 0) {
          const selectedDaysArr = camp.campDays.filter((d) => campSelectedDays.has(d));
          const totalPrice = calcCampPrice(selectedDaysArr.length, camp.campDays.length, camp, kids.length);
          const dropInRatePerKid = priceNumber(camp.dropInPrice) || 0;
          const campSessions = selectedDaysArr.map((day) => ({
            date: day,
            startTime: camp.time.split("-")[0]?.trim() || camp.time,
            endTime: camp.time.split("-")[1]?.trim() || "",
            location: camp.location,
            campName: camp.name,
            gradeGroup: camp.gradeGroup,
          }));
          const res = await fetch("/api/register", {
            method: "POST",
            headers: await authedPostHeaders(),
            body: JSON.stringify({
              parentName,
              email,
              phone,
              smsConsent,
              kids: kidsStr,
              type: "camp",
              sessionDetails: modal.sessionDetails,
              totalParticipants,
              campSessions,
              campTotalPrice: totalPrice,
              campTotalDays: camp.campDays.length,
              campDropInRate: dropInRatePerKid * Math.max(1, kids.length),
              submittedReferralCode: referralCode.trim() || undefined,
              applyAccountCredit: accountCreditBalance !== null && accountCreditBalance > 0 && applyAccountCredit,
            }),
          });
          const result = await res.json();
          if (!res.ok) {
            setSubmitResult({ success: false, message: result.error || "Registration failed." });
            setSubmitting(false);
            return;
          }
          // Camp bookings that owe money get sent to Stripe Checkout instead
          // of being confirmed immediately — the booking finalizes once
          // payment succeeds via the webhook.
          if (result?.checkoutUrl) {
            goToCheckout(result.checkoutUrl);
            return;
          }
          setCalendarSessions(campSessions.map((s) => ({
            date: s.date, startTime: s.startTime, endTime: s.endTime || s.startTime, location: s.location,
            title: `Mesa Basketball — ${camp.name}`,
          })));
          setSubmitResult({
            success: true,
            message: `Camp registration confirmed for ${selectedDaysArr.length} day${selectedDaysArr.length !== 1 ? "s" : ""}! A confirmation email has been sent to ${email}.${referralNote(!!result.referralApplied)}`,
          });
          saveProfile();
          setCampSelectedDays(new Set());
          const fresh = await fetch("/api/schedule").then((r) => r.json());
          setCamps(fresh.camps || []);
          setSubmitting(false);
          return;
        }
      }

      // Adjust end time if upsell was accepted
      let adjustedEndTime = modal.bookedEndTime;
      if (upsellExtra > 0 && modal.bookedEndTime) {
        const endMins = parseTime(modal.bookedEndTime) + upsellExtra;
        adjustedEndTime = formatTimeFromMins(endMins);
      }

      // Build list of all dates to book (primary + selected recurring)
      const datesToBook = [
        {
          date: modal.bookedDate,
          startTime: modal.bookedStartTime,
          endTime: adjustedEndTime,
          location: modal.bookedLocation,
          trainer: modal.bookedTrainer,
        },
        ...recurringWeeks.filter((w) => w.selected).map((w) => ({
          date: w.date,
          startTime: w.startTime,
          endTime: upsellExtra > 0 ? formatTimeFromMins(parseTime(w.endTime) + upsellExtra) : w.endTime,
          location: w.location,
          trainer: w.trainer,
        })),
      ];

      const isRecurring = datesToBook.length > 1;
      const applyCredit = accountCreditBalance !== null && accountCreditBalance > 0 && applyAccountCredit;

      // Multi-date recurring booking: one request covering every date, one
      // Stripe charge for the total (or one confirmation if fully covered by
      // a discount/credit) — the backend computes per-date pricing itself.
      if (isRecurring) {
        const res = await fetch("/api/register", {
          method: "POST",
          headers: await authedPostHeaders(),
          body: JSON.stringify({
            parentName,
            email,
            phone,
            smsConsent,
            kids: kidsStr,
            type: bookingType,
            sessionDetails: "Recurring Private Sessions",
            sessionIndex: modal.sessionIndex,
            totalParticipants,
            privateSessions: datesToBook,
            submittedReferralCode: referralCode.trim() || undefined,
            useReferralCredit,
            applyAccountCredit: applyCredit,
          }),
        });
        const result = await res.json().catch(() => null);
        if (!res.ok) {
          setSubmitResult({ success: false, message: result?.error || "Registration failed." });
          setSubmitting(false);
          return;
        }
        // Owes money → sent to Stripe Checkout instead of being confirmed
        // immediately; the booking finalizes once payment succeeds.
        if (result?.checkoutUrl) {
          goToCheckout(result.checkoutUrl);
          return;
        }
        setCalendarSessions(datesToBook.filter((b) => b.date && b.startTime).map((b) => ({
          date: b.date!, startTime: b.startTime!, endTime: b.endTime || b.startTime!, location: b.location || "",
          title: "Mesa Basketball — Private Session",
        })));
        setSubmitResult({
          success: true,
          message: `${datesToBook.length} sessions booked! A confirmation email has been sent to ${email}.` + referralNote(!!result?.referralApplied),
        });
        saveProfile();
        const fresh = await fetch("/api/schedule").then((r) => r.json());
        setSchedule(fresh.weeklySchedule || []);
        setCamps(fresh.camps || []);
        setPrivateSlots(fresh.privateSlots || []);
        setBookedSlots(fresh.bookedSlots || []);
        setGroupEnrollment(fresh.groupEnrollment || {});
        setSubmitting(false);
        return;
      }

      // Single-date booking
      const booking = datesToBook[0];
      const res = await fetch("/api/register", {
        method: "POST",
        headers: await authedPostHeaders(),
        body: JSON.stringify({
          parentName,
          email,
          phone,
          smsConsent,
          kids: kidsStr,
          type: bookingType,
          sessionDetails: `Private Session — ${booking.date} ${booking.startTime}-${booking.endTime} at ${booking.location}`,
          sessionIndex: modal.sessionIndex,
          totalParticipants,
          bookedDate: booking.date,
          bookedStartTime: booking.startTime,
          bookedEndTime: booking.endTime,
          bookedLocation: booking.location,
          bookedTrainer: booking.trainer,
          submittedReferralCode: referralCode.trim() || undefined,
          useReferralCredit,
          applyAccountCredit: applyCredit,
        }),
      });
      const result = await res.json().catch(() => null);
      if (!res.ok) {
        setSubmitResult({ success: false, message: result?.error || "Registration failed." });
        setSubmitting(false);
        return;
      }
      // Single-date private bookings that owe money get sent to Stripe
      // Checkout instead of being confirmed immediately — nothing to show
      // here yet, the booking finalizes once payment succeeds.
      if (result?.checkoutUrl) {
        goToCheckout(result.checkoutUrl);
        return;
      }
      setCalendarSessions([{
        date: booking.date!, startTime: booking.startTime!, endTime: booking.endTime || booking.startTime!, location: booking.location || "",
        title: "Mesa Basketball — Private Session",
      }]);
      setSubmitResult({
        success: true,
        message: `Booking confirmed! A confirmation email has been sent to ${email}.` + referralNote(!!result?.referralApplied),
      });
      saveProfile();
      const fresh = await fetch("/api/schedule").then((r) => r.json());
      setSchedule(fresh.weeklySchedule || []);
      setCamps(fresh.camps || []);
      setPrivateSlots(fresh.privateSlots || []);
      setBookedSlots(fresh.bookedSlots || []);
      setGroupEnrollment(fresh.groupEnrollment || {});
    } catch {
      setSubmitResult({
        success: false,
        message: "Something went wrong. Please try again.",
      });
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();

    // Explicit validation — browser native required is unreliable across devices
    if (!firstName.trim() || !lastName.trim() || !email.trim() || !phone.trim()) {
      setSubmitResult({ success: false, message: "Please fill in your first name, last name, email, and phone number." });
      return;
    }
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      const label = kids.length > 1 ? ` for Athlete ${i + 1}` : "";
      if (!k.firstName?.trim() || !k.lastName?.trim()) { setSubmitResult({ success: false, message: `Please enter the player's first and last name${label}.` }); return; }
      if (!k.dob || k.dob.replace(/\D/g, "").length < 8) { setSubmitResult({ success: false, message: `Please enter a valid date of birth${label}.` }); return; }
      if (!k.grade) { setSubmitResult({ success: false, message: `Please select a grade${label}.` }); return; }
      if (!k.gender) { setSubmitResult({ success: false, message: `Please select a gender${label}.` }); return; }
    }

    const sessionGender = getModalSessionGender();
    if (sessionGender) {
      const hasMismatch = kids.some((k) =>
        k.gender &&
        ((sessionGender === "boys" && k.gender === "female") ||
          (sessionGender === "girls" && k.gender === "male"))
      );
      if (hasMismatch) {
        setShowGenderWarning(true);
        return;
      }
    }

    if (mismatchedPackageTier) {
      setShowPackageTierWarning(true);
      return;
    }

    if (modal.type === "private" || modal.type === "group-private") {
      const trainersInvolved = [modal.bookedTrainer, ...recurringWeeks.filter((w) => w.selected).map((w) => w.trainer)];
      const needsCoachZNotice = kids.some((k) =>
        trainersInvolved.some((t) => athleteTriggersCoachZNcaaNotice(t, k.grade, k.gender))
      );
      if (needsCoachZNotice) {
        setShowCoachZNotice(true);
        return;
      }
    }

    // Re-validate the referral code at submit time — a blur check may never have
    // fired (autofill, paste-then-submit), and this is the last chance to block
    // before the booking is created.
    if (referralCode.trim()) {
      setReferralCodeChecking(true);
      const err = await checkReferralCode(referralCode, email, phone);
      setReferralCodeChecking(false);
      if (err) {
        setReferralCodeError(err);
        return;
      }
    }

    await submitAfterNotices();
  }

  async function handlePackageSubmit(e: React.FormEvent) {
    e.preventDefault();

    // Re-validate the referral code at submit time — a blur check may never have
    // fired (autofill, paste-then-submit), and this is the last chance to block
    // before the enrollment is created.
    if (pkgReferralCode.trim()) {
      setPkgReferralCodeChecking(true);
      const err = await checkReferralCode(pkgReferralCode, pkgEmail, pkgPhone);
      setPkgReferralCodeChecking(false);
      if (err) {
        setPkgReferralCodeError(err);
        return;
      }
    }

    setPkgSubmitting(true);
    setPkgResult(null);
    const kidsStr = kids.map((k) => `${k.name} (DOB: ${k.dob}, Grade: ${k.grade}${k.gender ? `, Gender: ${k.gender === "male" ? "Male" : "Female"}` : ""})`).join(", ");
    try {
      const res = await fetch("/api/packages", {
        method: "POST",
        headers: await authedPostHeaders(),
        body: JSON.stringify({
          parentName: pkgName,
          email: pkgEmail,
          phone: pkgPhone,
          packageType: pkgModal.packageType,
          trainerTier: pkgModal.trainerTier,
          kids: kidsStr,
          referralCode: pkgReferralCode.trim() || undefined,
          smsConsent,
          applyAccountCredit: pkgAccountCreditBalance !== null && pkgAccountCreditBalance > 0 && pkgApplyAccountCredit,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setPkgResult({ success: false, message: data.error || "Enrollment failed." });
        setPkgSubmitting(false);
      } else if (data.checkoutUrl) {
        goToCheckout(data.checkoutUrl);
        return;
      } else {
        setPkgResult({ success: true, message: `You're enrolled! Check your email for details. Book your ${pkgModal.packageType} private sessions through ${pkgLastDayLabel} and we'll track them automatically — you can see your sessions and days left anytime in My Bookings.${referralNote(!!data.referralApplied, pkgReferralCode)}` });
        setPkgSubmitting(false);
      }
    } catch {
      setPkgResult({ success: false, message: "Something went wrong. Please try again." });
      setPkgSubmitting(false);
    }
  }

  // Compute price for the modal based on selected window duration
  // Compute upsell options for the modal
  const upsellOptions = useMemo(() => {
    if (modal.type !== "private" && modal.type !== "group-private") return [];
    if (hideUpsell) return [];
    return getUpsellOptions(
      modal.selectedDuration || 60,
      modal.windowTotalMins || 999,
      modal.remainingAfterSelection || 0,
      getTrainerTier(modal.bookedTrainer)
    );
  }, [modal, hideUpsell]);

  // Numeric total for whatever's currently selected in the modal — used
  // only to guess whether account credit will fully cover this booking
  // (server has the final say), so the button and fee copy don't
  // confusingly reference Stripe/a service fee for a booking that's
  // actually going to be paid entirely with credit. Credit can cover a
  // booking's WHOLE total, including multi-session weekly/camp/private
  // bookings — /api/register splits it proportionally across every session
  // row rather than capping it at just one.
  const creditEstimate = (() => {
    if (modal.type === "weekly") {
      const sessions = modal.selectedGroupSessions || [];
      const breakdown = calcWeeklyGroupBreakdown(sessions, kids.length);
      const items = breakdown.items.map((it) => ({
        label: it.count > 1 ? `${it.group} x${it.count}` : it.group,
        amount: it.subtotal,
      }));
      return { total: breakdown.total, items };
    }
    if (modal.type === "camp") {
      const camp = camps[modal.sessionIndex];
      if (!camp?.campDays?.length) return null;
      const priceStr = calcCampPrice(campSelectedDays.size, camp.campDays.length, camp, kids.length);
      if (!priceStr) return null;
      const total = priceNumber(priceStr) || 0;
      const days = campSelectedDays.size;
      const items = [{ label: days > 1 ? `${camp.name} x${days} days` : camp.name, amount: total }];
      return { total, items };
    }
    if (modal.type === "private" || modal.type === "group-private") {
      const match = modal.sessionDetails.match(/\((\d+) min\)/);
      if (!match) return null;
      const baseDuration = parseInt(match[1]);
      const effectiveGroup = isGroupRate || kids.length >= 4;
      const kidCount = effectiveGroup ? 4 : kids.length;
      const modalTrainerTier = getTrainerTier(modal.bookedTrainer);
      const basePrice = getPrivatePrice(baseDuration, kidCount, modalTrainerTier);
      const extraPrice = upsellExtra > 0 ? getPrivatePrice(upsellExtra, kidCount, modalTrainerTier) * 0.5 : 0;
      const totalPrice = basePrice + extraPrice;
      const numDates = 1 + recurringWeeks.filter((w) => w.selected).length;
      // Package-covered dates need no payment at all — subtract them before
      // anything else (server allocates package coverage the same way,
      // first-come-first-served against the dates in order).
      // With the signed-in client's packages loaded, count only dates that
      // fall inside a package's own dates (a series can run past day 30 or
      // past the month), drawing down the soonest-ending package first like
      // the server; otherwise fall back to the booked date's package.
      const packageCoveredCount = effectiveGroup ? 0 : (() => {
        const ownEmail = !!userEmail && email.trim().toLowerCase() === userEmail.toLowerCase();
        if (!ownEmail || myPackages.length === 0) return Math.min(numDates, packageSessionsRemaining);
        const left = myPackages.map((p) => ({ ...p }));
        const dates = [{ date: modal.bookedDate, trainer: modal.bookedTrainer }, ...recurringWeeks.filter((w) => w.selected).map((w) => ({ date: w.date, trainer: w.trainer }))];
        let covered = 0;
        for (const x of dates) {
          const ymd = sessionDateYmd(x.date);
          if (!ymd) continue;
          const pkg = left
            .filter((p) => p.remaining > 0 && ymd >= p.firstDay && ymd <= p.lastDay && packageCoversTrainerTier(p.trainerTier, getTrainerTier(x.trainer)))
            .sort((a, b) => a.lastDay.localeCompare(b.lastDay))[0];
          if (pkg) { pkg.remaining--; covered++; }
        }
        return covered;
      })();
      const payableDates = numDates - packageCoveredCount;
      const items: { label: string; amount: number }[] = [];
      if (packageCoveredCount > 0) {
        items.push({ label: `Private Session${packageCoveredCount > 1 ? ` x${packageCoveredCount}` : ""} (covered by package)`, amount: 0 });
      }
      if (payableDates === 0) return { total: 0, items };
      if (numDates > 1) {
        // Recurring booking: server prices/discounts each date individually
        // (and only ever discounts the very first one for a first-time-free
        // client), which can't be predicted here — use the plain undiscounted
        // total across all payable dates instead. That's never an
        // underestimate, so this only ever errs toward showing the
        // Stripe-bound copy, not wrongly promising "no charge" for a
        // booking that still needs one.
        const total = Math.round(totalPrice * payableDates * 100) / 100;
        items.push({ label: payableDates > 1 ? `Private Session x${payableDates}` : "Private Session", amount: total });
        return { total, items };
      }
      const total = useReferralCredit ? REFERRAL_CREDIT_SESSION_PRICE : totalPrice;
      const upsellNote = upsellExtra > 0 ? ` (+${upsellExtra} min bonus)` : "";
      items.push({ label: `Private Session${upsellNote}${useReferralCredit ? " — referral credit applied" : ""}`, amount: total });
      return { total, items };
    }
    return null;
  })();

  // True when nothing will need to go to Stripe at all — either the total
  // (already net of any package-covered dates) is $0 outright, or account
  // credit covers whatever's left of it.
  const noPaymentNeeded = creditEstimate !== null && (
    creditEstimate.total === 0
    || (accountCreditBalance !== null && accountCreditBalance > 0 && applyAccountCredit && accountCreditBalance >= creditEstimate.total)
  );

  // How much credit actually applies (capped at the total — the rest, if
  // any, stays in their balance for next time), and what's left after that,
  // plus the fee (only when something still needs to be charged). Mirrors
  // exactly what /api/register will compute server-side.
  const creditAppliedToOrder = creditEstimate && accountCreditBalance !== null && accountCreditBalance > 0 && applyAccountCredit
    ? Math.min(accountCreditBalance, creditEstimate.total)
    : 0;
  const orderRemainder = creditEstimate ? Math.max(0, Math.round((creditEstimate.total - creditAppliedToOrder) * 100) / 100) : 0;
  const orderTotalDue = Math.round((orderRemainder + (orderRemainder > 0 ? calcServiceFee(orderRemainder) : 0)) * 100) / 100;

  // The companion pickup/skills session for whatever's currently selected in
  // a weekly booking — one per date already selected, skipping any group
  // that's already part of the selection (already added, or the primary
  // group itself). Empty when there's no adjacent session at all, or it's
  // already full.
  const companionSessions = modal.type === "weekly"
    ? (() => {
        const sessions = modal.selectedGroupSessions || [];
        if (sessions.length === 0) return [];
        const selectedGroups = new Set(sessions.map((s) => s.group));
        const found: WeeklySession[] = [];
        for (const s of sessions) {
          const match = findAdjacentSession(s);
          if (!match || selectedGroups.has(match.group)) continue;
          if (found.some((f) => f.date === match.date && f.group === match.group)) continue;
          found.push(match);
        }
        return found;
      })()
    : [];
  const companionBreakdown = calcWeeklyGroupBreakdown(companionSessions, kids.length);

  function addCompanionSessions() {
    if (companionSessions.length === 0) return;
    setModal((prev) => {
      if (!prev.selectedGroupSessions) return prev;
      const newRows: SelectedGroupSession[] = companionSessions.map((c) => ({
        date: c.date, startTime: c.startTime, endTime: c.endTime,
        location: c.location, group: c.group, maxSpots: c.maxSpots, price: c.price, trainer: c.trainer,
      }));
      const newSessions = [...prev.selectedGroupSessions, ...newRows];
      const breakdown = calcWeeklyGroupBreakdown(newSessions, 1);
      return { ...prev, selectedGroupSessions: newSessions, weeklyTotalPrice: breakdown.total, weeklySavings: breakdown.savings };
    });
  }

  // Dates that have available private slots (for calendar highlights)
  // Server already filtered out past slots — just collect the dates.
  const calendarHighlightedDates = useMemo(() => {
    const dates = new Set<string>();
    timeWindows.forEach((w) => {
      if (w.endMins - w.startMins < 60) return;
      dates.add(w.date);
    });
    return dates;
  }, [timeWindows]);

  // Filter time windows by day of week, month, trainer, and calendar date
  // (no client-side time logic needed). When a specific trainer is picked,
  // each surviving window's trainers list is narrowed down to just that
  // trainer — same effect as the client picking them from the per-window
  // dropdown, just pre-filtered — rather than only hiding windows where
  // they're not offered at all.
  const filteredWindows = useMemo(() => {
    return timeWindows
      .filter((w) => {
        if (w.endMins - w.startMins < 60) return false;
        if (calendarSelectedDate && w.date !== calendarSelectedDate) return false;
        if (filterDays.size > 0 && !filterDays.has(dayOfWeekFor(w.date))) return false;
        if (filterMonth) {
          const monthStr = parseDateForDisplay(w.date).toLocaleDateString("en-US", { month: "long", year: "numeric" });
          if (monthStr !== filterMonth) return false;
        }
        if (filterTrainer && !w.trainers.some((t) => trainerNamesMatch(t, filterTrainer))) return false;
        return true;
      })
      .map((w) => (filterTrainer ? { ...w, trainers: w.trainers.filter((t) => trainerNamesMatch(t, filterTrainer)) } : w));
  }, [timeWindows, filterDays, filterMonth, filterTrainer, calendarSelectedDate]);

  // Seeded with every canonical trainer (owner + configured accounts) FIRST,
  // so a trainer with zero currently-scheduled private windows — on
  // vacation, a gap in the sheet, or the owner himself between bookings —
  // still shows up as a real filter option instead of silently vanishing.
  // Then layered with whatever actually appears across all (non-empty)
  // private windows, deduped case/whitespace-insensitively like every other
  // trainer-name comparison (the sheet can have the same trainer typed
  // slightly differently across rows), for any substitute not yet added to
  // the canonical list. Owner-first-then-alphabetical, "Any Available
  // Trainer" last.
  const availableTrainers = useMemo(() => {
    const names: string[] = [...ALL_TRAINER_NAMES];
    timeWindows.forEach((w) => {
      if (w.endMins - w.startMins < 60) return;
      w.trainers.forEach((t) => {
        if (!names.some((n) => trainerNamesMatch(n, t))) names.push(t);
      });
    });
    return sortTrainerNames(names);
  }, [timeWindows]);

  // Available months from time windows
  const availableMonths = useMemo(() => {
    const months = new Set<string>();
    timeWindows.forEach((w) => {
      if (w.endMins - w.startMins < 60) return;
      months.add(parseDateForDisplay(w.date).toLocaleDateString("en-US", { month: "long", year: "numeric" }));
    });
    return Array.from(months);
  }, [timeWindows]);

  // Available days from time windows
  const availableDays = useMemo(() => {
    const days = new Set<number>();
    timeWindows.forEach((w) => {
      if (w.endMins - w.startMins < 60) return;
      days.add(dayOfWeekFor(w.date));
    });
    return Array.from(days).sort();
  }, [timeWindows]);

  const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

  // --- Group session helpers ---

  function getGroupSessionKey(s: WeeklySession): string {
    return `${s.group}|${s.date}|${s.startTime}|${s.trainer || "Artemios Gavalas"}`;
  }

  function getEnrollmentCount(s: WeeklySession): number {
    const key = `${s.date}|${s.startTime}|${s.group || ""}|${s.trainer || "Artemios Gavalas"}`;
    return groupEnrollment[key] || 0;
  }

  // A group's "base" name for relatedness checks — strip the "— Grades X-Y"
  // suffix and the word "pickup" so "High School Boys Pickup" and
  // "High School Boys — Grades 9-12" both reduce to "high school boys".
  function groupBaseName(group: string): string {
    return group.split("—")[0].replace(/pickup/i, "").trim().toLowerCase();
  }

  // Whether two groups are a genuine skills-session/pickup companion pair,
  // rather than two unrelated groups that just happen to be scheduled
  // back-to-back. Requires exactly one side to be a pickup group, and the
  // other side's base name to overlap with it (e.g. pickup slot base name
  // "high school boys" contains/overlaps the skills group's base name).
  function isCompanionGroup(a: string, b: string): boolean {
    const aIsPickup = a.toLowerCase().includes("pickup");
    const bIsPickup = b.toLowerCase().includes("pickup");
    if (aIsPickup === bIsPickup) return false;
    const baseA = groupBaseName(a);
    const baseB = groupBaseName(b);
    if (!baseA || !baseB) return false;
    return baseA.includes(baseB) || baseB.includes(baseA);
  }

  // The companion pickup or skills session for this one — a different but
  // related group's session on the same date, at the same location,
  // scheduled exactly back-to-back (its end = this one's start, or its
  // start = this one's end). E.g. a group skills session immediately
  // followed by its pickup slot, or vice versa. Skips a session that's
  // already full.
  function findAdjacentSession(session: { date: string; startTime: string; endTime: string; location: string; group: string }): WeeklySession | null {
    const startMin = parseTime(session.startTime);
    const endMin = parseTime(session.endTime);
    const match = schedule.find((s) =>
      s.date === session.date &&
      s.location === session.location &&
      s.group !== session.group &&
      isCompanionGroup(s.group, session.group) &&
      (parseTime(s.endTime) === startMin || parseTime(s.startTime) === endMin)
    );
    if (!match) return null;
    const spotsLeft = match.maxSpots - getEnrollmentCount(match);
    return spotsLeft > 0 ? match : null;
  }

  // Server already filters out past sessions — everything returned is upcoming.
  function isFutureSession(_s: WeeklySession): boolean {
    return true;
  }

  function isFutureCampDay(day: string, campTime: string): boolean {
    const d = parseDateForDisplay(day);
    if (isNaN(d.getTime())) return true;
    const et = nowET();
    const [sy, sm, sd] = [d.getFullYear(), d.getMonth() + 1, d.getDate()];
    if (sy !== et.year || sm !== et.month || sd !== et.day) {
      return new Date(sy, sm - 1, sd) > new Date(et.year, et.month - 1, et.day);
    }
    return et.totalMins < parseCampStartMins(campTime) - 30;
  }

  function isSessionFull(s: WeeklySession): boolean {
    return getEnrollmentCount(s) >= s.maxSpots;
  }

  function toggleGroupSession(s: WeeklySession) {
    const key = getGroupSessionKey(s);
    setSelectedGroupKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }

  // Every selected weekly-type session (skills sessions across every group,
  // plus pickup) — deliberately NOT scoped to activeGroup, so a parent can
  // pick sessions from several age groups and pickup in one visit and have
  // all of it count toward one combined registration, matching how the
  // server already prices/books a mixed-group weeklySessions[] batch.
  const allSelectedWeeklySessions = useMemo(() => {
    return schedule.filter(
      (s) => isFutureSession(s) && selectedGroupKeys.has(getGroupSessionKey(s))
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schedule, selectedGroupKeys]);

  // Auto-restore pending booking once schedule + user are both ready
  useEffect(() => {
    if (loading || !userEmail || !pendingBookingRef.current) return;
    const pending = pendingBookingRef.current;
    pendingBookingRef.current = null;
    if (pending.kind === "modal") {
      openModal(pending.type, pending.sessionIndex, pending.details);
    } else if (pending.kind === "private") {
      const winIdx = timeWindows.findIndex(
        (w) => w.date === pending.windowDate && w.location === pending.windowLocation && w.startMins === pending.windowStartMins
      );
      if (winIdx !== -1) {
        const win = timeWindows[winIdx];
        const savedTrainer = win.trainers.includes(pending.savedTrainer) ? pending.savedTrainer : win.trainers[0];
        const savedSel = { start: pending.savedStart, duration: pending.savedDuration, trainer: savedTrainer };
        setWindowSelections((prev) => ({ ...prev, [winIdx]: savedSel }));
        openPrivateBooking(winIdx, win, savedSel);
      }
    } else if (pending.kind === "group") {
      setActiveGroup(pending.savedGroup);
      setSelectedGroupKeys(new Set(pending.savedKeys));
      setPendingGroupOpen(true);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, userEmail]);

  // Auto-open group registration once sessions are restored and ready
  useEffect(() => {
    if (!pendingGroupOpen || allSelectedWeeklySessions.length < 1) return;
    setPendingGroupOpen(false);
    openGroupRegistration();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingGroupOpen, allSelectedWeeklySessions]);

  // Volume-discount breakdown across EVERY selected weekly-type session
  // (skills, any group, and pickup alike) — mirrors calcWeeklyGroupBreakdown's
  // whole-batch tiering, which is also what the server actually prices/books
  // against, so this preview never diverges from what the modal (and the
  // real charge) will show.
  const groupPricing = useMemo(() => {
    const sessions = allSelectedWeeklySessions;
    const count = sessions.length;
    if (count === 0) return { count: 0, totalPrice: 0, savings: 0, items: [] as ReturnType<typeof calcWeeklyGroupBreakdown>["items"] };
    const breakdown = calcWeeklyGroupBreakdown(sessions, 1);
    return { count, totalPrice: breakdown.total, savings: breakdown.savings, items: breakdown.items };
  }, [allSelectedWeeklySessions]);

  function openGroupRegistration() {
    if (!userEmail) { showAuthPrompt({ kind: "group", savedGroup: activeGroup, savedKeys: Array.from(selectedGroupKeys) }); return; }
    const sessions = allSelectedWeeklySessions;
    if (sessions.length < 1) return;

    const sessionList = sessions
      .map((s) => {
        const d = parseDateForDisplay(s.date);
        const dayName = d.toLocaleDateString("en-US", { weekday: "short", timeZone: "America/New_York" });
        return `${dayName} ${s.date} ${s.startTime}-${s.endTime}`;
      })
      .join(", ");

    // "Group Sessions" once more than one distinct group is in the mix
    // (skills across several age groups, and/or pickup together) — the
    // per-group label only makes sense when everything selected is from
    // the same one. For a combo session (e.g. "JV & Varsity Boys"), show
    // whichever member card the parent actually booked from instead of the
    // raw combo text.
    const distinctGroups = new Set(sessions.map((s) => s.group));
    const groupLabel = distinctGroups.size === 1 ? displayGroupLabel(sessions[0].group, activeGroup) : "Group Sessions";

    setModal({
      open: true,
      type: "weekly",
      sessionIndex: 0,
      sessionDetails: `${groupLabel} — ${sessions.length} sessions`,
      selectedGroupSessions: sessions.map((s) => ({
        date: s.date,
        startTime: s.startTime,
        endTime: s.endTime,
        location: s.location,
        group: s.group,
        maxSpots: s.maxSpots,
        price: s.price,
        trainer: s.trainer,
      })),
      weeklyTotalPrice: groupPricing.totalPrice,
      weeklySavings: groupPricing.savings,
    });
    setSubmitResult(null);
    setFirstName(profileRef.current?.firstName ?? "");
    setLastName(profileRef.current?.lastName ?? "");
    setPhone(profileRef.current?.phone ?? "");
    setSmsConsent(profileRef.current?.smsConsent ?? false);
    setShowAllRecurring(false);
    setKids(profileRef.current?.kids ?? [{ name: "", dob: "", grade: "", gender: "" }]);
    setIsGroupRate(false);
    setUpsellExtra(0);
    setReferralCode("");
    setReferralCodeError("");
  }

  const grouped = groupByGroup(schedule);

  return (
    <div className="min-h-screen bg-mesa-dark text-white">
      <LandingNav />

      {/* Page Header */}
      <header className="relative border-b border-brown-800 overflow-hidden min-h-[38vh] md:min-h-[65vh] flex items-end">
        <Image
          src="/photos/grid12.jpg"
          alt="Basketball training session"
          fill
          className="object-cover object-[center_20%]"
          priority
        />
        <div className="absolute inset-0 bg-gradient-to-t from-mesa-dark via-mesa-dark/60 to-transparent" />
        <div className="absolute inset-0 bg-gradient-to-r from-mesa-dark/60 via-transparent to-transparent" />
        <div className="relative mx-auto max-w-6xl w-full px-6 py-10 md:py-16">
          <p className="text-sm font-semibold uppercase tracking-widest text-mesa-accent mb-2">Mesa Basketball Training</p>
          <h1 className="font-[family-name:var(--font-fira-cond)] text-4xl font-black tracking-wide md:text-6xl">
            SCHEDULE &amp; BOOK
          </h1>
          <p className="mt-3 text-brown-300 text-sm max-w-md">
            Browse available sessions below and register online. Questions? Call or text{" "}
            <a href="tel:6315991280" className="text-mesa-accent hover:text-yellow-400">(631) 599-1280</a>.
          </p>
          <p className="mt-2 text-brown-500 text-xs">All session times are Eastern Time (ET).</p>
        </div>
      </header>

      {/* Section Nav */}
      <div className="sticky top-0 z-30 bg-mesa-dark/95 backdrop-blur border-b border-brown-800">
        <div className="mx-auto max-w-5xl px-6">
          <div className="flex flex-wrap justify-center gap-2 py-3">
            {[
              { label: "Group Sessions", href: "#schedule" },
              { label: "Camps", href: "#camps" },
              { label: "Private Training", href: "#private" },
            ].map(({ label, href }) => (
              <a
                key={href}
                href={href}
                className="rounded-full border border-mesa-accent bg-brown-800/60 px-4 py-2 text-[13px] font-semibold text-mesa-accent hover:bg-mesa-accent hover:text-white transition-colors sm:px-5 sm:py-2 sm:text-sm"
              >
                {label}
              </a>
            ))}
          </div>
        </div>
      </div>

      {/* Weekly Schedule */}
      <section id="schedule" className="py-16 scroll-mt-20">
        <div className="mx-auto max-w-5xl px-6">
          <h2 className="font-[family-name:var(--font-oswald)] text-center text-3xl font-bold tracking-wide">Group Sessions</h2>
          <div className="mt-4 flex flex-wrap justify-center gap-6">
            <a href="#group-schedule" className="rounded-lg border border-mesa-accent bg-brown-800/60 px-4 py-2 text-center hover:bg-brown-700/60 hover:border-yellow-400 transition cursor-pointer">
              <p className="text-lg font-bold text-mesa-accent">$50 / session</p>
              <p className="text-xs text-brown-400">Volume discounts available</p>
            </a>
          </div>
          <p className="mt-3 text-center text-brown-400">
            Skill work in groups of up to 8 players. Volume discounts available when booking multiple sessions.
          </p>
          <p className="mt-2 text-center text-xs text-brown-500">
            Groups are organized by grade as a guideline. If you play up or you&apos;re unsure which group fits best, contact Artemios at (631) 599-1280 or artemios@mesabasketballtraining.com — we&apos;ll find the right fit.
          </p>
          <div className="mt-2 flex flex-wrap justify-center gap-4 text-xs text-brown-500">
            <span>1-3 sessions: $50 each</span>
            <span className="text-brown-600">|</span>
            <span>4-7 sessions: <span className="text-green-400/80">10% off</span></span>
            <span className="text-brown-600">|</span>
            <span>8+ sessions: <span className="text-green-400/80">15% off</span></span>
          </div>

          {loading && <p className="mt-8 text-center text-brown-400">Loading schedule...</p>}
          {error && <p className="mt-8 text-center text-red-400">{error}</p>}

          <div id="group-schedule" className="mt-8 grid gap-6 md:grid-cols-2 scroll-mt-24">
            {Object.entries(grouped).map(([group, sessions]) => {
              // Pickup is embedded inside the HS Boys 9-12 card — don't render as its own card
              if (group.toLowerCase().includes("pickup")) return null;
              const futureSessions = sessions.filter(isFutureSession);
              if (futureSessions.length === 0) return null;
              const isActive = activeGroup === group;
              const selectedCount = futureSessions.filter(
                (s) => selectedGroupKeys.has(getGroupSessionKey(s))
              ).length;

              return (
                <div
                  key={group}
                  data-scroll-anchor
                  className={`rounded-xl border-2 p-6 transition cursor-pointer shadow-lg shadow-black/30 ${
                    isActive
                      ? "border-mesa-accent bg-brown-900/60"
                      : "border-brown-600 bg-brown-900/40 hover:border-brown-500"
                  }`}
                  onClick={() => {
                    // Switching which group card is expanded must never
                    // clear what's already selected — a parent picking
                    // sessions across several age groups (or skills +
                    // pickup) in one visit needs all of it to survive
                    // switching cards, not just whichever was open last.
                    setActiveGroup(isActive ? "" : group);
                    if (!isActive) {
                      setGroupDayFilter(new Set());
                      setGroupTab("skills");
                    }
                  }}
                >
                  <div className="flex items-center justify-between">
                    <h3 className="text-lg font-bold text-mesa-accent">{group}</h3>
                    <div className="flex items-center gap-2">
{selectedCount > 0 && (
                        <span className="rounded-full bg-mesa-accent/20 px-2 py-0.5 text-xs font-semibold text-mesa-accent">
                          {selectedCount} selected
                        </span>
                      )}
                    </div>
                  </div>
                  <p className="mt-1 text-sm text-brown-500">
                    {futureSessions.length} upcoming session{futureSessions.length !== 1 ? "s" : ""}
                  </p>
                  {group.toLowerCase().includes("pickup") && futureSessions.length > 0 && (() => {
                    const enrolled = getEnrollmentCount(futureSessions[0]);
                    const max = futureSessions[0].maxSpots;
                    const spotsLeft = max - enrolled;
                    if (!isAdmin && spotsLeft > 5) return null;
                    return (
                      <p className={`mt-0.5 text-sm font-semibold ${spotsLeft <= 0 ? "text-red-400" : spotsLeft <= 3 ? "text-yellow-400" : "text-white"}`}>
                        {isAdmin
                          ? `${enrolled} / ${max} signed up${spotsLeft <= 0 ? " — FULL" : ""}`
                          : spotsLeft <= 0
                          ? "FULL"
                          : `${spotsLeft} spot${spotsLeft === 1 ? "" : "s"} remaining`}
                      </p>
                    );
                  })()}

                  {isActive && (() => {
                    // A High School Pickup slot isn't tied to just one boys'
                    // card anymore — JV and Varsity are two separate cards
                    // now, and pickup is relevant to both, so it shows its
                    // tab in each rather than only under one.
                    const pickupKey = Object.keys(grouped).find(
                      (k) => k.toLowerCase().includes("pickup") && k.toLowerCase().includes("high school")
                    ) ?? null;
                    const hasPickup = !!pickupKey && (groupBaseName(group) === "jv boys" || groupBaseName(group) === "varsity boys");
                    const pickupSessions = hasPickup ? (grouped[pickupKey!] || []).filter(isFutureSession) : [];
                    const pickupUnitPrice = pickupSessions[0]?.price || 30;
                    const showAllPickup = showAllGroups.has(`${group}|pickup`);
                    const visiblePickupSessions = showAllPickup ? pickupSessions : pickupSessions.slice(0, 5);

                    const availDays = Array.from(
                      new Set(futureSessions.map((s) => dayOfWeekFor(s.date)))
                    ).sort();
                    const filteredSessions = groupDayFilter.size > 0
                      ? futureSessions.filter((s) => groupDayFilter.has(dayOfWeekFor(s.date)))
                      : futureSessions;
                    const showAll = showAllGroups.has(group);
                    const visibleSessions = showAll ? filteredSessions : filteredSessions.slice(0, 5);

                    return (
                    <div className="mt-4" onClick={(e) => e.stopPropagation()}>

                      {/* Tab buttons */}
                      {hasPickup && (
                        <div className="flex gap-2 mb-4">
                          <button
                            onClick={() => setGroupTab("skills")}
                            className={`rounded-full px-4 py-1.5 text-xs font-semibold transition ${
                              groupTab !== "pickup"
                                ? "bg-mesa-accent text-white"
                                : "bg-brown-800 text-brown-400 hover:bg-brown-700 hover:text-white"
                            }`}
                          >
                            Skills Sessions
                          </button>
                          <button
                            onClick={() => setGroupTab("pickup")}
                            className={`rounded-full px-4 py-1.5 text-xs font-semibold transition ${
                              groupTab === "pickup"
                                ? "bg-mesa-accent text-white"
                                : "bg-brown-800 text-brown-400 hover:bg-brown-700 hover:text-white"
                            }`}
                          >
                            Pickup
                          </button>
                        </div>
                      )}

                      {/* Skills Sessions tab */}
                      {groupTab !== "pickup" && (
                        <div className="space-y-2">
                          <p className="text-sm font-bold text-mesa-accent mb-3">${futureSessions[0]?.price || 50} / session</p>
                          {availDays.length > 1 && (
                            <div className="flex flex-wrap items-center gap-2 mb-3">
                              {availDays.map((day) => (
                                <button
                                  key={day}
                                  onClick={() => setGroupDayFilter((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(day)) next.delete(day);
                                    else next.add(day);
                                    return next;
                                  })}
                                  className={`rounded-full px-2.5 py-0.5 text-xs font-medium transition ${
                                    groupDayFilter.has(day)
                                      ? "bg-mesa-accent text-white"
                                      : "bg-brown-800 text-brown-400 hover:bg-brown-700"
                                  }`}
                                >
                                  {DAY_LABELS[day]}
                                </button>
                              ))}
                              {groupDayFilter.size === 1 && (() => {
                                const dayNum = Array.from(groupDayFilter)[0];
                                const dayName = DAY_LABELS[dayNum];
                                const daySessions = futureSessions.filter(
                                  (s) => dayOfWeekFor(s.date) === dayNum && !isSessionFull(s)
                                );
                                const allSelected = daySessions.every((s) => selectedGroupKeys.has(getGroupSessionKey(s)));
                                return (
                                  <button
                                    onClick={() => {
                                      setSelectedGroupKeys((prev) => {
                                        const next = new Set(prev);
                                        if (allSelected) {
                                          daySessions.forEach((s) => next.delete(getGroupSessionKey(s)));
                                        } else {
                                          daySessions.forEach((s) => next.add(getGroupSessionKey(s)));
                                        }
                                        return next;
                                      });
                                    }}
                                    className="text-xs text-mesa-accent hover:text-yellow-300 ml-1"
                                  >
                                    {allSelected ? `Deselect all ${dayName}s` : `Select all ${dayName}s`}
                                  </button>
                                );
                              })()}
                              {groupDayFilter.size > 0 && (
                                <button
                                  onClick={() => setGroupDayFilter(new Set())}
                                  className="text-xs text-brown-500 hover:text-brown-400"
                                >
                                  Clear
                                </button>
                              )}
                            </div>
                          )}
                          {visibleSessions.map((s) => {
                            const key = getGroupSessionKey(s);
                            const enrolled = getEnrollmentCount(s);
                            const spotsLeft = s.maxSpots - enrolled;
                            const full = spotsLeft <= 0;
                            const checked = selectedGroupKeys.has(key);
                            const d = parseDateForDisplay(s.date);
                            const dayName = d.toLocaleDateString("en-US", { weekday: "short", timeZone: "America/New_York" });
                            return (
                              <label
                                key={key}
                                className={`flex items-center gap-3 rounded-lg px-4 py-3 transition ${
                                  full
                                    ? "bg-brown-800/30 opacity-50 cursor-not-allowed"
                                    : checked
                                      ? "bg-mesa-accent/10 border border-mesa-accent/30"
                                      : "bg-brown-800/50 hover:bg-brown-800/70 cursor-pointer"
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  disabled={full}
                                  onChange={() => toggleGroupSession(s)}
                                  className="rounded border-brown-600 accent-mesa-accent h-4 w-4"
                                />
                                <div className="flex-1 min-w-0">
                                  <p className="font-medium text-sm">{dayName}, {s.date}</p>
                                  <p className="text-xs text-brown-400">
                                    {s.startTime} - {s.endTime} &bull; <LocationLink location={s.location} /> &bull; {formatTrainerForDisplay(s.trainer)}
                                    <TrainerBioLink trainer={s.trainer || "Artemios Gavalas"} />
                                  </p>
                                </div>
                                <div className="text-right shrink-0">
                                  {full ? (
                                    <span className="text-xs font-medium text-red-400">FULL</span>
                                  ) : spotsLeft <= 3 ? (
                                    <span className="text-xs font-medium text-yellow-400">{spotsLeft} spot{spotsLeft !== 1 ? "s" : ""} remaining</span>
                                  ) : null}
                                </div>
                              </label>
                            );
                          })}
                          {filteredSessions.length > 5 && (
                            <button
                              onClick={(e) => { if (showAll) keepCardInView(e); setShowAllGroups((prev) => {
                                const next = new Set(prev);
                                if (next.has(group)) next.delete(group);
                                else next.add(group);
                                return next;
                              }); }}
                              className="w-full rounded-lg border border-brown-700 py-1.5 text-xs text-brown-400 hover:border-brown-500 hover:text-white transition"
                            >
                              {showAll ? "Show less ↑" : `View ${filteredSessions.length - 5} more sessions ↓`}
                            </button>
                          )}
                        </div>
                      )}

                      {/* Pickup tab */}
                      {hasPickup && groupTab === "pickup" && (
                        <div className="space-y-2">
                          <div className="flex items-center gap-2 mb-3">
                            <p className="text-sm font-bold text-mesa-accent">${pickupUnitPrice} / session</p>
                            <span className="text-brown-600">&bull;</span>
                            <p className="text-sm font-bold text-mesa-accent">{pickupSessions[0]?.maxSpots ?? 15} player limit</p>
                          </div>
                          {pickupSessions.length === 0 && (
                            <p className="text-sm text-brown-500 py-2">No pickup sessions scheduled yet — check back soon.</p>
                          )}
                          {visiblePickupSessions.map((s) => {
                            const key = getGroupSessionKey(s);
                            const enrolled = getEnrollmentCount(s);
                            const spotsLeft = s.maxSpots - enrolled;
                            const full = spotsLeft <= 0;
                            const checked = selectedGroupKeys.has(key);
                            const d = parseDateForDisplay(s.date);
                            const dayName = d.toLocaleDateString("en-US", { weekday: "short", timeZone: "America/New_York" });
                            return (
                              <label
                                key={key}
                                className={`flex items-center gap-3 rounded-lg px-4 py-3 transition ${
                                  full
                                    ? "bg-brown-800/30 opacity-50 cursor-not-allowed"
                                    : checked
                                      ? "bg-mesa-accent/10 border border-mesa-accent/30"
                                      : "bg-brown-800/50 hover:bg-brown-800/70 cursor-pointer"
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  disabled={full}
                                  onChange={() => toggleGroupSession(s)}
                                  className="rounded border-brown-600 accent-mesa-accent h-4 w-4"
                                />
                                <div className="flex-1 min-w-0">
                                  <p className="font-medium text-sm">{dayName}, {s.date}</p>
                                  <p className="text-xs text-brown-400">
                                    {s.startTime} - {s.endTime} &bull; <LocationLink location={s.location} /> &bull; {formatTrainerForDisplay(s.trainer)}
                                    <TrainerBioLink trainer={s.trainer || "Artemios Gavalas"} />
                                  </p>
                                </div>
                                <div className="text-right shrink-0">
                                  {full ? (
                                    <span className="text-xs font-medium text-red-400">FULL</span>
                                  ) : isAdmin ? (
                                    <span className={`text-xs font-medium ${spotsLeft <= 3 ? "text-yellow-400" : "text-brown-300"}`}>
                                      {enrolled}/{s.maxSpots} signed up
                                    </span>
                                  ) : spotsLeft <= 5 ? (
                                    <span className={`text-xs font-medium ${spotsLeft <= 3 ? "text-yellow-400" : "text-brown-300"}`}>
                                      {spotsLeft} spot{spotsLeft === 1 ? "" : "s"} remaining
                                    </span>
                                  ) : null}
                                </div>
                              </label>
                            );
                          })}
                          {pickupSessions.length > 5 && (
                            <button
                              onClick={(e) => { if (showAllPickup) keepCardInView(e); setShowAllGroups((prev) => {
                                const next = new Set(prev);
                                const pickupKey = `${group}|pickup`;
                                if (next.has(pickupKey)) next.delete(pickupKey);
                                else next.add(pickupKey);
                                return next;
                              }); }}
                              className="w-full rounded-lg border border-brown-700 py-1.5 text-xs text-brown-400 hover:border-brown-500 hover:text-white transition"
                            >
                              {showAllPickup ? "Show less ↑" : `View ${pickupSessions.length - 5} more sessions ↓`}
                            </button>
                          )}
                        </div>
                      )}

                      {/* Combined summary — spans every selected session in
                          this group's skills list AND its pickup list, so
                          picking from both tabs counts toward one booking
                          instead of needing two separate registrations. */}
                      {groupPricing.count > 0 && (
                        <div className="mt-4 rounded-lg border border-brown-700 bg-brown-800/60 p-4">
                          <div className="flex items-center justify-between gap-4">
                            <div>
                              <p className="text-sm font-semibold text-white">
                                {groupPricing.count} session{groupPricing.count !== 1 ? "s" : ""}
                                {" = "}
                                <span className="text-mesa-accent">${groupPricing.totalPrice}</span>
                                <span className="text-brown-400 text-xs font-normal ml-1">per athlete</span>
                              </p>
                              {groupPricing.items.length > 1 && (
                                <div className="mt-1 space-y-0.5">
                                  {groupPricing.items.map((it) => (
                                    <p key={it.group} className="text-xs text-brown-400">
                                      {it.group} &times;{it.count} — ${it.subtotal.toFixed(2)}
                                    </p>
                                  ))}
                                </div>
                              )}
                              {groupPricing.savings > 0 && (
                                <p className="text-xs text-green-400 mt-0.5">
                                  You save ${groupPricing.savings.toFixed(2)} total!
                                </p>
                              )}
                              {groupPricing.count >= 1 && groupPricing.count < 4 && (
                                <p className="text-xs text-brown-500 mt-0.5">
                                  Add {4 - groupPricing.count} more for 10% off
                                </p>
                              )}
                              {groupPricing.count >= 4 && groupPricing.count < 8 && (
                                <p className="text-xs text-brown-500 mt-0.5">
                                  Add {8 - groupPricing.count} more for 15% off
                                </p>
                              )}
                            </div>
                            <button
                              onClick={openGroupRegistration}
                              className="shrink-0 rounded bg-mesa-accent px-4 py-2 text-sm font-semibold text-white transition hover:bg-yellow-600"
                            >
                              Register
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                    );
                  })()}
                </div>
              );
            })}
          </div>
          <p className="mt-6 text-center text-xs text-brown-500">
            Cancellations &amp; reschedules within 24 hours incur a 50% fee. No-shows without prior notice are charged the full session fee.
          </p>
          <p className="mt-1 text-center text-xs text-brown-500">
            For sessions booked in bulk (4+ or 8+ at once): cancellations &amp; reschedules within 24 hours are non-refundable, and a reschedule is charged at full price for the new session.
          </p>
        </div>
      </section>

      {/* Photo divider before camps */}
      <div className="relative h-64 md:h-[26rem] overflow-hidden">
        <Image
          src="/photos/grid14.jpg"
          alt="Basketball group training"
          fill
          className="object-cover"
          style={{ objectPosition: "center 25%" }}
        />
        <div className="absolute inset-0 bg-gradient-to-r from-mesa-dark/85 via-mesa-dark/50 to-mesa-dark/85" />
        <div className="absolute inset-0 flex items-center justify-center">
          <p className="font-[family-name:var(--font-fira-cond)] text-xl md:text-4xl font-black tracking-wide md:tracking-widest text-white text-center px-6 drop-shadow-lg">
            CAMPS &amp; <span className="text-mesa-accent">CLINICS</span>
          </p>
        </div>
      </div>

      {/* Mini Camps */}
      <section id="camps" className="bg-brown-900/30 py-16 scroll-mt-20">
        <div className="mx-auto max-w-5xl px-6">
          <h2 className="font-[family-name:var(--font-oswald)] text-center text-3xl font-bold tracking-wide">Camps &amp; Clinics</h2>
          <p className="mt-2 text-center text-brown-400">
            Intensive multi-day programs — Spots are limited.
          </p>

          {camps.length === 0 && !loading && (
            <div className="mt-10 rounded-2xl border-2 border-brown-600 bg-brown-900/40 px-8 py-12 text-center max-w-xl mx-auto shadow-lg shadow-black/30">
              <p className="font-[family-name:var(--font-fira-cond)] text-2xl font-black tracking-wide text-white mb-3">NO CAMPS OPEN RIGHT NOW</p>
              <p className="text-brown-400 text-sm leading-relaxed mb-6">Check back soon or reach out directly to be notified when the next camp is announced.</p>
              <a
                href="tel:6315991280"
                className="inline-block rounded-lg bg-mesa-accent px-7 py-3 font-semibold text-white text-sm hover:bg-yellow-600 transition"
              >
                Call / Text to Get Notified
              </a>
            </div>
          )}

          {camps.length > 0 && (
            <p className="mt-6 text-center text-xs text-brown-500">
              Cancellations &amp; reschedules within 24 hours incur a 50% fee. No-shows without prior notice are charged the full session fee.
            </p>
          )}

          {(() => {
            // Group camps by name
            const campGroups: { name: string; camps: { camp: Camp; index: number }[] }[] = [];
            const seen = new Map<string, number>();
            camps.forEach((camp, i) => {
              if (!seen.has(camp.name)) {
                seen.set(camp.name, campGroups.length);
                campGroups.push({ name: camp.name, camps: [] });
              }
              campGroups[seen.get(camp.name)!].camps.push({ camp, index: i });
            });

            return campGroups.map((group) => {
              const isMultiGroup = group.camps.length > 1 || !!group.camps[0]?.camp.gradeGroup;
              const firstCamp = group.camps[0].camp;
              const earlyBird = isEarlyBirdActive(firstCamp);
              const fullOnly = isFullCampOnly(firstCamp);
              // Groups priced differently show their own price on each group card.
              const samePrice = group.camps.every(({ camp }) => camp.price === firstCamp.price && camp.earlyBirdPrice === firstCamp.earlyBirdPrice);
              const priceBlock = (camp: Camp) => isEarlyBirdActive(camp) ? (
                <>
                  <p className="text-xl font-bold leading-tight text-green-400">
                    {camp.earlyBirdPrice} <span className="text-sm font-normal text-brown-400 line-through">{camp.price}</span>
                  </p>
                  <p className="mt-1 inline-block rounded-full bg-green-500/15 px-2.5 py-0.5 text-xs font-bold text-green-300 ring-1 ring-green-500/40">
                    Early Bird{earlyBirdSavings(camp) ? ` — save $${earlyBirdSavings(camp)}` : ""}{earlyBirdEndsLabel(camp) && ` · ends ${earlyBirdEndsLabel(camp)}`}
                  </p>
                </>
              ) : (
                <>
                  <p className="text-lg font-bold leading-tight text-mesa-accent">{camp.price}</p>
                  <p className="text-[10px] uppercase tracking-wide leading-tight text-brown-500">{fullOnly ? "Full Camp" : "Full Week"}</p>
                </>
              );

              if (isMultiGroup) {
                const groupCols = group.camps.length >= 3 ? "sm:grid-cols-3" : group.camps.length === 2 ? "sm:grid-cols-2" : "sm:grid-cols-1";
                // December camps get the holiday look automatically.
                const festive = isFestiveCamp(firstCamp);
                return (
                  <div key={group.name} className={festive
                    ? "relative mt-8 overflow-hidden rounded-xl border-2 border-sky-200/70 bg-gradient-to-b from-sky-300/45 via-sky-600/40 to-blue-800/50 p-6 pt-8 pb-12 shadow-lg shadow-sky-400/30"
                    : "mt-8 rounded-xl border-2 border-brown-600 bg-brown-900/40 p-6 shadow-lg shadow-black/30"}>
                    {festive && (
                      <>
                        <div aria-hidden className="candy-stripe absolute inset-x-0 top-0 h-2" />
                        <div aria-hidden className="festive-snow pointer-events-none absolute inset-0" />
                        <div aria-hidden className="pointer-events-none absolute inset-0">
                          {FESTIVE_FLAKES.map((f, i) => (
                            <span key={i} className="festive-flake" style={{ left: `${f.left}%`, fontSize: `${f.size}rem`, opacity: f.opacity, animationDuration: `${f.duration}s`, animationDelay: `${f.delay}s` }}>❄</span>
                          ))}
                        </div>
                        {/* Faded snowman peeking in from the bottom-right corner (the card edge cuts him off) */}
                        <svg aria-hidden viewBox="0 0 200 300" className="pointer-events-none absolute -bottom-2 right-0 hidden h-[68%] w-auto translate-x-[22%] opacity-[0.22] sm:block">
                          <defs>
                            <radialGradient id="snowball" cx="38%" cy="32%" r="70%">
                              <stop offset="0%" stopColor="#ffffff" />
                              <stop offset="70%" stopColor="#e0f2fe" />
                              <stop offset="100%" stopColor="#93c5fd" />
                            </radialGradient>
                          </defs>
                          {/* body */}
                          <ellipse cx="100" cy="240" rx="68" ry="58" fill="url(#snowball)" />
                          <ellipse cx="100" cy="150" rx="50" ry="45" fill="url(#snowball)" />
                          <circle cx="100" cy="78" r="36" fill="url(#snowball)" />
                          {/* stick arms */}
                          <path d="M54 140 L14 108 M28 119 L18 100 M28 119 L8 118" stroke="#8b6b4a" strokeWidth="5" strokeLinecap="round" fill="none" />
                          <path d="M146 140 L186 108 M172 119 L182 100 M172 119 L192 118" stroke="#8b6b4a" strokeWidth="5" strokeLinecap="round" fill="none" />
                          {/* scarf with candy-cane stripes */}
                          <path d="M66 104 Q100 122 134 104 L134 116 Q100 134 66 116 Z" fill="#dc2626" />
                          <path d="M78 110 L84 124 M94 114 L98 128 M110 114 L106 128 M124 110 L118 124" stroke="#ffffff" strokeWidth="3" />
                          <path d="M116 116 L124 160 L110 162 L104 120 Z" fill="#dc2626" />
                          <path d="M108 136 L120 134 M110 148 L122 146" stroke="#ffffff" strokeWidth="3" />
                          {/* top hat */}
                          <rect x="70" y="40" width="60" height="8" rx="4" fill="#1e293b" />
                          <rect x="80" y="6" width="40" height="38" rx="3" fill="#1e293b" />
                          <rect x="80" y="30" width="40" height="7" fill="#dc2626" />
                          {/* face */}
                          <circle cx="88" cy="72" r="4" fill="#1e293b" />
                          <circle cx="112" cy="72" r="4" fill="#1e293b" />
                          <path d="M100 80 L128 86 L100 90 Z" fill="#f97316" />
                          <circle cx="86" cy="94" r="2.2" fill="#1e293b" />
                          <circle cx="93" cy="98" r="2.2" fill="#1e293b" />
                          <circle cx="100" cy="99" r="2.2" fill="#1e293b" />
                          <circle cx="107" cy="98" r="2.2" fill="#1e293b" />
                          <circle cx="114" cy="94" r="2.2" fill="#1e293b" />
                          {/* buttons */}
                          <circle cx="100" cy="142" r="5" fill="#1e293b" />
                          <circle cx="100" cy="162" r="5" fill="#1e293b" />
                          <circle cx="100" cy="222" r="5" fill="#1e293b" />
                          <circle cx="100" cy="245" r="5" fill="#1e293b" />
                        </svg>
                        {/* Snow bank along the bottom edge (all screen sizes) */}
                        <svg aria-hidden viewBox="0 0 400 30" preserveAspectRatio="none" className="pointer-events-none absolute inset-x-0 bottom-0 h-7 w-full">
                          <path d="M0 18 Q20 8 45 15 T95 13 T150 16 T205 11 T260 15 T315 12 T365 16 T400 12 V30 H0 Z" fill="#f8fafc" fillOpacity="0.9" />
                          <path d="M0 23 Q30 16 60 21 T125 20 T190 22 T255 19 T320 22 T400 19 V30 H0 Z" fill="#e0f2fe" />
                        </svg>
                      </>
                    )}
                    <div className="relative flex flex-col items-center gap-3 text-center sm:flex-row sm:items-start sm:justify-between sm:text-left">
                      <div className="w-full min-w-0 sm:flex-1">
                        {festive && (
                          <p className="mb-1 inline-flex items-center gap-1.5 rounded-full bg-sky-100/90 px-3 py-0.5 text-[11px] font-bold uppercase tracking-wider text-sky-900 ring-1 ring-white/60">
                            <span aria-hidden>❄️</span> Winter Break <span aria-hidden>⛄</span>
                          </p>
                        )}
                        <FitTitle text={group.name} className={festive ? "font-bold text-white" : "font-bold text-mesa-accent"} maxSize={20} minSize={14} />
                        <p className="text-sm text-brown-300 mt-0.5">
                          {firstCamp.startDate}{firstCamp.endDate ? ` — ${firstCamp.endDate}` : ""}{" "}
                          <span className="whitespace-nowrap">&bull; <LocationLink location={firstCamp.location} /></span>
                        </p>
                      </div>
                      {(samePrice || firstCamp.dropInPrice) && (
                      <div className="inline-flex shrink-0 divide-x divide-brown-700 rounded-lg border border-brown-700 bg-brown-800/40 overflow-hidden">
                        {samePrice && (
                        <div className="px-4 py-2 text-center">
                          {priceBlock(firstCamp)}
                        </div>
                        )}
                        {firstCamp.dropInPrice && (
                          <div className="px-4 py-2 text-center">
                            <p className="text-lg font-bold leading-tight text-white">{fmtPrice(firstCamp.dropInPrice)}</p>
                            <p className="text-[10px] uppercase tracking-wide leading-tight text-brown-500">Per Day</p>
                          </div>
                        )}
                      </div>
                      )}
                    </div>
                    {firstCamp.description && (
                      <p className={`relative mt-3 text-center text-xs sm:text-left sm:text-sm ${festive ? "font-semibold text-sky-100" : "text-brown-400"}`}>{firstCamp.description}</p>
                    )}
                    <div className={`relative mt-4 grid gap-3 ${groupCols}`}>
                      {group.camps.map(({ camp, index }) => {
                        const futureDays = camp.campDays.filter((d) => isFutureCampDay(d, camp.time));
                        // A full-camp-only group closes once its first day has started.
                        const ended = camp.campDays.length > 0 && (fullOnly ? futureDays.length < camp.campDays.length : futureDays.length === 0);
                        const startTime = camp.time.split("-")[0]?.trim() || camp.time;
                        const groupFull = fullOnly && camp.campDays.some((d) => (groupEnrollment[`${d}|${startTime}|${camp.name}`] || 0) >= camp.maxSpots);
                        return (
                          <div key={camp.id} className={`rounded-lg border p-4 flex flex-col gap-2 text-center sm:text-left ${festive ? "border-sky-200/50 bg-blue-950/60" : "border-brown-600 bg-brown-800/50"}`}>
                            <p className="font-semibold text-white text-sm">{camp.gradeGroup}</p>
                            <p className="text-xs text-brown-400">
                              {camp.time}
                              {campDayRange(camp.campDays) && ` • ${campDayRange(camp.campDays)}`}
                            </p>
                            {!samePrice && <div>{priceBlock(camp)}</div>}
                            {groupFull && !ended && <p className="text-xs font-semibold text-red-400">FULL</p>}
                            {!ended && !groupFull && (
                              <button
                                onClick={() => openModal("camp", index, `${camp.name} — ${camp.gradeGroup} at ${camp.location}`)}
                                className="mt-auto rounded bg-mesa-accent px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-yellow-600"
                              >
                                Register
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                    <p className="relative mt-3 text-center text-xs text-brown-400 sm:text-left">
                      <span className="font-semibold text-brown-200">24-hour cancellation policy:</span> cancelling within 24 hours of the camp start keeps 50% as a late fee (the other 50% comes back as account credit). No rescheduling{fullOnly ? " or single days" : ""}.
                    </p>
                    {!fullOnly && firstCamp.campDays.filter((d) => isFutureCampDay(d, firstCamp.time)).length > 0 && (
                      <p className="mt-3 text-center text-xs text-brown-500 sm:text-left">
                        Select any combination of days — {fmtPrice(firstCamp.dropInPrice)}/day, or {earlyBird && firstCamp.earlyBirdPrice ? `${firstCamp.earlyBirdPrice} early bird` : firstCamp.price} for the week.
                      </p>
                    )}
                  </div>
                );
              }

              // Original single-card layout
              const { camp, index } = group.camps[0];
              const spotsLeft = camp.maxSpots - camp.currentEnrolled;
              const full = spotsLeft <= 0;
              const futureCampDays = camp.campDays.filter((d) => isFutureCampDay(d, camp.time));
              const campEnded = camp.campDays.length > 0 ? futureCampDays.length === 0 : false;
              return (
                <div key={camp.id} className="mt-8 rounded-xl border-2 border-brown-600 bg-brown-900/40 p-6 shadow-lg shadow-black/30">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <FitTitle text={camp.name} className="font-bold text-mesa-accent" maxSize={18} minSize={13} />
                      <p className="text-sm text-brown-300">{camp.startDate}{camp.endDate ? ` — ${camp.endDate}` : ""}</p>
                    </div>
                    <span className="shrink-0 rounded-full bg-brown-800 px-3 py-1 text-sm font-semibold text-mesa-accent">
                      {camp.price}
                    </span>
                  </div>
                  <p className="mt-2 text-sm text-brown-400">{camp.time} &bull; <LocationLink location={camp.location} /></p>
                  {camp.description && <p className="mt-2 text-sm text-brown-300">{camp.description}</p>}
                  <div className="mt-4 flex items-center justify-between">
                    <span className={`text-sm font-medium ${full ? "text-red-400" : "text-yellow-400"}`}>
                      {full ? "FULL" : spotsLeft <= 3 ? `${spotsLeft} spot${spotsLeft !== 1 ? "s" : ""} left` : ""}
                    </span>
                    {!full && !campEnded && (
                      <button
                        onClick={() => openModal("camp", index, `${camp.name} (${camp.startDate}${camp.endDate ? ` — ${camp.endDate}` : ""}) at ${camp.location}`)}
                        className="rounded bg-mesa-accent px-4 py-2 text-sm font-semibold text-white transition hover:bg-yellow-600"
                      >
                        Register
                      </button>
                    )}
                  </div>
                </div>
              );
            });
          })()}
        </div>
      </section>

      {/* Photo divider before private */}
      <div className="relative h-64 md:h-[26rem] overflow-hidden">
        <Image
          src="/photos/grid2.jpg"
          alt="Private basketball training session"
          fill
          className="object-cover object-center md:object-[center_58%]"
        />
        <div className="absolute inset-0 bg-gradient-to-r from-mesa-dark/85 via-mesa-dark/50 to-mesa-dark/85" />
        <div className="absolute inset-0 flex items-center justify-center">
          <p className="font-[family-name:var(--font-fira-cond)] text-xl md:text-4xl font-black tracking-wide md:tracking-widest text-white text-center px-6 drop-shadow-lg">
            PRIVATE &amp; <span className="text-mesa-accent">1-ON-1 TRAINING</span>
          </p>
        </div>
      </div>

      {/* Private Sessions */}
      <section id="private" className="py-16 scroll-mt-20">
        <div className="mx-auto max-w-5xl px-6">
          <h2 className="font-[family-name:var(--font-oswald)] text-center text-3xl font-bold tracking-wide">Private Sessions</h2>
          <div className="mt-4 flex flex-wrap justify-center gap-6">
            <a href="#private-schedule" className="rounded-lg border border-mesa-accent bg-brown-800/60 px-4 py-2 text-center hover:bg-brown-700/60 hover:border-yellow-400 transition cursor-pointer">
              <p className="text-lg font-bold text-mesa-accent">From ${PRIVATE_RATE_BY_TIER.other} / 60 min</p>
              <p className="text-xs text-brown-400">Up to 3 participants</p>
            </a>
            <a href="#private-schedule" className="rounded-lg border border-mesa-accent bg-brown-800/60 px-4 py-2 text-center hover:bg-brown-700/60 hover:border-yellow-400 transition cursor-pointer">
              <p className="text-lg font-bold text-mesa-accent">From ${GROUP_PRIVATE_RATE_BY_TIER.other} / 60 min</p>
              <p className="text-xs text-brown-400">Group Private (4+ players)</p>
            </a>
          </div>
          <p className="mt-2 text-center text-sm text-brown-500">
            Secure online payment due at checkout
          </p>
          {NEW_CLIENT_DISCOUNT_ENABLED && (
            <p className="mt-2 text-center text-sm text-green-400/80">
              New Clients: First Session 50% Off
            </p>
          )}

          {/* Packages (30 days from purchase) */}
          <div className="mt-10 border-t border-brown-800 pt-8">
            <h3 className="text-center text-2xl font-extrabold tracking-wide sm:text-3xl"><span className="text-mesa-accent">{PACKAGE_DAYS}-Day</span> Training Packages</h3>
            <p className="mt-1 text-center text-sm text-brown-400">
              Commit to 30 days of training and save — private sessions only.
            </p>
            <p className="mt-1 text-center text-xs text-brown-500">Up to 3 players per package.</p>
            <p className="mt-1 text-center text-xs text-brown-500">
              Each package is good for {PACKAGE_DAYS} days from the day you buy it — sessions don&apos;t carry over past that.
            </p>
            <p className="mt-1 text-center text-xs text-brown-500">
              Pick your trainer inside the enrollment form to see pricing.
            </p>
            <div className="mt-6 grid gap-4 sm:grid-cols-2">
              {/* 4-session */}
              <div className="rounded-2xl border-2 border-mesa-accent/60 transition duration-200 hover:-translate-y-1 hover:shadow-2xl hover:shadow-mesa-accent/20 bg-gradient-to-b from-brown-800/70 to-brown-900/70 p-6 text-center shadow-lg shadow-black/40">
                <p className="text-4xl font-extrabold text-mesa-accent">4-Pack</p>
                <p className="mt-1 text-base font-semibold text-white">4 sessions · <span className="text-mesa-accent">{PACKAGE_DAYS} days</span></p>
                <div className="mt-3 rounded-lg bg-brown-800/50 p-3">
                  <p className="text-sm font-semibold text-green-400">Save vs. booking sessions individually</p>
                </div>
                <button
                  onClick={() => { if (!userEmail) { setAuthPrompt(true); return; } setPkgModal({ open: true, packageType: 4, trainerTier: "other" }); setPkgFirstName(profileRef.current?.firstName ?? ""); setPkgLastName(profileRef.current?.lastName ?? ""); setPkgEmail(userEmail ?? ""); setPkgPhone(profileRef.current?.phone ?? ""); setPkgResult(null); setKids(profileRef.current?.kids ?? [{ name: "", dob: "", grade: "", gender: "" }]); setPkgReferralCode(""); setPkgReferralCodeError(""); setPkgApplyAccountCredit(true); }}
                  className="mt-4 w-full rounded-lg bg-mesa-accent px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-yellow-600"
                >
                  Enroll — 4 Sessions
                </button>
              </div>
              {/* 8-session */}
              <div className="relative rounded-2xl border-2 border-mesa-accent ring-2 ring-mesa-accent/30 transition duration-200 hover:-translate-y-1 hover:shadow-2xl hover:shadow-mesa-accent/20 bg-gradient-to-b from-brown-800/70 to-brown-900/70 p-6 text-center shadow-lg shadow-black/40">
                <span className="absolute -top-3 left-1/2 -translate-x-1/2 rounded-full bg-mesa-accent px-3 py-0.5 text-xs font-bold text-white whitespace-nowrap">BEST VALUE</span>
                <p className="text-4xl font-extrabold text-mesa-accent">8-Pack</p>
                <p className="mt-1 text-base font-semibold text-white">8 sessions · <span className="text-mesa-accent">{PACKAGE_DAYS} days</span></p>
                <div className="mt-3 rounded-lg bg-brown-800/50 p-3">
                  <p className="text-sm font-semibold text-green-400">Save vs. booking sessions individually</p>
                </div>
                <button
                  onClick={() => { if (!userEmail) { setAuthPrompt(true); return; } setPkgModal({ open: true, packageType: 8, trainerTier: "other" }); setPkgFirstName(profileRef.current?.firstName ?? ""); setPkgLastName(profileRef.current?.lastName ?? ""); setPkgEmail(userEmail ?? ""); setPkgPhone(profileRef.current?.phone ?? ""); setPkgResult(null); setKids(profileRef.current?.kids ?? [{ name: "", dob: "", grade: "", gender: "" }]); setPkgReferralCode(""); setPkgReferralCodeError(""); setPkgApplyAccountCredit(true); }}
                  className="mt-4 w-full rounded-lg bg-mesa-accent px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-yellow-600"
                >
                  Enroll — 8 Sessions
                </button>
              </div>
            </div>
            <p className="mt-4 text-center text-xs text-brown-500">
              Packages are good for {PACKAGE_DAYS} days from the day you buy them — all sessions must be booked and completed within those {PACKAGE_DAYS} days. Unused sessions expire on the last day and do not carry over or refund. You can buy your next package once your sessions are used up or your {PACKAGE_DAYS} days have ended.
              Cancellations &amp; reschedules within 24 hours forfeit that session from your package — no fee, but no refund either. If it was your last session, rescheduling requires paying full price for the new one. No-shows without prior notice are charged the full session fee.
            </p>
          </div>

          {privateSlots.length === 0 && !loading && (
            <p className="mt-8 text-center text-brown-500">
              No available slots right now. Check back soon or contact Artemios directly.
            </p>
          )}

          {/* Filters */}
          {timeWindows.length > 0 && (
            <div id="private-schedule" className="relative mt-6">
              <div className="flex flex-wrap gap-4 items-center">
                {/* Day dropdown */}
                <div className="flex items-center gap-2">
                  <span className="text-xs text-brown-500">Day:</span>
                  <select
                    value={filterDays.size === 1 ? Array.from(filterDays)[0] : ""}
                    onChange={(e) => { setFilterDays(e.target.value !== "" ? new Set([parseInt(e.target.value)]) : new Set()); setCalendarSelectedDate(null); }}
                    className="rounded-lg border border-brown-700 bg-brown-800 px-3 py-1 text-sm text-white focus:border-mesa-accent focus:outline-none"
                  >
                    <option value="">All days</option>
                    {availableDays.map((day) => (
                      <option key={day} value={day}>{DAY_LABELS[day]}</option>
                    ))}
                  </select>
                </div>
                {/* Month dropdown */}
                <div className="flex items-center gap-2">
                  <span className="text-xs text-brown-500">Month:</span>
                  <select
                    value={filterMonth}
                    onChange={(e) => { setFilterMonth(e.target.value); setCalendarSelectedDate(null); }}
                    className="rounded-lg border border-brown-700 bg-brown-800 px-3 py-1 text-sm text-white focus:border-mesa-accent focus:outline-none"
                  >
                    <option value="">All months</option>
                    {availableMonths.map((m) => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                </div>
                {/* Trainer dropdown */}
                {availableTrainers.length > 1 && (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-brown-500">Trainer:</span>
                    <select
                      value={filterTrainer}
                      onChange={(e) => setFilterTrainer(e.target.value)}
                      className="rounded-lg border border-brown-700 bg-brown-800 px-3 py-1 text-sm text-white focus:border-mesa-accent focus:outline-none"
                    >
                      <option value="">All Trainers</option>
                      {availableTrainers.map((t) => (
                        <option key={t} value={t}>{formatTrainerForDisplay(t)}</option>
                      ))}
                    </select>
                  </div>
                )}
                {/* Calendar toggle button */}
                <button
                  onClick={() => setShowCalendar((v) => !v)}
                  className={`flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                    showCalendar || calendarSelectedDate
                      ? "border-mesa-accent text-mesa-accent"
                      : "border-brown-700 text-brown-400 hover:border-brown-500 hover:text-white"
                  }`}
                >
                  <svg xmlns="http://www.w3.org/2000/svg" className="inline-block mr-1.5 -mt-0.5" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
                  {calendarSelectedDate ? calendarSelectedDate : "Full Calendar"}
                  {calendarSelectedDate && (
                    <span
                      onClick={(e) => { e.stopPropagation(); setCalendarSelectedDate(null); setShowCalendar(false); }}
                      className="ml-1 text-brown-500 hover:text-white"
                    >✕</span>
                  )}
                </button>
              </div>
              {/* Calendar dropdown — centered below filters */}
              {showCalendar && (
                <div className="mt-3 flex justify-center">
                  <MiniCalendar
                    month={calendarMonth}
                    onMonthChange={setCalendarMonth}
                    highlightedDates={calendarHighlightedDates}
                    selectedDate={calendarSelectedDate}
                    onSelectDate={(d) => { setCalendarSelectedDate(d); setFilterDays(new Set()); setFilterMonth(""); setShowCalendar(false); }}
                  />
                </div>
              )}
            </div>
          )}

          {filteredWindows.length === 0 && timeWindows.length > 0 && (filterDays.size > 0 || filterMonth || filterTrainer) && (
            <p className="mt-6 text-center text-sm text-brown-500">
              No sessions match your filters. Try adjusting your selection.
            </p>
          )}

          <div className="mt-6 space-y-4">
            {(() => {
              // Group filteredWindows by date only, preserving original indices for state keying
              const dayGroups: { key: string; date: string; entries: { window: TimeWindow; wi: number }[] }[] = [];
              const seen = new Map<string, number>();
              filteredWindows.forEach((window, wi) => {
                const key = window.date;
                if (!seen.has(key)) {
                  seen.set(key, dayGroups.length);
                  dayGroups.push({ key, date: window.date, entries: [] });
                }
                dayGroups[seen.get(key)!].entries.push({ window, wi });
              });

              const visibleGroups = showAllPrivate ? dayGroups : dayGroups.slice(0, 10);

              return (
                <>
                  {visibleGroups.map((group) => {
                    const d = parseDateForDisplay(group.date);
                    const dayLabel = `${d.toLocaleDateString("en-US", { weekday: "long", timeZone: "America/New_York" })}, ${group.date}`;
                    // Packages whose dates include this day, with sessions
                    // left — soonest-ending first, as the server uses them.
                    const groupYmd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
                    const groupPackages = myPackages
                      .filter((p) => p.remaining > 0 && groupYmd >= p.firstDay && groupYmd <= p.lastDay)
                      .sort((a, b) => a.lastDay.localeCompare(b.lastDay));
                    return (
                      <div key={group.key} className="rounded-xl border-2 border-brown-600 bg-brown-900/40 p-5 shadow-lg shadow-black/30">
                        <div className="mb-4">
                          <h3 className="font-semibold text-brown-200">{dayLabel}</h3>
                        </div>

                        <div className="space-y-3">
                          {group.entries.map(({ window, wi }) => {
                            const now = new Date();
                            const todayLocalStr = now.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
                            const isToday = window.date === todayLocalStr;
                            const nowMins = now.getHours() * 60 + now.getMinutes();
                            const startOptions = getStartOptions(window, 60, isToday ? nowMins : undefined);
                            const defaultStart = startOptions.length > 0 ? startOptions[0] : window.startMins;
                            const totalAvailable = window.endMins - window.startMins;
                            // windowSelections is keyed by array index, not by a
                            // stable window identity — a refetch (any other
                            // booking completing) can reshuffle which window
                            // lands at this index, leaving a stale start/duration
                            // that's out of range for the window actually here
                            // now (getDurationOptions could even go negative).
                            // Re-validate against the CURRENT window's bounds,
                            // same defensive spirit as selectedTrainer just below.
                            const rawSel = windowSelections[wi] || {
                              start: defaultStart,
                              duration: Math.min(60, window.endMins - defaultStart),
                              trainer: "",
                            };
                            const startInRange = rawSel.start >= window.startMins && rawSel.start < window.endMins;
                            const sel = startInRange
                              ? { ...rawSel, duration: Math.min(rawSel.duration, window.endMins - rawSel.start) || Math.min(60, window.endMins - rawSel.start) }
                              : { start: defaultStart, duration: Math.min(60, window.endMins - defaultStart), trainer: rawSel.trainer };
                            // "" means no trainer picked yet — never
                            // auto-default to trainers[0], since the Book
                            // button below stays disabled until the client
                            // actually makes a choice.
                            const selectedTrainer = window.trainers.includes(sel.trainer) ? sel.trainer : "";
                            // Only "included in your package" if the active
                            // package covers whichever trainer is currently
                            // selected on THIS card (see packageCoversTrainerTier
                            // — asymmetric: an Artemios-tier package also covers
                            // a substitute, but an "Any Available Trainer"
                            // package never covers Artemios himself). Before a
                            // trainer is picked, getTrainerTier("") would
                            // default to 'other' and could wrongly claim
                            // "included" for a card where the ONLY trainer
                            // actually available (e.g. just Artemios that
                            // day) doesn't match an "Any Available Trainer"
                            // package at all — so instead check whether ANY
                            // trainer actually offered on this card is
                            // covered, same "actually available" spirit as
                            // cheapestAvailablePrice just below.
                            const groupPackageRemaining = groupPackages
                              .filter((p) => selectedTrainer
                                ? packageCoversTrainerTier(p.trainerTier, getTrainerTier(selectedTrainer))
                                : window.trainers.some((t) => packageCoversTrainerTier(p.trainerTier, getTrainerTier(t))))
                              .reduce((sum, p) => sum + p.remaining, 0);
                            const durationOptions = getDurationOptions(sel.start, window.endMins);
                            const endTime = formatTimeFromMins(sel.start + sel.duration);
                            // Before a trainer is picked, "From $X" reflects
                            // the cheapest trainer ACTUALLY available on this
                            // specific card — e.g. if Artemios is the only
                            // one training that day, this correctly shows
                            // $150, not a blind $125 guess that isn't really
                            // bookable. Once a trainer is picked, it's their
                            // exact rate, no longer a "from" estimate.
                            const cheapestAvailablePrice = window.trainers.reduce<number | null>((min, t) => {
                              const p = getPrivatePrice(sel.duration, 1, getTrainerTier(t));
                              return min === null || p < min ? p : min;
                            }, null);
                            const price = selectedTrainer
                              ? getPrivatePrice(sel.duration, 1, getTrainerTier(selectedTrainer))
                              : (cheapestAvailablePrice ?? getPrivatePrice(sel.duration, 1, "other"));

                            return (
                              <div
                                key={wi}
                                className="rounded-lg bg-brown-800/50 border border-brown-700/60 p-4"
                              >
                                <p className="text-sm text-brown-400 mb-3 flex flex-wrap items-center gap-x-1">
                                  <span><LocationLink location={window.location} className="text-brown-400" /> &bull; Available {window.startLabel} - {window.endLabel} &bull;</span>
                                  <select
                                    value={selectedTrainer}
                                    onChange={(e) => updateWindowTrainer(wi, window, e.target.value)}
                                    className="rounded border border-brown-700 bg-brown-800 px-1.5 py-0.5 text-xs text-white focus:border-mesa-accent focus:outline-none"
                                  >
                                    <option value="">Select a Trainer</option>
                                    {window.trainers.map((t) => (
                                      <option key={t} value={t}>
                                        {formatTrainerForDisplay(t)}
                                      </option>
                                    ))}
                                  </select>
                                  <TrainerBioLink trainer={selectedTrainer} />
                                </p>
                                <div className="flex flex-wrap items-end gap-4">
                                  <div>
                                    <label className="mb-1 block text-xs text-brown-400">Start Time</label>
                                    <select
                                      value={sel.start}
                                      onChange={(e) =>
                                        updateWindowSelection(wi, "start", parseInt(e.target.value), window)
                                      }
                                      className="rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-sm text-white focus:border-mesa-accent focus:outline-none"
                                    >
                                      {startOptions.map((t) => (
                                        <option key={t} value={t}>
                                          {formatTimeFromMins(t)}
                                        </option>
                                      ))}
                                    </select>
                                  </div>

                                  <div>
                                    <label className="mb-1 block text-xs text-brown-400">Duration</label>
                                    <select
                                      value={sel.duration}
                                      onChange={(e) =>
                                        updateWindowSelection(wi, "duration", parseInt(e.target.value), window)
                                      }
                                      className="rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-sm text-white focus:border-mesa-accent focus:outline-none"
                                    >
                                      {durationOptions.map((d) => (
                                        <option key={d} value={d}>
                                          {formatDuration(d)}
                                        </option>
                                      ))}
                                    </select>
                                  </div>

                                  <div className="text-sm text-brown-300">
                                    <span className="text-white font-medium">
                                      {formatTimeFromMins(sel.start)} - {endTime}
                                    </span>
                                    <span className="ml-2 text-mesa-accent font-semibold">
                                      {groupPackageRemaining > 0 ? "Included in your package" : `From ${formatPrice(price)}`}
                                    </span>
                                  </div>

                                  <button
                                    onClick={() => selectedTrainer && openPrivateBooking(wi, window, { ...sel, trainer: selectedTrainer })}
                                    disabled={!selectedTrainer}
                                    title={selectedTrainer ? "" : "Select a trainer first"}
                                    className={`rounded px-4 py-2 text-sm font-semibold text-white transition ${
                                      selectedTrainer
                                        ? "bg-mesa-accent hover:bg-yellow-600"
                                        : "bg-brown-700 opacity-60 cursor-not-allowed"
                                    }`}
                                  >
                                    Book
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                  {!showAllPrivate && dayGroups.length > 10 && (
                    <button
                      onClick={() => setShowAllPrivate(true)}
                      className="mt-2 w-full rounded-lg border border-brown-700 py-2 text-sm text-brown-400 hover:border-brown-500 hover:text-white transition"
                    >
                      View {dayGroups.length - 10} more days ↓
                    </button>
                  )}
                  {showAllPrivate && dayGroups.length > 10 && (
                    <button
                      onClick={(e) => { keepCardInView(e); setShowAllPrivate(false); }}
                      className="mt-2 w-full rounded-lg border border-brown-700 py-2 text-sm text-brown-400 hover:border-brown-500 hover:text-white transition"
                    >
                      Show less ↑
                    </button>
                  )}
                </>
              );
            })()}
          </div>
        </div>
      </section>

      {/* Sticky group/pickup registration bar — one bar for everything
          currently selected across every age group and pickup combined,
          so it stays visible (and accurate) no matter which group card is
          expanded or which tab is showing. */}
      {groupPricing.count >= 1 && (
        <div className="fixed bottom-0 left-0 right-0 z-50 border-t border-brown-700 bg-brown-900 px-6 py-3 shadow-2xl">
          <div className="mx-auto flex max-w-5xl items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm font-semibold text-white truncate">
                {groupPricing.count} session{groupPricing.count !== 1 ? "s" : ""} = <span className="text-mesa-accent">${groupPricing.totalPrice}</span>
                <span className="text-brown-400 text-xs font-normal ml-1">per athlete</span>
              </p>
              {groupPricing.savings > 0 && (
                <p className="text-xs text-green-400">You save ${groupPricing.savings.toFixed(2)} total!</p>
              )}
            </div>
            <button
              onClick={openGroupRegistration}
              className="shrink-0 rounded bg-mesa-accent px-5 py-2 text-sm font-semibold text-white hover:bg-yellow-600"
            >
              Register
            </button>
          </div>
        </div>
      )}


      {/* Contact Footer */}
      <footer className="border-t border-brown-800 bg-mesa-dark py-12">
        <div className="mx-auto max-w-4xl px-6 text-center">
          <h2 className="font-[family-name:var(--font-oswald)] text-2xl font-bold tracking-wide">Get in Touch</h2>
          <div className="mt-4 space-y-1 text-brown-300">
            <p>
              <span className="font-semibold text-white">Call / Text:</span>{" "}
              <a href="tel:6315991280" className="hover:text-mesa-accent">(631) 599-1280</a>
            </p>
            <p>
              <span className="font-semibold text-white">Email:</span>{" "}
              <a href="mailto:artemios@mesabasketballtraining.com" className="hover:text-mesa-accent">
                artemios@mesabasketballtraining.com
              </a>
            </p>
          </div>
          <div className="mt-3 flex flex-col items-center gap-2">
            <a
              href="/my-bookings"
              className="text-sm text-mesa-accent hover:text-yellow-300"
            >
              My Bookings &mdash; Look Up Your Registrations
            </a>
            <a
              href="https://www.instagram.com/mesabasketballtraining"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Instagram"
              className="text-brown-400 hover:text-white transition"
            >
              <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <rect x="2" y="2" width="20" height="20" rx="5" ry="5" />
                <circle cx="12" cy="12" r="4" />
                <circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none" />
              </svg>
            </a>
          </div>
          <p className="mt-4 text-sm text-brown-600">
            &copy; 2025&ndash;{new Date().getFullYear()} Mesa Basketball Training LLC. All rights reserved.
          </p>
          <div className="mt-3 flex justify-center gap-8 text-sm">
            <a href="/privacy-policy" className="text-mesa-accent hover:text-yellow-300">Privacy Policy</a>
            <a href="/terms" className="text-mesa-accent hover:text-yellow-300">Terms &amp; Conditions</a>
          </div>
        </div>
      </footer>

      {/* Auth Prompt */}
      {authPrompt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-sm rounded-2xl bg-brown-900 p-8 shadow-2xl text-center">
            <div className="h-16 w-16 mx-auto mb-4 rounded-full bg-white overflow-hidden flex items-center justify-center">
              <img src="/logo.png" alt="Mesa Basketball" className="h-16 w-16 object-contain scale-125" />
            </div>
            <h2 className="font-[family-name:var(--font-oswald)] text-2xl font-bold text-white tracking-wide mb-2">
              ACCOUNT REQUIRED
            </h2>
            <p className="text-brown-300 text-sm mb-6 leading-relaxed">
              Create a free account to book a session. Your info saves automatically so booking is faster every time.
            </p>
            <div className="space-y-3">
              <a
                href="/signup?next=/schedule"
                className="block w-full rounded-lg bg-mesa-accent py-3 font-bold text-white hover:bg-mesa-accent/90 transition"
              >
                Create Account
              </a>
              <a
                href="/login?next=/schedule"
                className="block w-full rounded-lg border border-brown-600 py-3 font-semibold text-brown-300 hover:border-brown-400 hover:text-white transition"
              >
                Sign In
              </a>
              <button
                onClick={() => setAuthPrompt(false)}
                className="block w-full text-sm text-brown-500 hover:text-brown-300 pt-1"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Gender Mismatch Warning */}
      {showGenderWarning && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-sm rounded-2xl border border-yellow-700 bg-brown-900 p-6 shadow-2xl">
            <h3 className="text-lg font-bold text-yellow-400">Wrong Session?</h3>
            <p className="mt-2 text-sm text-brown-300">
              {(() => {
                const sessionGender = getModalSessionGender();
                const mismatched = kids.filter(
                  (k) =>
                    k.gender &&
                    ((sessionGender === "boys" && k.gender === "female") ||
                      (sessionGender === "girls" && k.gender === "male"))
                );
                const sessionLabel = sessionGender === "boys" ? "Boys" : "Girls";
                const athleteLabel = sessionGender === "boys" ? "Female" : "Male";
                if (mismatched.length === 1) {
                  return `${mismatched[0].name || "One of your athletes"} is registered as ${athleteLabel}, but this is a ${sessionLabel}-only session.`;
                }
                return `${mismatched.length} athletes are registered as ${athleteLabel} but this is a ${sessionLabel}-only session.`;
              })()}
            </p>
            <p className="mt-2 text-xs text-brown-500">
              Double-check you have the right session. Go back to change it, or continue if this is intentional.
            </p>
            <div className="mt-5 flex gap-3">
              <button
                onClick={() => setShowGenderWarning(false)}
                className="flex-1 rounded-lg bg-brown-700 px-4 py-2 text-sm text-brown-300 hover:bg-brown-600"
              >
                Go Back
              </button>
              <button
                onClick={() => { setShowGenderWarning(false); submitAfterNotices(); }}
                className="flex-1 rounded-lg bg-yellow-700 px-4 py-2 text-sm font-semibold text-white hover:bg-yellow-600"
              >
                Continue Anyway
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Package Trainer-Tier Mismatch Warning */}
      {showPackageTierWarning && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-sm rounded-2xl border border-yellow-700 bg-brown-900 p-6 shadow-2xl">
            <h3 className="text-lg font-bold text-yellow-400">This Won&apos;t Use Your Package</h3>
            <p className="mt-2 text-sm text-brown-300">
              You have an active package with one of our other trainers, but this session is with Artemios — it won&apos;t be covered. You&apos;d pay Artemios&apos;s regular rate instead.
            </p>
            <p className="mt-2 text-xs text-brown-500">
              To use your package, go back and book with your package trainer instead — or continue to book this session at full price.
            </p>
            <div className="mt-5 flex gap-3">
              <button
                onClick={() => setShowPackageTierWarning(false)}
                className="flex-1 rounded-lg bg-brown-700 px-4 py-2 text-sm text-brown-300 hover:bg-brown-600"
              >
                Go Back
              </button>
              <button
                onClick={() => { setShowPackageTierWarning(false); submitAfterNotices(); }}
                className="flex-1 rounded-lg bg-yellow-700 px-4 py-2 text-sm font-semibold text-white hover:bg-yellow-600"
              >
                Continue Anyway
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Coach Z NCAA Notice — informational only, never blocks booking */}
      {showCoachZNotice && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-sm rounded-2xl border border-yellow-700 bg-brown-900 p-6 shadow-2xl">
            <h3 className="text-lg font-bold text-yellow-400">A Quick Note About Coach Z</h3>
            <p className="mt-2 text-sm text-brown-300">{COACH_Z_NCAA_NOTICE_MESSAGE}</p>
            <div className="mt-5 flex gap-3">
              <button
                onClick={() => setShowCoachZNotice(false)}
                className="flex-1 rounded-lg bg-brown-700 px-4 py-2 text-sm text-brown-300 hover:bg-brown-600"
              >
                Choose a Different Trainer
              </button>
              <button
                onClick={() => { setShowCoachZNotice(false); submitAfterNotices(); }}
                className="flex-1 rounded-lg bg-yellow-700 px-4 py-2 text-sm font-semibold text-white hover:bg-yellow-600"
              >
                Continue Anyway
              </button>
            </div>
          </div>
        </div>
      )}

      {/* New gym heads-up — Diamond Charter */}
      {newGymNoticeDates && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-sm rounded-2xl border border-yellow-700 bg-brown-900 p-6 shadow-2xl">
            <h3 className="text-lg font-bold text-yellow-400">New Location for This Session</h3>
            <p className="mt-2 text-sm text-brown-300">
              {newGymNoticeDates.length > 1 ? `${newGymNoticeDates.length} of the sessions you're booking are` : "This session is"} at{" "}
              <span className="font-semibold text-white">Diamond Charter School</span>, not St. Paul&apos;s:
            </p>
            <a
              href={LOCATION_LINKS["Diamond Charter"].url}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-2 block rounded-lg bg-brown-800 px-3 py-2 text-sm font-semibold text-mesa-accent underline"
            >
              12 Westminster Rd, West Hempstead, NY 11552
            </a>
            <p className="mt-1 text-xs text-brown-400">About 3 minutes from St. Paul&apos;s.</p>
            {newGymNoticeDates.length > 1 && newGymNoticeDates.every(Boolean) && (
              <p className="mt-2 text-xs text-brown-300">At Diamond Charter: {newGymNoticeDates.join(" · ")}</p>
            )}
            <p className="mt-3 text-sm text-brown-300">
              Make sure to go to this address for {newGymNoticeDates.length > 1 ? "these sessions" : "this session"}. Not every session is at St. Paul&apos;s anymore, so check the location on each session you book.
            </p>
            {newGymContacts.length > 0 && (
              <p className="mt-2 text-sm text-brown-300">
                Trouble finding the gym? Text or call{" "}
                {newGymContacts.map((c, i) => (
                  <span key={c.phone}>
                    {i > 0 ? (i === newGymContacts.length - 1 ? " or " : ", ") : ""}
                    <span className="font-semibold text-white">{c.name}</span> at{" "}
                    <a href={`tel:${c.phone.replace(/[^\d+]/g, "")}`} className="font-semibold text-mesa-accent underline">{c.phone}</a>
                  </span>
                ))}
                .
              </p>
            )}
            <div className="mt-5 flex gap-3">
              <button
                onClick={() => setNewGymNoticeDates(null)}
                className="flex-1 rounded-lg bg-brown-700 px-4 py-2 text-sm text-brown-300 hover:bg-brown-600"
              >
                Go Back
              </button>
              <button
                onClick={() => {
                  setNewGymNoticeDates(null);
                  try { localStorage.setItem(newGymAckKey(), "1"); } catch { /* fine: they'll just see it again next time */ }
                  performSubmit();
                }}
                className="flex-1 rounded-lg bg-yellow-700 px-4 py-2 text-sm font-semibold text-white hover:bg-yellow-600"
              >
                Got It — Continue
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Registration Modal */}
      {modal.open && (() => {
        // Winter camp form: light-blue panel inside a candy-cane border.
        const festiveForm = modal.type === "camp" && isFestiveCamp(camps[modal.sessionIndex]);
        return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className={festiveForm ? "candy-stripe-thin w-full max-w-lg rounded-2xl p-[3px] shadow-2xl shadow-sky-400/20" : "contents"}>
          <div className={festiveForm
            ? "w-full max-h-[calc(90vh-6px)] overflow-y-auto rounded-[13px] bg-gradient-to-b from-[#3d7cab] via-[#24548c] to-[#1c3f7a] p-6"
            : "w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl bg-brown-900 p-6 shadow-2xl"}>
            <div className="flex items-center justify-between">
              <h3 className="text-xl font-bold">
                {modal.type === "camp"
                  ? "Camp Registration"
                  : modal.type === "weekly"
                    ? "Group Session Registration"
                    : "Book Private Session"}
              </h3>
              <button onClick={closeModal} className="text-2xl text-brown-400 hover:text-white">
                &times;
              </button>
            </div>
            <p className="mt-1 text-sm text-brown-400">{injectDayIntoDetails(modal.sessionDetails, modal.bookedDate)}</p>
            {modal.type === "private" && modal.bookedTrainer && (
              <p className="mt-1 text-sm text-brown-400">Trainer: {formatTrainerForDisplay(modal.bookedTrainer)}</p>
            )}
            {modal.type === "weekly" && modal.selectedGroupSessions?.[0]?.trainer && (
              <p className="mt-1 text-sm text-brown-400">Trainer: {formatTrainerForDisplay(modal.selectedGroupSessions[0].trainer)}</p>
            )}

            {/* Camp day selector */}
            {modal.type === "camp" && !submitResult?.success && (() => {
              const camp = camps[modal.sessionIndex];
              if (!camp?.campDays?.length) return null;
              const earlyBird = isEarlyBirdActive(camp);
              const fullOnly = isFullCampOnly(camp);
              const selectedCount = campSelectedDays.size;
              const totalDays = camp.campDays.length;
              const price = calcCampPrice(selectedCount, totalDays, camp, kids.length);
              return (
                <div className="mt-3 rounded-lg border border-brown-700 bg-brown-800/50 p-4">
                  <p className="text-xs font-semibold text-brown-300 mb-2">{fullOnly ? `Full ${totalDays}-day camp:` : "Select the days you\u2019d like to attend:"}</p>
                  <div className="space-y-2">
                    {camp.campDays.filter((day) => isFutureCampDay(day, camp.time)).map((day) => {
                      const dayStartTime = camp.time.split("-")[0]?.trim() || camp.time;
                      const enrolled = groupEnrollment[`${day}|${dayStartTime}|${camp.name}`] || 0;
                      const spotsLeft = camp.maxSpots - enrolled;
                      const dayFull = spotsLeft <= 0;
                      return (
                        <label key={day} className={`flex items-center gap-3 ${dayFull ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}>
                          <input
                            type="checkbox"
                            checked={campSelectedDays.has(day)}
                            disabled={dayFull || fullOnly}
                            onChange={(e) => {
                              if (dayFull || fullOnly) return;
                              setCampSelectedDays((prev) => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(day); else next.delete(day);
                                return next;
                              });
                            }}
                            className="h-4 w-4 rounded accent-mesa-accent"
                          />
                          <span className="text-sm text-white flex-1">{fmtDate(day)}</span>
                          <span className={`text-xs font-medium ${dayFull ? "text-red-400" : "text-yellow-400"}`}>
                            {dayFull ? "Full" : spotsLeft <= 3 ? `${spotsLeft} spot${spotsLeft !== 1 ? "s" : ""} left` : ""}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                  {selectedCount > 0 && (
                    <div className="mt-3 border-t border-brown-700 pt-3">
                      <p className="text-sm font-semibold text-mesa-accent">
                        {selectedCount === totalDays ? `All ${totalDays} days` : `${selectedCount} day${selectedCount !== 1 ? "s" : ""}`}: {price}
                        {selectedCount === totalDays && earlyBird && camp.earlyBirdPrice && (
                          <span className="ml-2 text-xs text-green-400">(Early Bird{earlyBirdEndsLabel(camp) && ` — ends ${earlyBirdEndsLabel(camp)}`})</span>
                        )}
                      </p>
                      {selectedCount < totalDays && camp.dropInPrice && (
                        <p className="text-xs text-brown-400 mt-0.5">
                          Drop-in rate: {fmtPrice(camp.dropInPrice)}/day &bull; All {totalDays} days: {earlyBird && camp.earlyBirdPrice ? `${camp.earlyBirdPrice} (EB) / ${camp.price}` : camp.price}
                        </p>
                      )}
                    </div>
                  )}
                  <p className="mt-2 text-[11px] text-brown-300">
                    24-hour cancellation policy applies.
                  </p>
                  {selectedCount === 0 && !fullOnly && (
                    <p className="mt-2 text-xs text-yellow-500">Select at least one day to continue.</p>
                  )}
                </div>
              );
            })()}

            {/* Weekly sessions list */}
            {modal.type === "weekly" && modal.selectedGroupSessions && modal.selectedGroupSessions.length > 0 && !submitResult?.success && (() => {
              const multiGroup = new Set(modal.selectedGroupSessions.map((s) => s.group)).size > 1;
              const itemizedBreakdown = multiGroup ? calcWeeklyGroupBreakdown(modal.selectedGroupSessions, kids.length) : null;
              return (
                <div className="mt-3 rounded-lg border border-brown-700 bg-brown-800/50 p-3">
                  <p className="text-xs font-semibold text-brown-300 mb-2">Selected dates:</p>
                  <div className="space-y-1">
                    {modal.selectedGroupSessions.map((s, i) => {
                      return (
                        <p key={i} className="text-xs text-brown-400">
                          {multiGroup ? `${displayGroupLabel(s.group, activeGroup)} — ` : ""}
                          {fmtDateShort(s.date)} &bull; {s.startTime}-{s.endTime} &bull; <LocationLink location={s.location} />
                        </p>
                      );
                    })}
                  </div>
                  <div className="mt-3 border-t border-brown-700 pt-2">
                    {itemizedBreakdown && itemizedBreakdown.items.length > 1 && (
                      <div className="mb-2 space-y-0.5">
                        {itemizedBreakdown.items.map((it) => (
                          <p key={it.group} className="text-xs text-brown-400 flex justify-between">
                            <span>{it.group}{it.count > 1 ? ` x${it.count}` : ""}</span>
                            <span>${it.subtotal.toFixed(2)}</span>
                          </p>
                        ))}
                      </div>
                    )}
                    <p className="text-sm font-semibold text-mesa-accent">
                      Total: ${(modal.weeklyTotalPrice || 0) * kids.length}
                      {modal.weeklySavings && modal.weeklySavings > 0 ? (
                        <span className="ml-2 text-xs text-green-400">
                          (You save ${modal.weeklySavings * kids.length}!)
                        </span>
                      ) : null}
                    </p>
                    {kids.length > 1 && (
                      <p className="text-xs text-brown-400 mt-0.5">${modal.weeklyTotalPrice} &times; {kids.length} athletes</p>
                    )}
                  </div>
                </div>
              );
            })()}

            {/* Cross-sell: an adjacent pickup/skills session right before or after this one */}
            {modal.type === "weekly" && companionSessions.length > 0 && !submitResult?.success && (() => {
              const companionIsPickup = companionSessions[0].group.toLowerCase().includes("pickup");
              const companionLabel = companionIsPickup ? companionSessions[0].group : `${companionSessions[0].group} Skills Session`;
              return (
              <div className="mt-3 rounded-lg border-2 border-mesa-accent bg-mesa-accent/10 p-3">
                <p className="text-sm font-bold text-mesa-accent">
                  {companionIsPickup
                    ? "Also sign up for Pickup after your session?"
                    : `Sign up for the ${companionLabel} before Pickup?`}
                </p>
                <p className="mt-1 text-xs font-bold text-brown-100">
                  {companionLabel} &bull; {fmtDateShort(companionSessions[0].date)} &bull; {companionSessions[0].startTime}-{companionSessions[0].endTime} &bull; <LocationLink location={companionSessions[0].location} />
                  {companionSessions.length > 1 ? ` — ${companionSessions.length} sessions` : ""}
                </p>
                <p className="mt-1 text-sm font-bold text-white">
                  +${companionBreakdown.total.toFixed(2)}
                  {kids.length > 1 || companionSessions.length > 1 ? (
                    <span className="ml-1 text-xs font-normal text-brown-300">
                      (${companionSessions[0].price}{companionSessions.length > 1 ? ` × ${companionSessions.length} sessions` : ""}{kids.length > 1 ? ` × ${kids.length} athletes` : ""})
                    </span>
                  ) : null}
                </p>
                <button
                  type="button"
                  onClick={addCompanionSessions}
                  className="mt-2 rounded bg-mesa-accent px-3 py-1.5 text-xs font-bold text-mesa-dark hover:opacity-90"
                >
                  Add to booking — ${companionBreakdown.total.toFixed(2)}
                </button>
              </div>
              );
            })()}

            {submitResult?.success ? (
              <div className="mt-6 rounded-lg bg-green-900/50 p-4 text-center">
                <p className="text-lg font-semibold text-green-400">{submitResult.message}</p>
                {calendarSessions.length > 0 && (
                  <div className="mt-3 flex flex-wrap justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => downloadICS(calendarSessions)}
                      className="inline-flex items-center rounded px-3 py-1.5 text-xs font-semibold text-white transition" style={{ background: "#3a3a3a" }}
                    >
                      Add to Apple Calendar
                    </button>
                    <a
                      href={buildGoogleCalUrl(calendarSessions[0])}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center rounded px-3 py-1.5 text-xs font-semibold text-white transition" style={{ background: "#1a73e8" }}
                    >
                      Add to Google Calendar
                    </a>
                  </div>
                )}
                <button onClick={closeModal} className="mt-4 rounded bg-brown-700 px-4 py-2 text-sm hover:bg-brown-600">
                  Close
                </button>
              </div>
            ) : (
              <form onSubmit={handleSubmit} className="mt-4 space-y-4">
                <div>
                  <label className="mb-1 block text-sm font-medium text-brown-300">Parent / Guardian Name <span className="text-red-500">*</span></label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      type="text"
                      required
                      placeholder="First name"
                      value={firstName}
                      onChange={(e) => setFirstName(e.target.value)}
                      className="w-full rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none"
                    />
                    <input
                      type="text"
                      required
                      placeholder="Last name"
                      value={lastName}
                      onChange={(e) => setLastName(e.target.value)}
                      className="w-full rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none"
                    />
                  </div>
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium text-brown-300">Email <span className="text-red-500">*</span></label>
                  <input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="w-full rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium text-brown-300">Phone <span className="text-red-500">*</span></label>
                  <input
                    type="tel"
                    required
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    className="w-full rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none"
                  />
                </div>

                <div>
                  {(() => {
                    const campForLimit = camps[modal.sessionIndex];
                    const dayStart = campForLimit?.time.split("-")[0]?.trim() || campForLimit?.time || "";
                    const campMaxKids = campForLimit
                      ? campSelectedDays.size > 0
                        ? Math.min(...Array.from(campSelectedDays).map((day) => {
                            const enrolled = groupEnrollment[`${day}|${dayStart}|${campForLimit.name}`] || 0;
                            return Math.max(0, campForLimit.maxSpots - enrolled);
                          }))
                        : campForLimit.maxSpots
                      : 8;
                    return (
                      <div className="mb-2 flex items-center justify-between">
                        <label className="text-sm font-medium text-brown-300">Player(s) <span className="text-red-500">*</span></label>
                        {kids.length < campMaxKids ? (
                          availableSavedAthletes.length > 0 ? (
                            <select
                              value=""
                              onChange={(e) => {
                                if (e.target.value === "__new__") addKid();
                                else {
                                  const sa = availableSavedAthletes.find((a) => a.id === e.target.value);
                                  if (sa) addSavedAthlete(sa);
                                }
                              }}
                              className="text-sm rounded border border-brown-700 bg-brown-800 text-mesa-accent px-2 py-1 focus:border-mesa-accent focus:outline-none"
                            >
                              <option value="" disabled>+ Add athlete...</option>
                              {availableSavedAthletes.map((a) => (
                                <option key={a.id || a.name} value={a.id}>{a.name}</option>
                              ))}
                              <option value="__new__">+ New athlete</option>
                            </select>
                          ) : (
                            <button type="button" onClick={addKid} className="text-sm text-mesa-accent hover:text-yellow-300">
                              + Add another player
                            </button>
                          )
                        ) : (
                          <span className="text-xs text-yellow-500">Max {campMaxKids} athlete{campMaxKids !== 1 ? "s" : ""} (spots available)</span>
                        )}
                      </div>
                    );
                  })()}
                  {kids.map((kid, i) => {
                    const isExpanded = expandedKids.has(i) || !kid.firstName?.trim() || !kid.lastName?.trim() || !kid.dob || !kid.grade || !kid.gender;
                    return (
                    <div key={i} className="flex flex-col gap-2 pb-2">
                      {isExpanded ? (
                        <div
                          onClick={() => collapseKid(i)}
                          className="rounded-lg border-2 border-mesa-accent bg-brown-800 p-3 shadow-lg shadow-black/30 space-y-2 cursor-pointer"
                        >
                          {kids.length > 1 && (
                            <div className="flex justify-end -mt-1 -mr-1">
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); removeKid(i); }}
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
                                  value={kid.firstName || ""}
                                  onChange={(e) => updateKidName(i, "first", e.target.value)}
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
                                  value={kid.lastName || ""}
                                  onChange={(e) => updateKidName(i, "last", e.target.value)}
                                  onClick={(e) => e.stopPropagation()}
                                  className="w-full rounded-lg border border-mesa-accent/40 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none"
                                />
                              </div>
                            </div>
                            <div>
                              <label className="mb-1 block text-xs text-brown-300">Date of Birth <span className="text-red-500">*</span></label>
                              <DobInput value={kid.dob} onChange={(v) => updateKid(i, "dob", v)} required />
                            </div>
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                              <div>
                                <label className="mb-1 block text-xs text-brown-300">Grade <span className="text-red-500">*</span></label>
                                <select
                                  required
                                  value={kid.grade}
                                  onChange={(e) => updateKid(i, "grade", e.target.value)}
                                  onClick={(e) => e.stopPropagation()}
                                  className="w-full rounded-lg border border-mesa-accent/40 bg-brown-800 px-3 py-2 text-white text-sm focus:border-mesa-accent focus:outline-none"
                                >
                                  <option value="">Select grade...</option>
                                  {/* Every grade, whatever the group: a younger player can be
                                      placed with an older group, and their real grade is what
                                      should be recorded. */}
                                  {ALL_GRADES.map((g) => (
                                    <option key={g.value} value={g.value}>{g.label}</option>
                                  ))}
                                </select>
                              </div>
                              <div>
                                <label className="mb-1 block text-xs text-brown-300">Gender <span className="text-red-500">*</span></label>
                                <select
                                  required
                                  value={kid.gender}
                                  onChange={(e) => updateKid(i, "gender", e.target.value)}
                                  onClick={(e) => e.stopPropagation()}
                                  className="w-full rounded-lg border border-mesa-accent/40 bg-brown-800 px-3 py-2 text-white text-sm focus:border-mesa-accent focus:outline-none"
                                >
                                  <option value="">Select...</option>
                                  <option value="male">Male</option>
                                  <option value="female">Female</option>
                                </select>
                              </div>
                            </div>
                          </div>
                          {kid.name && (
                            <div className="flex justify-end pt-1">
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); toggleKidExpanded(i); }}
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
                            onClick={() => toggleKidExpanded(i)}
                            className="flex flex-1 h-7 items-center gap-2 text-sm text-white text-left"
                          >
                            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="text-mesa-accent shrink-0">
                              <polyline points="6 9 12 15 18 9" />
                            </svg>
                            <span className="font-medium whitespace-nowrap">{kid.name || "Player"}</span>
                            {kid.grade && <span className="text-brown-300 text-xs whitespace-nowrap">Grade {kid.grade}</span>}
                          </button>
                          {kids.length > 1 && (
                            <button
                              type="button"
                              onClick={() => removeKid(i)}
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

                {/* Referral Code — only shown to first-time clients */}
                {REFERRAL_PROGRAM_ENABLED && !isReturningClient && (modal.type === "private" || modal.type === "group-private" || modal.type === "weekly" || modal.type === "camp") && (
                  <div>
                    <div className="mb-1 flex items-center gap-2">
                      <label className="text-sm font-medium text-brown-300">Referral Code <span className="text-brown-500 font-normal">(optional)</span></label>
                      <button
                        type="button"
                        onClick={() => setShowReferralInfo((v) => !v)}
                        className="flex h-4 w-4 items-center justify-center rounded-full border border-brown-500 text-brown-400 hover:border-mesa-accent hover:text-mesa-accent text-[10px] font-bold leading-none"
                        aria-label="Referral code info"
                      >
                        i
                      </button>
                    </div>
                    {showReferralInfo && (
                      <div className="mb-2 rounded-lg border border-brown-700 bg-brown-900 p-3 text-xs text-brown-300">
                        <div className="flex items-start justify-between gap-2 mb-1">
                          <p className="font-semibold text-white">Referral Code</p>
                          <button
                            type="button"
                            onClick={() => setShowReferralInfo(false)}
                            className="text-brown-400 hover:text-white leading-none text-sm"
                            aria-label="Close"
                          >
                            &times;
                          </button>
                        </div>
                        <p>If a Mesa family sent you here, enter their code and they&apos;ll earn a half-off private session as a thank you. New members also get a half-off session just for joining — it&apos;s our way of saying welcome.</p>
                      </div>
                    )}
                    <input
                      type="text"
                      value={referralCode}
                      onChange={(e) => { setReferralCode(e.target.value.toUpperCase()); setReferralCodeError(""); }}
                      onBlur={async (e) => {
                        const code = e.target.value;
                        if (!code.trim()) return;
                        setReferralCodeChecking(true);
                        setReferralCodeError(await checkReferralCode(code, email, phone));
                        setReferralCodeChecking(false);
                      }}
                      placeholder="e.g. SMITH-MESA"
                      className={`w-full rounded-lg border bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:outline-none ${referralCodeError ? "border-red-500" : "border-brown-700 focus:border-mesa-accent"}`}
                    />
                    {referralCodeChecking && <p className="mt-1 text-xs text-brown-500">Checking code…</p>}
                    {referralCodeError && <p className="mt-1 text-xs text-red-400">{referralCodeError}</p>}
                  </div>
                )}

                {/* Referral Credit — shown for returning clients booking private sessions */}
                {REFERRAL_CREDIT_REDEMPTION_ENABLED && isReturningClient && (modal.type === "private" || modal.type === "group-private") && (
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
                        <button
                          type="button"
                          onClick={() => setUseReferralCredit(true)}
                          className="shrink-0 rounded-lg bg-green-800 hover:bg-green-700 px-3 py-1.5 text-xs font-medium text-green-200 transition"
                        >
                          Use 1 Credit
                        </button>
                      )}
                      {useReferralCredit && (
                        <button
                          type="button"
                          onClick={() => setUseReferralCredit(false)}
                          className="shrink-0 text-xs text-brown-400 hover:text-white transition"
                        >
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

                {/* Account Credit — dollar-value credit (e.g. from a partial camp cancellation),
                    applies to any booking type, unlike the private-only referral credit above */}
                {accountCreditBalance !== null && accountCreditBalance > 0 && (
                  <div className="rounded-lg border border-blue-700 bg-blue-900/20 px-4 py-3 transition">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-blue-300">Account Credit</p>
                        <p className="text-xs mt-0.5 text-blue-400">
                          ${accountCreditBalance} available
                          {applyAccountCredit ? " — will be applied to this booking" : ""}
                        </p>
                      </div>
                      {applyAccountCredit ? (
                        <button
                          type="button"
                          onClick={() => setApplyAccountCredit(false)}
                          className="shrink-0 text-xs text-brown-400 hover:text-white transition"
                        >
                          Remove
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setApplyAccountCredit(true)}
                          className="shrink-0 rounded-lg bg-blue-800 hover:bg-blue-700 px-3 py-1.5 text-xs font-medium text-blue-200 transition"
                        >
                          Apply Credit
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {/* Group session price summary */}
                {modal.type === "weekly" && (modal.weeklyTotalPrice || 0) > 0 && (
                  <div className="rounded-lg bg-brown-800/50 px-4 py-3 text-sm">
                    <div className="flex items-center justify-between">
                      <span className="text-brown-300">Session total</span>
                      <span className="font-bold text-mesa-accent">${(modal.weeklyTotalPrice || 0) * kids.length}</span>
                    </div>
                    <p className="mt-0.5 text-xs text-brown-500">
                      ${modal.weeklyTotalPrice}/player · {kids.length} player{kids.length !== 1 ? "s" : ""}
                      {(modal.weeklySavings || 0) > 0 && (
                        <span className="ml-1 text-green-400"> — you save ${(modal.weeklySavings || 0) * kids.length}!</span>
                      )}
                    </p>
                  </div>
                )}

                {/* Upsell prompt */}
                {upsellOptions.length > 0 && upsellExtra === 0 && (
                  <div className="rounded-lg border border-green-800/50 bg-green-900/20 p-4">
                    <p className="text-sm font-semibold text-green-400">
                      Extend your session?
                    </p>
                    <p className="mt-1 text-xs text-brown-300">
                      Add extra time at half price. More reps, more progress — same session.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      {upsellOptions.map((opt) => {
                        const extraCost = getPrivatePrice(opt.extraMins, isGroupRate || kids.length >= 4 ? 4 : 1, getTrainerTier(modal.bookedTrainer)) * 0.5;
                        return (
                          <button
                            key={opt.extraMins}
                            type="button"
                            onClick={() => setUpsellExtra(opt.extraMins)}
                            className="rounded bg-green-800/40 px-3 py-2 text-sm text-green-300 hover:bg-green-800/60"
                          >
                            +{opt.extraMins} min (+{formatPrice(extraCost)})
                          </button>
                        );
                      })}
                      <button
                        type="button"
                        onClick={() => {
                          setHideUpsell(true);
                          localStorage.setItem("mesa_hide_upsell", "true");
                        }}
                        className="text-xs text-brown-500 hover:text-brown-400 self-center ml-2"
                      >
                        Don&apos;t show this again
                      </button>
                    </div>
                  </div>
                )}

                {upsellExtra > 0 && (
                  <div className="flex items-center justify-between rounded-lg bg-green-900/20 px-4 py-2">
                    <p className="text-sm text-green-400">
                      +{upsellExtra} min added at 50% off
                    </p>
                    <button
                      type="button"
                      onClick={() => setUpsellExtra(0)}
                      className="text-xs text-brown-500 hover:text-red-400"
                    >
                      Remove
                    </button>
                  </div>
                )}

                {(modal.type === "private" || modal.type === "group-private") && recurringWeeks.length > 0 && (
                  <div>
                    <label className="mb-2 block text-sm font-medium text-brown-300">
                      Repeat weekly?
                    </label>
                    <div className="space-y-2 rounded-lg border border-brown-700 bg-brown-800/50 p-3">
                      {(showAllRecurring ? recurringWeeks : recurringWeeks.slice(0, 3)).map((week, wi) => {
                        const diffLocation = week.location !== modal.bookedLocation;
                        return (
                          <div key={wi} className="flex items-center justify-between gap-2 text-sm">
                            <label className="flex min-w-0 flex-1 items-center gap-2 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={week.selected}
                                onChange={() =>
                                  setRecurringWeeks((prev) =>
                                    prev.map((w, i) =>
                                      i === wi ? { ...w, selected: !w.selected } : w
                                    )
                                  )
                                }
                                className="shrink-0 rounded border-brown-600 accent-mesa-accent"
                              />
                              <span className="truncate text-brown-300">
                                {fmtDate(week.date)}{" "}
                                <span className={diffLocation ? "text-mesa-accent font-medium" : "text-brown-500"}>
                                  ({week.location})
                                </span>
                              </span>
                            </label>
                            {week.availableTrainers.length > 1 ? (
                              <select
                                value={week.trainer}
                                onChange={(e) =>
                                  setRecurringWeeks((prev) =>
                                    prev.map((w, i) =>
                                      i === wi ? { ...w, trainer: e.target.value } : w
                                    )
                                  )
                                }
                                className="shrink-0 rounded border border-brown-700 bg-brown-800 px-1.5 py-0.5 text-xs text-white focus:border-mesa-accent focus:outline-none"
                              >
                                {week.availableTrainers.map((t) => (
                                  <option key={t} value={t}>{formatTrainerForDisplay(t)}</option>
                                ))}
                              </select>
                            ) : (
                              <span className="shrink-0 text-xs text-brown-500">
                                {week.trainer ? formatTrainerForDisplay(week.trainer) : "TBD"}
                              </span>
                            )}
                          </div>
                        );
                      })}
                      {!showAllRecurring && recurringWeeks.length > 3 && (
                        <button
                          type="button"
                          onClick={() => setShowAllRecurring(true)}
                          className="mt-1 w-full border-t border-brown-600 pt-2 text-center text-xs text-mesa-accent hover:text-yellow-300"
                        >
                          View more weeks ↓
                        </button>
                      )}
                      {showAllRecurring && recurringWeeks.length > 3 && (
                        <button
                          type="button"
                          onClick={(e) => { keepCardInView(e); setShowAllRecurring(false); }}
                          className="mt-1 w-full border-t border-brown-600 pt-2 text-center text-xs text-mesa-accent hover:text-yellow-300"
                        >
                          Show less ↑
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {(modal.type === "private" || modal.type === "group-private") && (
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => setIsGroupRate(false)}
                      className={`flex-1 rounded-lg border px-3 py-2 text-sm font-medium transition ${
                        !isGroupRate && kids.length < 4
                          ? "border-mesa-accent bg-mesa-accent/20 text-mesa-accent"
                          : "border-brown-700 text-brown-400 hover:border-brown-500"
                      }`}
                    >
                      Private (${PRIVATE_RATE_BY_TIER[getTrainerTier(modal.bookedTrainer)]}/hr)
                      <span className="block text-xs font-normal">Up to 3 players</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsGroupRate(true)}
                      className={`flex-1 rounded-lg border px-3 py-2 text-sm font-medium transition ${
                        isGroupRate || kids.length >= 4
                          ? "border-mesa-accent bg-mesa-accent/20 text-mesa-accent"
                          : "border-brown-700 text-brown-400 hover:border-brown-500"
                      }`}
                    >
                      Group (${GROUP_PRIVATE_RATE_BY_TIER[getTrainerTier(modal.bookedTrainer)]}/hr)
                      <span className="block text-xs font-normal">4+ players</span>
                    </button>
                  </div>
                )}

                {creditEstimate && creditEstimate.items.length > 0 && (
                  <div className="rounded-lg bg-brown-800 px-4 py-3 text-sm space-y-1.5">
                    {creditEstimate.items.map((item, i) => (
                      <div key={i} className="flex items-center justify-between gap-3">
                        <span className="text-brown-300">{item.label}</span>
                        <span className="text-white shrink-0">{formatPrice(item.amount)}</span>
                      </div>
                    ))}
                    {orderRemainder > 0 && (
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-brown-300">{serviceFeeItemName(orderRemainder)}</span>
                        <span className="text-white shrink-0">{serviceFeeLabel(orderRemainder)}</span>
                      </div>
                    )}
                    {creditAppliedToOrder > 0 && (
                      <div className="flex items-center justify-between gap-3 text-blue-400">
                        <span>Account Credit</span>
                        <span className="shrink-0">-{formatPrice(creditAppliedToOrder)}</span>
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-3 border-t border-brown-700 pt-1.5 mt-1.5 font-semibold">
                      <span className="text-white">Total Due</span>
                      <span className="text-mesa-accent">{formatPrice(orderTotalDue)}</span>
                    </div>
                  </div>
                )}

                {submitResult && !submitResult.success && (
                  <p className="text-sm text-red-400">{submitResult.message}</p>
                )}

                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={smsConsent}
                    onChange={(e) => setSmsConsent(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-brown-600 accent-mesa-accent"
                  />
                  <span className="text-xs text-brown-400 leading-relaxed">
                    I agree to receive SMS text messages from Mesa Basketball Training including session reminders, schedule updates, and booking confirmations. Message frequency varies (approx. weekly). Msg &amp; data rates may apply. Reply STOP to cancel, HELP for help. See our{" "}
                    <a href="/terms" className="underline hover:text-mesa-accent">Terms</a>{" "}and{" "}
                    <a href="/privacy-policy" className="underline hover:text-mesa-accent">Privacy Policy</a>.
                  </span>
                </label>

                <button
                  type="submit"
                  disabled={submitting || (modal.type === "camp" && camps[modal.sessionIndex]?.campDays?.length > 0 && campSelectedDays.size === 0)}
                  className="w-full rounded-lg bg-mesa-accent py-3 font-semibold text-white transition hover:bg-yellow-600 disabled:opacity-50"
                >
                  {submitting
                    ? "Submitting..."
                    : modal.type === "private" || modal.type === "group-private" || modal.type === "weekly" || modal.type === "camp"
                      ? (creditEstimate
                          ? (noPaymentNeeded ? `Confirm Booking — $0 Due` : `Continue to Payment — ${formatPrice(orderTotalDue)} Due`)
                          : (noPaymentNeeded ? "Confirm Booking" : "Continue to Payment"))
                      : "Confirm Registration"}
                </button>
              </form>
            )}
          </div>
          </div>
        </div>
        );
      })()}

      {/* Package Enrollment Modal */}
      {pkgModal.open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-2xl bg-brown-900 p-6 shadow-2xl">
            <div className="flex items-center justify-between">
              <h3 className="text-xl font-bold">
                {pkgModal.packageType}-Session Package
              </h3>
              <button onClick={() => setPkgModal((m) => ({ ...m, open: false }))} className="text-2xl text-brown-400 hover:text-white">&times;</button>
            </div>
            <p className="mt-1 text-sm text-brown-400">
              {pkgAmountToCharge > 0
                ? <>${pkgTotalPrice} + {serviceFeeLabel(pkgAmountToCharge)} service fee{isPercentServiceFee(pkgAmountToCharge) ? ` (${SERVICE_FEE_PERCENT_TEXT})` : ""} — paid securely by card via Stripe{pkgCreditApplied > 0 ? ` after $${pkgCreditApplied} account credit` : ""}</>
                : <>${pkgTotalPrice} — fully covered by account credit, no card needed</>}
            </p>

            <div className="mt-3">
              <label className="mb-1 block text-sm font-medium text-brown-300">Trainer</label>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  disabled={!ARTEMIOS_PACKAGES_AVAILABLE}
                  onClick={() => ARTEMIOS_PACKAGES_AVAILABLE && setPkgModal((m) => ({ ...m, trainerTier: "artemios" }))}
                  title={ARTEMIOS_PACKAGES_AVAILABLE ? "" : "Artemios isn't currently taking new package enrollments — check back soon"}
                  className={`flex-1 rounded-lg border px-3 py-2 text-sm font-medium transition ${
                    !ARTEMIOS_PACKAGES_AVAILABLE
                      ? "cursor-not-allowed border-brown-800 bg-brown-900/50 text-brown-600 opacity-60"
                      : pkgModal.trainerTier === "artemios"
                        ? "border-mesa-accent bg-mesa-accent/20 text-mesa-accent"
                        : "border-brown-700 text-brown-400 hover:border-brown-500"
                  }`}
                >
                  {OWNER_TRAINER_NAME}
                  <span className="block text-xs font-normal">${packagePrice(pkgModal.packageType || 4, "artemios")}{ARTEMIOS_PACKAGES_AVAILABLE ? "" : " — unavailable"}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPkgModal((m) => ({ ...m, trainerTier: "other" }))}
                  className={`flex-1 rounded-lg border px-3 py-2 text-sm font-medium transition ${
                    pkgModal.trainerTier === "other"
                      ? "border-mesa-accent bg-mesa-accent/20 text-mesa-accent"
                      : "border-brown-700 text-brown-400 hover:border-brown-500"
                  }`}
                >
                  {SUBSTITUTE_TRAINER_LABEL}
                  <span className="block text-xs font-normal">${packagePrice(pkgModal.packageType || 4, "other")}</span>
                </button>
              </div>
              <p className="mt-1.5 text-xs text-brown-500">
                {pkgModal.trainerTier === "artemios"
                  ? "Every session in this package will be with Artemios."
                  : "Sessions can be booked with any part-time trainer who has an open slot — not locked to one person."}
              </p>
              {(() => {
                const packageType = pkgModal.packageType || 4;
                const normally = PRIVATE_RATE_BY_TIER[pkgModal.trainerTier] * packageType;
                const price = packagePrice(packageType, pkgModal.trainerTier);
                const savings = normally - price;
                const pct = Math.round((1 - price / normally) * 100);
                return (
                  <div className="mt-3 rounded-lg bg-brown-800/50 p-3 space-y-0.5 text-center">
                    <p className="text-xs text-brown-500">Normally <span className="line-through">${normally}</span></p>
                    <p className="text-sm font-semibold text-green-400">Save ${savings} — {pct}% off</p>
                    <p className="text-xs text-brown-400">${(price / packageType).toFixed(2)} per session</p>
                  </div>
                );
              })()}
            </div>

            {pkgAccountCreditBalance !== null && pkgAccountCreditBalance > 0 && (
              <div className="mt-3 rounded-lg border border-blue-700 bg-blue-900/20 px-4 py-3 transition">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-blue-300">Account Credit</p>
                    <p className="text-xs mt-0.5 text-blue-400">
                      ${pkgAccountCreditBalance} available
                      {pkgApplyAccountCredit ? " — will be applied to this package" : ""}
                    </p>
                  </div>
                  {pkgApplyAccountCredit ? (
                    <button
                      type="button"
                      onClick={() => setPkgApplyAccountCredit(false)}
                      className="shrink-0 text-xs text-brown-400 hover:text-white transition"
                    >
                      Remove
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setPkgApplyAccountCredit(true)}
                      className="shrink-0 rounded-lg bg-blue-800 hover:bg-blue-700 px-3 py-1.5 text-xs font-medium text-blue-200 transition"
                    >
                      Apply Credit
                    </button>
                  )}
                </div>
              </div>
            )}

            {pkgResult?.success ? (
              <div className="mt-6 rounded-lg bg-green-900/50 p-4 text-center">
                <p className="text-base font-semibold text-green-400">{pkgResult.message}</p>
                <button onClick={() => setPkgModal((m) => ({ ...m, open: false }))} className="mt-4 rounded bg-brown-700 px-4 py-2 text-sm hover:bg-brown-600">Close</button>
              </div>
            ) : (
              <form onSubmit={handlePackageSubmit} className="mt-4 space-y-4">
                <div>
                  <label className="mb-1 block text-sm font-medium text-brown-300">Your Name <span className="text-red-500">*</span></label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input type="text" required placeholder="First name" value={pkgFirstName} onChange={e => setPkgFirstName(e.target.value)} className="w-full rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none" />
                    <input type="text" required placeholder="Last name" value={pkgLastName} onChange={e => setPkgLastName(e.target.value)} className="w-full rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none" />
                  </div>
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium text-brown-300">Email <span className="text-red-500">*</span></label>
                  <input type="email" required value={pkgEmail} onChange={e => setPkgEmail(e.target.value)} className="w-full rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none" />
                </div>
                <div>
                  <label className="mb-1 block text-sm font-medium text-brown-300">Phone <span className="text-red-500">*</span></label>
                  <input type="tel" required value={pkgPhone} onChange={e => setPkgPhone(e.target.value)} className="w-full rounded-lg border border-brown-700 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none" />
                </div>
                <div className="rounded-lg border border-brown-700 bg-brown-800/50 px-3 py-2">
                  <p className="text-sm font-medium text-brown-200">Good for {PACKAGE_DAYS} days: today through {pkgLastDayLabel}</p>
                  <p className="mt-1 text-xs text-brown-500">
                    All {pkgModal.packageType || 4} sessions must be used by {pkgLastDayLabel} — they expire after that and won&apos;t carry over.
                  </p>
                </div>
                {REFERRAL_PROGRAM_ENABLED && !isReturningClient && (
                  <div>
                    <label className="mb-1 block text-sm font-medium text-brown-300">Referral Code <span className="text-brown-500 font-normal">(optional)</span></label>
                    <input
                      type="text"
                      value={pkgReferralCode}
                      onChange={(e) => { setPkgReferralCode(e.target.value.toUpperCase()); setPkgReferralCodeError(""); }}
                      onBlur={async (e) => {
                        const code = e.target.value;
                        if (!code.trim()) return;
                        setPkgReferralCodeChecking(true);
                        setPkgReferralCodeError(await checkReferralCode(code, pkgEmail, pkgPhone));
                        setPkgReferralCodeChecking(false);
                      }}
                      placeholder="e.g. SMITH-MESA"
                      className={`w-full rounded-lg border bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:outline-none ${pkgReferralCodeError ? "border-red-500" : "border-brown-700 focus:border-mesa-accent"}`}
                    />
                    {pkgReferralCodeChecking && <p className="mt-1 text-xs text-brown-500">Checking code…</p>}
                    {pkgReferralCodeError && <p className="mt-1 text-xs text-red-400">{pkgReferralCodeError}</p>}
                  </div>
                )}
                <div>
                  {(() => {
                    const groupMaxSpots = modal.selectedGroupSessions?.[0]?.maxSpots ?? 8;
                    return (
                      <div className="mb-2 flex items-center justify-between">
                        <label className="text-sm font-medium text-brown-300">Player(s) <span className="text-red-500">*</span></label>
                        {kids.length < groupMaxSpots ? (
                          availableSavedAthletes.length > 0 ? (
                            <select
                              value=""
                              onChange={(e) => {
                                if (e.target.value === "__new__") addKid();
                                else {
                                  const sa = availableSavedAthletes.find((a) => a.id === e.target.value);
                                  if (sa) addSavedAthlete(sa);
                                }
                              }}
                              className="text-sm rounded border border-brown-700 bg-brown-800 text-mesa-accent px-2 py-1 focus:border-mesa-accent focus:outline-none"
                            >
                              <option value="" disabled>+ Add athlete...</option>
                              {availableSavedAthletes.map((a) => (
                                <option key={a.id || a.name} value={a.id}>{a.name}</option>
                              ))}
                              <option value="__new__">+ New athlete</option>
                            </select>
                          ) : (
                            <button type="button" onClick={addKid} className="text-sm text-mesa-accent hover:text-yellow-300">+ Add another player</button>
                          )
                        ) : (
                          <span className="text-xs text-yellow-500">Max {groupMaxSpots} athletes per session</span>
                        )}
                      </div>
                    );
                  })()}
                  {kids.map((kid, i) => {
                    const isExpanded = expandedKids.has(i) || !kid.firstName?.trim() || !kid.lastName?.trim() || !kid.dob || !kid.grade;
                    return (
                    <div key={i} className="flex flex-col gap-2 pb-2">
                      {isExpanded ? (
                        <div
                          onClick={() => collapseKid(i)}
                          className="rounded-lg border-2 border-mesa-accent bg-brown-800 p-3 shadow-lg shadow-black/30 space-y-2 cursor-pointer"
                        >
                          {kids.length > 1 && (
                            <div className="flex justify-end -mt-1 -mr-1">
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); removeKid(i); }}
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
                                  value={kid.firstName || ""}
                                  onChange={(e) => updateKidName(i, "first", e.target.value)}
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
                                  value={kid.lastName || ""}
                                  onChange={(e) => updateKidName(i, "last", e.target.value)}
                                  onClick={(e) => e.stopPropagation()}
                                  className="w-full rounded-lg border border-mesa-accent/40 bg-brown-800 px-3 py-2 text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none"
                                />
                              </div>
                            </div>
                            <div>
                              <label className="mb-1 block text-xs text-brown-300">Date of Birth <span className="text-red-500">*</span></label>
                              <DobInput value={kid.dob} onChange={(v) => updateKid(i, "dob", v)} required />
                            </div>
                            <div>
                              <label className="mb-1 block text-xs text-brown-300">Grade <span className="text-red-500">*</span></label>
                              <select
                                required
                                value={kid.grade}
                                onChange={(e) => updateKid(i, "grade", e.target.value)}
                                onClick={(e) => e.stopPropagation()}
                                className="w-full rounded-lg border border-mesa-accent/40 bg-brown-800 px-3 py-2 text-white text-sm focus:border-mesa-accent focus:outline-none"
                              >
                                <option value="">Select grade...</option>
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
                            </div>
                          </div>
                          {kid.name && (
                            <div className="flex justify-end pt-1">
                              <button
                                type="button"
                                onClick={(e) => { e.stopPropagation(); toggleKidExpanded(i); }}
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
                            onClick={() => toggleKidExpanded(i)}
                            className="flex flex-1 h-7 items-center gap-2 text-sm text-white text-left"
                          >
                            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="text-mesa-accent shrink-0">
                              <polyline points="6 9 12 15 18 9" />
                            </svg>
                            <span className="font-medium whitespace-nowrap">{kid.name || "Player"}</span>
                            {kid.grade && <span className="text-brown-300 text-xs whitespace-nowrap">Grade {kid.grade}</span>}
                          </button>
                          {kids.length > 1 && (
                            <button
                              type="button"
                              onClick={() => removeKid(i)}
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
                {pkgResult && !pkgResult.success && (
                  <p className="text-sm text-red-400">{pkgResult.message}</p>
                )}
                <button type="submit" disabled={pkgSubmitting} className="w-full rounded-lg bg-mesa-accent py-3 font-semibold text-white transition hover:bg-yellow-600 disabled:opacity-50">
                  {pkgSubmitting ? "Submitting..." : (pkgAmountToCharge === 0 ? "Confirm Enrollment" : "Continue to Payment")}
                </button>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
