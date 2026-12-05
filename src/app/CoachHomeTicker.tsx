"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";

// One-time announcement (added 2026-12-05): Artemios is home running sessions
// Dec 20–31. A slim red bar that scrolls right-to-left just under the white
// nav bar, on every public page, until his last session on the calendar ends
// (Dec 31, 7–8 PM private slot → hidden from 8 PM ET). After that it renders
// nothing and can be deleted.
const ENDS_AT = Date.parse("2026-12-31T20:00:00-05:00");
const MESSAGE = "Coach Artemios is back home running sessions Dec 20–31 · Spots are limited, sign up now";

// Pages with the white nav (LandingNav / AboutNav) show the bar under it;
// every other public page shows it at the very top (layout.tsx).
const NAV_PAGES = [/^\/$/, /^\/schedule/, /^\/about/, /^\/privacy-policy/, /^\/terms/, /^\/virtual-training\/?$/];
// Staff tools, unlisted team pages, payment returns, account recovery and shared links: no bar.
const SKIP = [/^\/admin/, /^\/stpauls-practices/, /^\/w\//, /^\/booking-confirmed/, /^\/reset-password/, /^\/forgot-password/, /^\/auth/, /^\/virtual-training\/portal/];

export default function CoachHomeTicker({ placement = "nav" }: { placement?: "nav" | "top" }) {
  const pathname = usePathname() || "";
  const [live, setLive] = useState(false);

  useEffect(() => {
    const left = ENDS_AT - Date.now();
    setLive(left > 0);
    if (left <= 0) return;
    const t = setTimeout(() => setLive(false), Math.min(left, 2 ** 31 - 1));
    return () => clearTimeout(t);
  }, []);

  if (!live || SKIP.some((re) => re.test(pathname))) return null;
  const onNavPage = NAV_PAGES.some((re) => re.test(pathname));
  if ((placement === "top") === onNavPage) return null;

  const item = (
    <span className="flex shrink-0 items-center gap-8 pr-8">
      <span>{MESSAGE}</span>
      <span aria-hidden className="text-red-200">●</span>
    </span>
  );
  return (
    <Link href="/schedule" aria-label={MESSAGE} className="coach-home-ticker group block overflow-hidden bg-red-700 text-white hover:bg-red-800 border-b border-red-900/40">
      <div className="coach-home-track flex w-max py-1.5 text-xs sm:text-sm font-semibold uppercase tracking-wider" aria-hidden>
        {item}{item}{item}{item}
        {item}{item}{item}{item}
      </div>
    </Link>
  );
}
