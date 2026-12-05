"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { campPromoGate, whenCampPromoClear } from "@/lib/camp-promo-gate";

// One-time announcement (added 2026-12-05): Artemios is home running sessions
// Dec 20–31. A slim red bar that scrolls right-to-left just under the white
// nav bar, on every public page, until his last session on the calendar ends
// (Dec 31, 7–8 PM private slot → hidden from 8 PM ET). After that it renders
// nothing and can be deleted. Each time the start of the message reaches the
// left edge it sits still for 2 seconds so it can be read, then scrolls one
// message-length and holds again. The very first hold only begins once the
// holiday camp popup is closed (or isn't showing), so it isn't spent behind it.
const ENDS_AT = Date.parse("2026-12-31T20:00:00-05:00");
const MESSAGE = "Coach Artemios is back home running sessions December 20–31 along with the Holiday Skills Camp (Dec 28–30) · Sign up now";

// Pages with the white nav (LandingNav / AboutNav) show the bar under it;
// every other public page shows it at the very top (layout.tsx).
const NAV_PAGES = [/^\/$/, /^\/schedule/, /^\/about/, /^\/privacy-policy/, /^\/terms/, /^\/virtual-training\/?$/];
// Staff tools, unlisted team pages, payment returns, account recovery and shared links: no bar.
const HOLD_MS = 2000;
const SPEED_PX_PER_S = 70;
// If the popup's check never answers, don't hold the bar still forever (an
// open popup always waits for its X).
const GATE_TIMEOUT_MS = 8000;
const SKIP = [/^\/admin/, /^\/stpauls-practices/, /^\/w\//, /^\/booking-confirmed/, /^\/reset-password/, /^\/forgot-password/, /^\/auth/, /^\/virtual-training\/portal/];

export default function CoachHomeTicker({ placement = "nav" }: { placement?: "nav" | "top" }) {
  const pathname = usePathname() || "";
  const [live, setLive] = useState(false);
  const [moving, setMoving] = useState(false);
  const trackRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const left = ENDS_AT - Date.now();
    setLive(left > 0);
    if (left <= 0) return;
    const t = setTimeout(() => setLive(false), Math.min(left, 2 ** 31 - 1));
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    if (!live) return;
    let hold: ReturnType<typeof setTimeout> | undefined;
    let started = false;
    const start = () => { if (started) return; started = true; hold = setTimeout(() => setMoving(true), HOLD_MS); };
    const off = whenCampPromoClear(start);
    const fallback = setTimeout(() => { if (campPromoGate() === "pending") start(); }, GATE_TIMEOUT_MS);
    return () => { off(); clearTimeout(fallback); if (hold) clearTimeout(hold); };
  }, [live]);

  // Scroll one message-length, snap back (the copies are identical, so the
  // snap is invisible), hold, repeat. Paused while hovered.
  useEffect(() => {
    const track = trackRef.current;
    if (!moving || !track) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    let stopped = false;
    let anim: Animation | null = null;
    let wait: ReturnType<typeof setTimeout> | undefined;
    const step = () => {
      if (stopped) return;
      const w = (track.firstElementChild as HTMLElement | null)?.offsetWidth ?? 0;
      if (!w) return;
      anim = track.animate([{ transform: "translateX(0)" }, { transform: `translateX(-${w}px)` }], { duration: (w / SPEED_PX_PER_S) * 1000, easing: "linear" });
      anim.finished.then(() => { if (!stopped) wait = setTimeout(step, HOLD_MS); }).catch(() => {});
    };
    step();
    const link = track.parentElement;
    const pause = () => anim?.pause();
    const resume = () => { if (anim?.playState === "paused") anim.play(); };
    link?.addEventListener("mouseenter", pause);
    link?.addEventListener("mouseleave", resume);
    return () => { stopped = true; anim?.cancel(); if (wait) clearTimeout(wait); link?.removeEventListener("mouseenter", pause); link?.removeEventListener("mouseleave", resume); };
  }, [moving]);

  if (!live || SKIP.some((re) => re.test(pathname))) return null;
  const onNavPage = NAV_PAGES.some((re) => re.test(pathname));
  if ((placement === "top") === onNavPage) return null;

  const item = (
    <span className="flex shrink-0 items-center gap-8 pl-4 pr-4">
      <span>{MESSAGE}</span>
      <span aria-hidden className="text-red-200">●</span>
    </span>
  );
  return (
    <Link href="/schedule" aria-label={MESSAGE} className="coach-home-ticker group block overflow-hidden bg-red-700 text-white hover:bg-red-800 border-b border-red-900/40">
      <div ref={trackRef} className="flex w-max py-1.5 text-xs sm:text-sm font-semibold uppercase tracking-wider" aria-hidden>
        {item}{item}{item}{item}
        {item}{item}{item}{item}
      </div>
    </Link>
  );
}
