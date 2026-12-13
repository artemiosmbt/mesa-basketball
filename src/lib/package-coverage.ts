import { getActivePackages, countPackageSessionsUsed } from "@/lib/supabase";
import { getTrainerTier, normalizeTrainerTier, packageCoversTrainerTier } from "@/lib/trainers";
import { packagesCoveringDate } from "@/lib/package-window";

// For each booked date (in order), the active package (if any) whose dates
// include it and whose remaining capacity covers it — consumed
// first-come-first-served within the request. Packages only ever cover
// standard private sessions (up to 3 kids), never group-private (4+).
export async function allocatePackageCoverage(
  email: string,
  entries: { date: string; trainer: string }[],
  kidCount: number
): Promise<Array<{ covered: boolean; packageId: string | null }>> {
  if (kidCount >= 4) {
    return entries.map(() => ({ covered: false, packageId: null }));
  }
  // Which package can cover a date follows each package's own window (see
  // src/lib/package-window.ts): its calendar month for a package bought
  // before 2026-12-13, its 30 days from purchase for one bought after.
  // Coverage is asymmetric, not a strict tier match (see
  // packageCoversTrainerTier) — an Artemios-tier package already paid his
  // premium rate, so it covers a session with him OR a substitute covering
  // for him; an "Any Available Trainer" package stays restricted to
  // substitute trainers only, never his own premium sessions. When two
  // packages cover the same date, the one ending first is used first.
  const active = await getActivePackages(email);
  const remainingById = new Map<string, number>();
  for (const pkg of active) {
    remainingById.set(pkg.id, Math.max(0, pkg.package_type - (await countPackageSessionsUsed(pkg.id))));
  }
  const result: Array<{ covered: boolean; packageId: string | null }> = [];
  for (const entry of entries) {
    const sessionTier = getTrainerTier(entry.trainer);
    // trainer_tier is stored as 'artemios' | 'other' directly (see
    // enrollInPackage) — null only for packages enrolled before this column
    // existed, which were all Artemios-tier since that was the only tier
    // that existed then.
    const pkg = packagesCoveringDate(active, entry.date).find((p) =>
      (remainingById.get(p.id) ?? 0) > 0 && packageCoversTrainerTier(normalizeTrainerTier(p.trainer_tier), sessionTier)
    );
    if (pkg) {
      result.push({ covered: true, packageId: pkg.id });
      remainingById.set(pkg.id, (remainingById.get(pkg.id) ?? 0) - 1);
    } else {
      result.push({ covered: false, packageId: null });
    }
  }
  return result;
}
