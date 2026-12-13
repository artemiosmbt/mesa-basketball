"use client";

import { useState, useEffect, useMemo } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { authClient, resolveAuthRole, type AuthContext } from "@/lib/auth";
import { isRollingPackage, packageFirstDay, packageLastDay, packagePeriodLabel, formatYmdShort, daysBetweenYmd, etTodayYmd } from "@/lib/package-window";

interface PackageSession {
  id: string;
  booked_date: string | null;
  booked_start_time: string | null;
  booked_end_time: string | null;
  booked_location: string | null;
  booked_trainer?: string | null;
  kids: string;
  status: string;
  package_id?: string | null;
  // Filled in from the client's late-fee events — the only way to tell a
  // session that was MOVED from one that was simply cancelled.
  lateAction?: "cancel" | "reschedule";
}

/**
 * What happened to this session, and what it meant for the package — the
 * whole point of the list. "cancelled" alone doesn't say whether the session
 * came back to the package or was burned, which is the thing worth knowing.
 */
function sessionOutcome(s: PackageSession, now: number): { label: string; detail: string; tone: "upcoming" | "done" | "lost" | "back" } {
  const isPast = s.booked_date ? Date.parse(s.booked_date) < now : false;
  if (s.status === "no_show") {
    return { label: "no show", detail: "counts as used — the session is spent", tone: "lost" };
  }
  if (s.status === "cancelled") {
    if (s.lateAction === "reschedule") {
      return { label: "moved late", detail: "inside 24 hours, so this one was forfeited — the new date is its own line below", tone: "lost" };
    }
    if (s.lateAction === "cancel") {
      return { label: "cancelled late", detail: "inside 24 hours, so the session was forfeited from the package", tone: "lost" };
    }
    return { label: "cancelled", detail: "24+ hours notice — the session went back to the package", tone: "back" };
  }
  if (isPast) return { label: "completed", detail: "session used", tone: "done" };
  return { label: "scheduled", detail: "still to come", tone: "upcoming" };
}

interface Package {
  id: string;
  created_at: string;
  email: string;
  parent_name: string;
  phone: string;
  package_type: number;
  month_year: string;
  starts_on?: string | null;
  expires_on?: string | null;
  sessions_used: number;
  reminder_sent: boolean;
  status: string;
  is_paid: boolean;
  trainer_tier?: string | null;
}

// Null only for packages enrolled before trainer_tier existed — all
// Artemios-tier at the time (see the backfill migration).
function trainerTierLabel(tier: string | null | undefined): string {
  return tier === "other" ? "Any Trainer" : "Artemios";
}

// A package's dates: its calendar month (bought before 2026-12-13), or its
// 30 days from purchase (see src/lib/package-window.ts).
function monthLabel(pkg: Package): string {
  return isRollingPackage(pkg)
    ? `${formatYmdShort(packageFirstDay(pkg))} – ${formatYmdShort(packageLastDay(pkg))}`
    : packagePeriodLabel(pkg);
}

// Days from today (ET) to the last usable day: 0 on the last day, negative
// once it has passed.
function daysUntilExpiry(pkg: Package): number {
  return daysBetweenYmd(etTodayYmd(), packageLastDay(pkg));
}

function formatExpiry(pkg: Package): string {
  return formatYmdShort(packageLastDay(pkg));
}

// Every "YYYY-MM" a package's dates touch — a 30-day package bought mid-month
// shows under both months in the month filter.
function monthsOf(pkg: Package): string[] {
  const out: string[] = [];
  const last = packageLastDay(pkg).slice(0, 7);
  let [y, m] = packageFirstDay(pkg).slice(0, 7).split("-").map(Number);
  for (let guard = 0; guard < 24; guard++) {
    const key = `${y}-${String(m).padStart(2, "0")}`;
    out.push(key);
    if (key >= last) break;
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}

export default function PackagesPage() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [packages, setPackages] = useState<Package[]>([]);
  const [token, setToken] = useState<string | null>(null);
  const [toggling, setToggling] = useState<string | null>(null);
  const [reassigning, setReassigning] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [expandedPkg, setExpandedPkg] = useState<string | null>(null);
  const [pkgSessionsMap, setPkgSessionsMap] = useState<Record<string, PackageSession[]>>({});
  const [loadingPkg, setLoadingPkg] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [monthFilter, setMonthFilter] = useState("all");
  const [pkgTab, setPkgTab] = useState<"live" | "past">("live");
  const [authCtx, setAuthCtx] = useState<AuthContext | null>(null);

  useEffect(() => {
    authClient.auth.getSession().then(({ data: { session } }) => {
      const ctx = session ? resolveAuthRole(session.user.email) : null;
      if (!session || !ctx) {
        router.replace("/login");
        return;
      }
      setAuthCtx(ctx);
      setToken(session.access_token);
      fetch("/api/admin/packages", {
        headers: { Authorization: `Bearer ${session.access_token}` },
      })
        .then((r) => r.json())
        .then((data) => setPackages(data.packages || []))
        .finally(() => setLoading(false));
    });
  }, [router]);

  async function togglePaid(pkg: Package) {
    if (!token) return;
    setToggling(pkg.id);
    const newVal = !pkg.is_paid;
    await fetch("/api/admin/packages", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ id: pkg.id, is_paid: newVal }),
    });
    setPackages((prev) => prev.map((p) => (p.id === pkg.id ? { ...p, is_paid: newVal } : p)));
    setToggling(null);
  }

  // Switches which trainer(s) the package's REMAINING sessions can be booked
  // with — e.g. a client on an Artemios-tier package needs to keep training
  // with someone else for the rest of the month. Already-booked sessions are
  // untouched; this only changes what the tier-match check in
  // allocatePackageCoverage allows going forward.
  async function toggleTrainerTier(pkg: Package) {
    if (!token) return;
    const newTier = pkg.trainer_tier === "other" ? "artemios" : "other";
    const confirmMsg =
      newTier === "other"
        ? "Reassign this package to Any Available Trainer? The client will be able to book their remaining sessions with any trainer, not just Artemios."
        : "Reassign this package back to Artemios only?";
    if (!confirm(confirmMsg)) return;
    setReassigning(pkg.id);
    const res = await fetch("/api/admin/packages", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ id: pkg.id, trainer_tier: newTier }),
    });
    if (res.ok) {
      setPackages((prev) => prev.map((p) => (p.id === pkg.id ? { ...p, trainer_tier: newTier } : p)));
    } else {
      const data = await res.json().catch(() => null);
      alert(data?.error || "Failed to reassign this package's trainer tier.");
    }
    setReassigning(null);
  }

  async function deletePackage(id: string) {
    if (!token) return;
    if (!confirm("Permanently delete this package? This cannot be undone.")) return;
    setDeleting(id);
    await fetch("/api/admin/packages", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ id }),
    });
    setPackages((prev) => prev.filter((p) => p.id !== id));
    setDeleting(null);
  }

  async function toggleExpanded(pkg: Package) {
    if (expandedPkg === pkg.id) {
      setExpandedPkg(null);
      return;
    }
    setExpandedPkg(pkg.id);
    if (pkgSessionsMap[pkg.id]) return; // already loaded
    setLoadingPkg(pkg.id);
    const res = await fetch(`/api/admin/data?email=${encodeURIComponent(pkg.email)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json();
    const lateByReg = new Map<string, "cancel" | "reschedule">();
    for (const e of (data.lateFeeEvents || []) as { registration_id: string; action: "cancel" | "reschedule" }[]) {
      lateByReg.set(e.registration_id, e.action);
    }
    // Only the sessions that belong to THIS package. It used to list every
    // private session the client had ever booked, which put May sessions
    // under a September package and made the list impossible to trust.
    const sessions: PackageSession[] = (data.registrations || [])
      .filter((r: PackageSession & { type: string }) => r.package_id === pkg.id)
      .map((r: PackageSession) => ({ ...r, lateAction: lateByReg.get(r.id) }))
      .sort((a: PackageSession, b: PackageSession) =>
        (a.booked_date || "").localeCompare(b.booked_date || "")
      );
    setPkgSessionsMap((prev) => ({ ...prev, [pkg.id]: sessions }));
    setLoadingPkg(null);
  }

  const allMonths = useMemo(() => {
    const months = [...new Set(packages.flatMap((p) => monthsOf(p)))].sort().reverse();
    return months;
  }, [packages]);

  const liveCount = useMemo(() => packages.filter((p) => daysUntilExpiry(p) >= 0).length, [packages]);
  const pastCount = useMemo(() => packages.filter((p) => daysUntilExpiry(p) < 0).length, [packages]);

  const currentMonthYear = useMemo(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  }, []);

  const filtered = useMemo(() => {
    return packages.filter((p) => {
      const isPast = daysUntilExpiry(p) < 0;
      if (isPast !== (pkgTab === "past")) return false;
      if (monthFilter !== "all" && !monthsOf(p).includes(monthFilter)) return false;
      if (search.trim()) {
        // Same normalization as the admin Clients search — whitespace in
        // names and digits-only phone matching.
        const q = search.trim().toLowerCase().replace(/\s+/g, " ");
        const qDigits = search.replace(/\D/g, "");
        const nameMatch = !!p.parent_name?.toLowerCase().replace(/\s+/g, " ").includes(q);
        const emailMatch = !!p.email?.toLowerCase().includes(q);
        const phoneMatch = !!qDigits && !!p.phone?.replace(/\D/g, "").includes(qDigits);
        if (!nameMatch && !emailMatch && !phoneMatch) return false;
      }
      return true;
    });
  }, [packages, monthFilter, search, pkgTab]);

  const stats = useMemo(() => ({
    total: filtered.length,
    active: filtered.filter((p) => p.status === "active").length,
    paid: filtered.filter((p) => p.is_paid).length,
    unpaid: filtered.filter((p) => !p.is_paid).length,
  }), [filtered]);

  function PackageCard({ pkg }: { pkg: Package }) {
    const remaining = pkg.package_type - pkg.sessions_used;
    const days = daysUntilExpiry(pkg);
    const isExpired = days < 0;
    const isExpanded = expandedPkg === pkg.id;
    const sessions = pkgSessionsMap[pkg.id] || [];
    const now = Date.now();

    return (
      <div className="rounded-xl border border-brown-700 bg-brown-900/40 overflow-hidden">
      <div className="px-4 py-4 space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <button onClick={() => toggleExpanded(pkg)} className="font-medium text-sm text-left hover:text-mesa-accent transition flex items-center gap-1">
              {pkg.parent_name}
              <span className="text-brown-600 text-xs">{isExpanded ? "▴" : "▾"}</span>
            </button>
            <div className="text-xs text-brown-400 truncate mt-0.5">{pkg.email}</div>
            <div className="text-xs text-brown-500 mt-0.5">{pkg.phone}</div>
          </div>
          <div className="flex flex-col items-end gap-1 shrink-0">
            <span className="rounded-full bg-mesa-accent/20 text-mesa-accent px-2 py-0.5 text-xs font-bold">
              {pkg.package_type}-Session
            </span>
            {authCtx?.role === "admin" ? (
              <button
                onClick={() => toggleTrainerTier(pkg)}
                disabled={reassigning === pkg.id}
                title="Change which trainer(s) the remaining sessions can be booked with"
                className="rounded-full bg-brown-800 text-brown-300 hover:text-mesa-accent px-2 py-0.5 text-xs font-medium transition disabled:opacity-50"
              >
                {reassigning === pkg.id ? "..." : trainerTierLabel(pkg.trainer_tier)}
              </button>
            ) : (
              <span className="rounded-full bg-brown-800 text-brown-300 px-2 py-0.5 text-xs font-medium">
                {trainerTierLabel(pkg.trainer_tier)}
              </span>
            )}
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${
              isExpired ? "bg-brown-800 text-brown-400" :
              pkg.status === "active" ? "bg-green-900/40 text-green-400" :
              "bg-brown-800 text-brown-400"
            }`}>
              {isExpired ? "expired" : pkg.status}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 text-xs">
          <div>
            <p className="text-brown-500 uppercase tracking-wider mb-0.5">{isRollingPackage(pkg) ? "Dates (30 days)" : "Month"}</p>
            <p className="text-brown-200">{monthLabel(pkg)}</p>
          </div>
          <div>
            <p className="text-brown-500 uppercase tracking-wider mb-0.5">Expires</p>
            <p className={`font-medium ${isExpired ? "text-brown-500" : days <= 5 ? "text-red-400" : days <= 10 ? "text-orange-400" : "text-brown-200"}`}>
              {formatExpiry(pkg)}
              {!isExpired && <span className="text-brown-500 ml-1">({days}d)</span>}
              {isExpired && <span className="text-brown-600 ml-1">(expired)</span>}
            </p>
          </div>
          <div>
            <p className="text-brown-500 uppercase tracking-wider mb-0.5">Sessions</p>
            <p className="text-brown-200">
              <span className="font-bold text-mesa-accent">{remaining}</span>
              <span className="text-brown-500"> / {pkg.package_type} left</span>
            </p>
            <div className="flex gap-0.5 mt-1">
              {Array.from({ length: pkg.package_type }).map((_, i) => (
                <div key={i} className={`h-1.5 flex-1 rounded-full ${i < pkg.sessions_used ? "bg-mesa-accent/50" : "bg-mesa-accent"}`} />
              ))}
            </div>
          </div>
          <div>
            <p className="text-brown-500 uppercase tracking-wider mb-0.5">Payment</p>
            {authCtx?.role === "admin" ? (
              <button
                onClick={() => togglePaid(pkg)}
                disabled={toggling === pkg.id}
                className={`rounded-full px-3 py-1 text-xs font-semibold transition disabled:opacity-50 ${
                  pkg.is_paid
                    ? "bg-green-900/50 text-green-400 hover:bg-green-900/70"
                    : "bg-red-900/40 text-red-400 hover:bg-red-900/60"
                }`}
              >
                {toggling === pkg.id ? "..." : pkg.is_paid ? "Paid ✓" : "Unpaid"}
              </button>
            ) : (
              <span className={`rounded-full px-3 py-1 text-xs font-semibold ${pkg.is_paid ? "bg-green-900/50 text-green-400" : "bg-red-900/40 text-red-400"}`}>
                {pkg.is_paid ? "Paid ✓" : "Unpaid"}
              </span>
            )}
          </div>
        </div>
        {authCtx?.role === "admin" && (
          <div className="border-t border-brown-800 pt-2">
            <button
              onClick={() => deletePackage(pkg.id)}
              disabled={deleting === pkg.id}
              className="text-xs text-brown-600 hover:text-red-500 transition disabled:opacity-50"
            >
              {deleting === pkg.id ? "Deleting..." : "Delete"}
            </button>
          </div>
        )}
      </div>
      {/* Expanded session list */}
      {isExpanded && (
        <div className="border-t border-brown-700 bg-brown-950/50 px-4 py-3">
          {loadingPkg === pkg.id ? (
            <p className="text-xs text-brown-500">Loading sessions...</p>
          ) : sessions.length === 0 ? (
            <p className="text-xs text-brown-500">Nothing booked against this package yet.</p>
          ) : (
            <div className="space-y-1.5">
              {sessions.map((s, i) => {
                const out = sessionOutcome(s, now);
                const tone = {
                  upcoming: "bg-green-900/40 text-green-400",
                  done: "bg-brown-800 text-brown-400",
                  lost: "bg-red-900/30 text-red-400",
                  back: "bg-blue-900/30 text-blue-300",
                }[out.tone];
                return (
                  <div key={i} className="flex items-start justify-between gap-3 text-xs">
                    <div className="min-w-0">
                      <span className={out.tone === "upcoming" ? "text-white" : "text-brown-400"}>
                        {s.booked_date} {s.booked_start_time}{s.booked_end_time ? `–${s.booked_end_time}` : ""}
                      </span>
                      <span className="block text-brown-500">{out.detail}</span>
                    </div>
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${tone}`}>{out.label}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
      </div>
    );
  }

  if (loading) {
    return <div className="min-h-screen bg-brown-950 flex items-center justify-center"><p className="text-brown-400">Loading...</p></div>;
  }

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
              <p className="text-xs text-brown-500 leading-tight">Packages</p>
            </div>
          </div>
        </div>
      </div>

      {/* Mobile tab bar */}
      <div className="md:hidden border-b border-gray-200 bg-white px-4 flex items-center gap-1 overflow-x-auto">
        <Link href="/admin" className="shrink-0 px-3 py-2.5 text-sm text-brown-400 border-b-2 border-transparent">Dashboard</Link>
        {authCtx?.role === "admin" && <Link href="/admin/payments" className="shrink-0 px-3 py-2.5 text-sm text-brown-400 border-b-2 border-transparent">Payments</Link>}
        <Link href="/admin/packages" className="shrink-0 px-3 py-2.5 text-sm font-semibold text-mesa-dark border-b-2 border-mesa-dark">Packages</Link>
        {authCtx?.role === "admin" && <Link href="/admin/virtual-training" className="shrink-0 px-3 py-2.5 text-sm text-brown-400 border-b-2 border-transparent">Virtual Training</Link>}
        {authCtx?.role === "admin" && <Link href="/admin/virtual-training/drills" className="shrink-0 px-3 py-2.5 text-sm text-brown-400 border-b-2 border-transparent">Drills</Link>}
        <div className="ml-auto flex items-center gap-3 shrink-0 pl-2">
          <Link href="/" className="text-xs text-brown-400">← Site</Link>
        </div>
      </div>

      <div className="flex flex-1 min-w-0 w-full">
        {/* Sidebar */}
        <aside className="hidden md:flex flex-col w-52 shrink-0 border-r border-brown-800 bg-brown-900/30 px-3 py-6 sticky top-0 h-screen">
          <nav className="flex-1 space-y-1">
            <Link href="/admin" className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-brown-400 hover:text-white hover:bg-brown-800 transition">
              Dashboard
            </Link>
            {authCtx?.role === "admin" && (
              <Link href="/admin/payments" className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-brown-400 hover:text-white hover:bg-brown-800 transition">
                Payments
              </Link>
            )}
            <Link href="/admin/packages" className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-semibold bg-brown-800 text-white">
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
          {/* Stats */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-8">
            {[
              { label: "Total", value: stats.total },
              { label: "Active", value: stats.active },
              { label: "Paid", value: stats.paid },
              { label: "Unpaid", value: stats.unpaid },
            ].map((s) => (
              <div key={s.label} className="rounded-xl border border-brown-700 bg-brown-900/40 px-4 py-4 text-center">
                <p className="font-[family-name:var(--font-oswald)] text-3xl font-bold text-mesa-accent">{s.value}</p>
                <p className="text-xs text-brown-400 mt-1">{s.label}</p>
              </div>
            ))}
          </div>

          {/* Live / Past */}
          <div className="flex flex-wrap gap-2 mb-6">
            {(["live", "past"] as const).map((t) => (
              <button
                key={t}
                onClick={() => setPkgTab(t)}
                className={`px-3 py-2 rounded-lg text-sm font-semibold capitalize transition ${pkgTab === t ? "bg-mesa-accent text-white" : "bg-brown-900 text-brown-400 hover:text-white"}`}
              >
                {t === "live" ? `Live (${liveCount})` : `Past (${pastCount})`}
              </button>
            ))}
          </div>

          {/* Filters */}
          <div className="flex flex-wrap gap-3 mb-6">
            <input
              type="text"
              placeholder="Search by name, email, or phone..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="rounded-lg border border-brown-700 bg-brown-800/60 px-4 py-2 text-sm text-white placeholder-brown-500 focus:border-mesa-accent focus:outline-none w-full sm:w-64"
            />
            <div className="flex flex-wrap gap-1">
              <button
                onClick={() => setMonthFilter("all")}
                className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${monthFilter === "all" ? "bg-mesa-accent text-white" : "border border-brown-700 text-brown-400 hover:text-white"}`}
              >
                All Months
              </button>
              <button
                onClick={() => setMonthFilter(currentMonthYear)}
                className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${monthFilter === currentMonthYear ? "bg-mesa-accent text-white" : "border border-brown-700 text-brown-400 hover:text-white"}`}
              >
                This Month
              </button>
              {allMonths.filter((m) => m !== currentMonthYear).map((m) => (
                <button
                  key={m}
                  onClick={() => setMonthFilter(m)}
                  className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${monthFilter === m ? "bg-mesa-accent text-white" : "border border-brown-700 text-brown-400 hover:text-white"}`}
                >
                  {packagePeriodLabel({ month_year: m })}
                </button>
              ))}
            </div>
          </div>

          <p className="text-xs text-brown-500 mb-3">{filtered.length} package{filtered.length !== 1 ? "s" : ""}</p>

          {/* Mobile cards */}
          <div className="md:hidden space-y-3">
            {filtered.length === 0 && (
              <div className="rounded-xl border border-brown-700 bg-brown-900/40 px-4 py-8 text-center text-brown-500 text-sm">No packages found.</div>
            )}
            {filtered.map((pkg) => <PackageCard key={pkg.id} pkg={pkg} />)}
          </div>

          {/* Desktop table */}
          <div className="hidden md:block rounded-xl border border-brown-700 overflow-hidden">
            <table className="w-full text-sm">
              <thead className="bg-brown-900/60 text-xs uppercase tracking-wider text-brown-400">
                <tr>
                  <th className="px-4 py-3 text-left">Client</th>
                  <th className="px-4 py-3 text-left">Package</th>
                  <th className="px-4 py-3 text-left">Dates</th>
                  <th className="px-4 py-3 text-left">Expires</th>
                  <th className="px-4 py-3 text-left">Sessions</th>
                  <th className="px-4 py-3 text-left">Status</th>
                  <th className="px-4 py-3 text-left">Payment</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-brown-800">
                {filtered.length === 0 && (
                  <tr><td colSpan={7} className="px-4 py-8 text-center text-brown-500">No packages found.</td></tr>
                )}
                {filtered.map((pkg) => {
                  const remaining = pkg.package_type - pkg.sessions_used;
                  const days = daysUntilExpiry(pkg);
                  const isExpired = days < 0;
                  const isExpanded = expandedPkg === pkg.id;
                  const sessions = pkgSessionsMap[pkg.id] || [];
                  const now = Date.now();
                  return (
                    <>
                    <tr key={pkg.id} className="hover:bg-brown-900/30 transition">
                      <td className="px-4 py-3">
                        <button onClick={() => toggleExpanded(pkg)} className="font-medium whitespace-nowrap text-left hover:text-mesa-accent transition flex items-center gap-1">
                          {pkg.parent_name}
                          <span className="text-brown-600 text-xs">{isExpanded ? "▴" : "▾"}</span>
                        </button>
                        <div className="text-xs text-brown-400">{pkg.email}</div>
                        <div className="text-xs text-brown-500">{pkg.phone}</div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className="rounded-full bg-mesa-accent/20 text-mesa-accent px-2 py-0.5 text-xs font-bold">
                          {pkg.package_type}-Session
                        </span>
                        <div className="mt-1">
                          {authCtx?.role === "admin" ? (
                            <button
                              onClick={() => toggleTrainerTier(pkg)}
                              disabled={reassigning === pkg.id}
                              title="Change which trainer(s) the remaining sessions can be booked with"
                              className="rounded-full bg-brown-800 text-brown-300 hover:text-mesa-accent px-2 py-0.5 text-xs font-medium transition disabled:opacity-50"
                            >
                              {reassigning === pkg.id ? "..." : trainerTierLabel(pkg.trainer_tier)}
                            </button>
                          ) : (
                            <span className="rounded-full bg-brown-800 text-brown-300 px-2 py-0.5 text-xs font-medium">
                              {trainerTierLabel(pkg.trainer_tier)}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-brown-300 whitespace-nowrap text-xs">{monthLabel(pkg)}</td>
                      <td className="px-4 py-3 whitespace-nowrap text-xs">
                        <div className={`font-medium ${isExpired ? "text-brown-500" : days <= 5 ? "text-red-400" : days <= 10 ? "text-orange-400" : "text-brown-200"}`}>
                          {formatExpiry(pkg)}
                        </div>
                        <div className="text-brown-500">
                          {isExpired ? "expired" : `${days}d left`}
                        </div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="text-sm">
                          <span className="font-bold text-mesa-accent">{remaining}</span>
                          <span className="text-brown-500 text-xs"> / {pkg.package_type} left</span>
                        </div>
                        <div className="flex gap-0.5 mt-1">
                          {Array.from({ length: pkg.package_type }).map((_, i) => (
                            <div key={i} className={`h-1.5 w-3 rounded-full ${i < pkg.sessions_used ? "bg-mesa-accent/40" : "bg-mesa-accent"}`} />
                          ))}
                        </div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                          isExpired ? "bg-brown-800 text-brown-400" :
                          pkg.status === "active" ? "bg-green-900/40 text-green-400" :
                          "bg-brown-800 text-brown-400"
                        }`}>
                          {isExpired ? "expired" : pkg.status}
                        </span>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        {authCtx?.role === "admin" ? (
                          <div className="flex items-center gap-3">
                            <button
                              onClick={() => togglePaid(pkg)}
                              disabled={toggling === pkg.id}
                              className={`rounded-full px-3 py-1 text-xs font-semibold transition disabled:opacity-50 ${
                                pkg.is_paid
                                  ? "bg-green-900/50 text-green-400 hover:bg-green-900/70"
                                  : "bg-red-900/40 text-red-400 hover:bg-red-900/60"
                              }`}
                            >
                              {toggling === pkg.id ? "..." : pkg.is_paid ? "Paid ✓" : "Unpaid"}
                            </button>
                            <button
                              onClick={() => deletePackage(pkg.id)}
                              disabled={deleting === pkg.id}
                              className="text-xs text-brown-600 hover:text-red-500 transition disabled:opacity-50"
                            >
                              {deleting === pkg.id ? "..." : "Delete"}
                            </button>
                          </div>
                        ) : (
                          <span className={`rounded-full px-3 py-1 text-xs font-semibold ${pkg.is_paid ? "bg-green-900/50 text-green-400" : "bg-red-900/40 text-red-400"}`}>
                            {pkg.is_paid ? "Paid ✓" : "Unpaid"}
                          </span>
                        )}
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr key={`${pkg.id}-sessions`} className="bg-brown-950/60">
                        <td colSpan={7} className="px-6 py-3">
                          {loadingPkg === pkg.id ? (
                            <p className="text-xs text-brown-500">Loading sessions...</p>
                          ) : sessions.length === 0 ? (
                            <p className="text-xs text-brown-500">Nothing booked against this package yet.</p>
                          ) : (
                            <div className="grid gap-x-8 gap-y-2 sm:grid-cols-2">
                              {sessions.map((s, i) => {
                                const out = sessionOutcome(s, now);
                                const tone = {
                                  upcoming: "bg-green-900/40 text-green-400",
                                  done: "bg-brown-800 text-brown-400",
                                  lost: "bg-red-900/30 text-red-400",
                                  back: "bg-blue-900/30 text-blue-300",
                                }[out.tone];
                                return (
                                  <div key={i} className="flex items-start gap-2 text-xs">
                                    <span className={`shrink-0 rounded-full px-2 py-0.5 font-medium ${tone}`}>{out.label}</span>
                                    <span className="min-w-0">
                                      <span className={out.tone === "upcoming" ? "text-white" : "text-brown-400"}>
                                        {s.booked_date} {s.booked_start_time}{s.booked_end_time ? `–${s.booked_end_time}` : ""}
                                      </span>
                                      <span className="block text-brown-500">{out.detail}</span>
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                    </>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
