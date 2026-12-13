// When a monthly package can be used. Two kinds of package exist side by side:
//
//  - Calendar-month packages (everything bought before 2026-12-13): no
//    starts_on/expires_on on the row; usable for the whole month in
//    month_year, ending on its last day. These are never changed — a
//    December package still ends Dec 31, a January one bought ahead still
//    covers all of January.
//  - 30-day packages (every purchase from 2026-12-13 on): starts_on is the
//    purchase date (ET) and expires_on is 30 days later, the last day a
//    session can be on. Bought Dec 15 → usable through Jan 14.
//
// Every date here is a plain "YYYY-MM-DD" in Mesa's own calendar
// (America/New_York), so the answer is the same on the server and in any
// browser, wherever it is.
//
// Pure functions only — shared by server code and client pages.

export const PACKAGE_DAYS = 30;

export interface PackageWindowFields {
  month_year: string;
  starts_on?: string | null;
  expires_on?: string | null;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** "YYYY-MM-DD" for today in ET. */
export function etTodayYmd(now: Date = new Date()): string {
  return now.toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

/** Adds whole days to a "YYYY-MM-DD" date (calendar days, no DST issues). */
export function addDaysYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** Whole days from a to b ("YYYY-MM-DD"); negative when b is before a. */
export function daysBetweenYmd(a: string, b: string): number {
  const [ay, am, ad] = a.split("-").map(Number);
  const [by, bm, bd] = b.split("-").map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
}

/**
 * A session date as stored ("2026-12-15", "December 15, 2026", "12/15/2026")
 * → "YYYY-MM-DD", or null if it can't be read. Anchored at local noon and
 * read back with local getters, so no timezone can roll it to another day.
 */
export function sessionDateYmd(dateStr: string | null | undefined): string | null {
  if (!dateStr) return null;
  const s = dateStr.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(`${s} 12:00:00`);
  if (isNaN(d.getTime())) {
    const d2 = new Date(s);
    if (isNaN(d2.getTime())) return null;
    return `${d2.getFullYear()}-${pad(d2.getMonth() + 1)}-${pad(d2.getDate())}`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** True for a 30-day package; false for a calendar-month one. */
export function isRollingPackage(pkg: PackageWindowFields): boolean {
  return !!pkg.expires_on;
}

/** First day a session can be on. */
export function packageFirstDay(pkg: PackageWindowFields): string {
  if (pkg.starts_on) return pkg.starts_on.slice(0, 10);
  return `${pkg.month_year}-01`;
}

/** Last day a session can be on (inclusive). */
export function packageLastDay(pkg: PackageWindowFields): string {
  if (pkg.expires_on) return pkg.expires_on.slice(0, 10);
  const [y, m] = pkg.month_year.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${pkg.month_year}-${pad(last)}`;
}

/** Whether a session on this date can use the package. */
export function packageCoversDate(pkg: PackageWindowFields, dateStr: string | null | undefined): boolean {
  const ymd = sessionDateYmd(dateStr);
  if (!ymd) return false;
  return ymd >= packageFirstDay(pkg) && ymd <= packageLastDay(pkg);
}

/** True once the package's last day has passed (ET). */
export function packageHasEnded(pkg: PackageWindowFields, today: string = etTodayYmd()): boolean {
  return packageLastDay(pkg) < today;
}

/** Days left including today: 1 on the last day, 0 once it has ended. */
export function packageDaysLeft(pkg: PackageWindowFields, today: string = etTodayYmd()): number {
  return Math.max(0, daysBetweenYmd(today, packageLastDay(pkg)) + 1);
}

/** The window a package bought now gets. */
export function rollingWindowFromPurchase(now: Date = new Date()): { starts_on: string; expires_on: string; month_year: string } {
  const start = etTodayYmd(now);
  return { starts_on: start, expires_on: addDaysYmd(start, PACKAGE_DAYS), month_year: start.slice(0, 7) };
}

function fmt(ymd: string, opts: Intl.DateTimeFormatOptions): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString("en-US", { ...opts, timeZone: "UTC" });
}

/** "January 14, 2027" */
export function formatYmdLong(ymd: string): string {
  return fmt(ymd, { month: "long", day: "numeric", year: "numeric" });
}

/** "Jan 14" (with the year only when it isn't this year). */
export function formatYmdShort(ymd: string, today: string = etTodayYmd()): string {
  return fmt(ymd, ymd.slice(0, 4) === today.slice(0, 4) ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

/**
 * How a package's period reads in messages. A calendar-month package keeps
 * exactly the label it always had ("December 2026"); a 30-day one reads
 * "Dec 15, 2026 – Jan 14, 2027".
 */
export function packagePeriodLabel(pkg: PackageWindowFields): string {
  if (!isRollingPackage(pkg)) return fmt(`${pkg.month_year}-01`, { month: "long", year: "numeric" });
  const opts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" };
  return `${fmt(packageFirstDay(pkg), opts)} – ${fmt(packageLastDay(pkg), opts)}`;
}

/** "Jan 14 – 8 days left" style countdown text for screens. */
export function packageCountdownText(pkg: PackageWindowFields, today: string = etTodayYmd()): string {
  const left = packageDaysLeft(pkg, today);
  const last = formatYmdShort(packageLastDay(pkg), today);
  if (packageFirstDay(pkg) > today) return `Starts ${formatYmdShort(packageFirstDay(pkg), today)} · expires ${last}`;
  if (left <= 0) return `Expired ${last}`;
  if (left === 1) return `Last day today (${last})`;
  return `Expires ${last} · ${left} days left`;
}

/**
 * Among a client's active packages, the ones a session on `dateStr` can use,
 * soonest-ending first — so sessions draw down the package that would run
 * out first.
 */
export function packagesCoveringDate<T extends PackageWindowFields & { created_at?: string }>(packages: T[], dateStr: string | null | undefined): T[] {
  return packages
    .filter((p) => packageCoversDate(p, dateStr))
    .sort((a, b) => packageLastDay(a).localeCompare(packageLastDay(b)) || (a.created_at || "").localeCompare(b.created_at || ""));
}
