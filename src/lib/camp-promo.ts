import { getCamps, type Camp } from "@/lib/sheets";
import { earlyBirdEnds, isEarlyBirdActive, isFullCampOnly, priceNumber } from "@/lib/camp-pricing";
import { etWallClockToMs, parseTimeOfDay } from "@/lib/et-time";

// Data for the holiday camp popup (src/app/CampPromoPopup.tsx) shown on every
// visit to the site until the camp starts. Built on the server and handed to
// the popup with the page (layout.tsx), so it can open without a second
// request; api/camp-promo serves the same thing. Read from the same Camps sheet as the
// schedule page: the next December camp (the ones that get the festive card)
// whose first session hasn't started yet. Nothing upcoming → { promo: null }
// and no popup.

function ymd(dateStr: string): { y: number; m: number; d: number } | null {
  const raw = (dateStr || "").trim();
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  const dt = iso ? new Date(+iso[1], +iso[2] - 1, +iso[3]) : new Date(`${raw} 12:00:00`);
  if (isNaN(dt.getTime()) || dt.getFullYear() < 2020) return null;
  return { y: dt.getFullYear(), m: dt.getMonth() + 1, d: dt.getDate() };
}

// First session's start, as an instant (Eastern wall clock).
function campStartMs(camp: Camp): number | null {
  const day = ymd(camp.campDays[0] || camp.startDate);
  const t = parseTimeOfDay(camp.time.split("-")[0] || "");
  if (!day || !t) return null;
  return etWallClockToMs(day.y, day.m, day.d, t.hours, t.mins);
}

const short = (dateStr: string) => {
  const p = ymd(dateStr);
  return p ? new Date(p.y, p.m - 1, p.d).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : dateStr;
};
// "Dec 28–30", or "Dec 30 – Jan 2" across months.
function dateRange(from: string, to: string): string {
  const a = ymd(from), b = ymd(to);
  if (!a || !b || (a.m === b.m && a.d === b.d)) return short(from);
  return a.m === b.m ? `${short(from)}–${b.d}` : `${short(from)} – ${short(to)}`;
}
const money = (p: string) => (p.trim().startsWith("$") ? p.trim() : `$${p.trim()}`);

export type CampPromo = NonNullable<Awaited<ReturnType<typeof getCampPromo>>>;

export async function getCampPromo() {
  const now = Date.now();
  const camps = await getCamps().catch(() => [] as Camp[]);
  const upcoming = camps
    .map((camp) => ({ camp, startMs: campStartMs(camp) }))
    .filter((c): c is { camp: Camp; startMs: number } => c.startMs !== null && c.startMs > now && ymd(c.camp.campDays[0] || c.camp.startDate)?.m === 12)
    .sort((a, b) => a.startMs - b.startMs);
  if (upcoming.length === 0) return null;

  const name = upcoming[0].camp.name;
  const groups = upcoming.filter((c) => c.camp.name === name);
  const first = groups[0].camp;
  const startsAt = Math.min(...groups.map((g) => g.startMs));
  const earlyBird = groups.some(({ camp }) => isEarlyBirdActive(camp));
  const ebEnds = earlyBird ? earlyBirdEnds(first.earlyBirdDeadline) : null;
  const lastDay = first.campDays[first.campDays.length - 1] || first.endDate;

  return {
    name,
    dates: dateRange(first.campDays[0] || first.startDate, lastDay),
    location: first.location,
    description: first.description,
    fullCampOnly: isFullCampOnly(first),
    groups: groups.map(({ camp }) => {
      const eb = isEarlyBirdActive(camp);
      const regular = priceNumber(camp.price), early = priceNumber(camp.earlyBirdPrice);
      return {
        label: camp.gradeGroup,
        time: camp.time,
        price: money(eb ? camp.earlyBirdPrice : camp.price),
        regularPrice: eb ? money(camp.price) : null,
        savings: eb && regular > early && early > 0 ? regular - early : 0,
      };
    }),
    earlyBirdEndsAt: ebEnds ? ebEnds.toISOString() : null,
    startsAt: new Date(startsAt).toISOString(),
  };
}
