import { NextRequest, NextResponse } from "next/server";
import { verifyCronSecret } from "@/lib/auth";
import { getPackagesNeedingReminder, markReminderSent, countPackageSessionsUsed } from "@/lib/supabase";
import { sendPackageReminder } from "@/lib/email";
import { etTodayYmd, daysBetweenYmd, packageLastDay } from "@/lib/package-window";

// Daily. Reminds a client 3 days before their package's last day if
// sessions are left — the end of the month for a calendar-month package,
// day 30 for a 30-day one (see src/lib/package-window.ts).
export async function GET(req: NextRequest) {
  if (!verifyCronSecret(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const today = etTodayYmd();
  const due = (await getPackagesNeedingReminder()).filter((pkg) => daysBetweenYmd(today, packageLastDay(pkg)) === 3);

  let sent = 0;
  for (const pkg of due) {
    try {
      // Live count — the stored sessions_used can lag behind.
      const used = await countPackageSessionsUsed(pkg.id);
      if (used >= pkg.package_type) continue;
      // Claim BEFORE sending — an overlapping run (retry, manual re-trigger)
      // would otherwise also read reminder_sent: false and also send,
      // duplicating the email before either run marks it done.
      const claimed = await markReminderSent(pkg.id);
      if (!claimed) continue;
      await sendPackageReminder({
        parentName: pkg.parent_name,
        email: pkg.email,
        packageType: pkg.package_type,
        sessionsUsed: used,
        period: pkg,
      });
      sent++;
    } catch (err) {
      console.error(`Failed to send reminder for package ${pkg.id}:`, err);
    }
  }

  return NextResponse.json({ sent, today });
}
