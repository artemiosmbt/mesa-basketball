"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { setCampPromoGate } from "@/lib/camp-promo-gate";

// Holiday camp popup: shown once per visit (new tab or a fresh visit to the
// site, signed in or not) until the camp's first session starts. Visitors
// close it with the X to continue; "Reserve a spot" takes them to the camp.
// Details come from api/camp-promo (the Camps sheet), styled like the
// December camp card on /schedule, with a live countdown to the end of early
// bird (or to the camp itself once early bird is over).

interface Promo {
  name: string;
  dates: string;
  location: string;
  description: string;
  fullCampOnly: boolean;
  groups: { label: string; time: string; price: string; regularPrice: string | null; savings: number }[];
  earlyBirdEndsAt: string | null;
  startsAt: string;
}

// Pages where a popup would get in the way: staff tools, payment returns,
// account recovery, shared links.
const SKIP = [/^\/admin/, /^\/stpauls-practices/, /^\/w\//, /^\/booking-confirmed/, /^\/reset-password/, /^\/forgot-password/, /^\/auth/, /^\/virtual-training\/portal/];

const FLAKES = [
  { left: 4, size: 1.1, opacity: 0.7, duration: 9.5, delay: -3 },
  { left: 14, size: 0.8, opacity: 0.6, duration: 12, delay: -8 },
  { left: 25, size: 1.4, opacity: 0.55, duration: 13, delay: -1 },
  { left: 37, size: 0.9, opacity: 0.75, duration: 10, delay: -6 },
  { left: 49, size: 1.2, opacity: 0.65, duration: 14, delay: -10 },
  { left: 61, size: 0.8, opacity: 0.8, duration: 11, delay: -4 },
  { left: 72, size: 1.5, opacity: 0.5, duration: 12.5, delay: -7 },
  { left: 83, size: 1, opacity: 0.7, duration: 9, delay: -2 },
  { left: 93, size: 1.2, opacity: 0.6, duration: 13.5, delay: -9 },
];

function parts(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return { days: Math.floor(s / 86400), hours: Math.floor((s % 86400) / 3600), mins: Math.floor((s % 3600) / 60), secs: s % 60 };
}

// `initial` is the popup data the server sent with the page (layout.tsx), so it
// opens as soon as the page is interactive; without it, it asks api/camp-promo.
export default function CampPromoPopup({ initial = null }: { initial?: Promo | null }) {
  const pathname = usePathname();
  const [promo, setPromo] = useState<Promo | null>(null);
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const closeRef = useRef<HTMLButtonElement>(null);

  const skip = SKIP.some((re) => re.test(pathname || ""));
  const storageKey = promo ? `mesa_camp_promo_seen:${promo.name}:${promo.startsAt}` : "";

  useEffect(() => {
    if (skip) { setCampPromoGate("clear"); return; }
    let cancelled = false;
    (initial ? Promise.resolve(initial) : fetch("/api/camp-promo").then((r) => r.json()).then((d) => d?.promo as Promo | null))
      .then((p) => {
        if (cancelled) return;
        if (!p || Date.parse(p.startsAt) <= Date.now()) { setCampPromoGate("clear"); return; }
        try {
          if (sessionStorage.getItem(`mesa_camp_promo_seen:${p.name}:${p.startsAt}`)) { setCampPromoGate("clear"); return; }
        } catch {}
        setPromo(p);
        setOpen(true);
        setCampPromoGate("open");
      })
      .catch(() => setCampPromoGate("clear"));
    return () => { cancelled = true; };
    // Once per page load; client-side navigation keeps the same visit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    return () => { clearInterval(t); document.body.style.overflow = prevOverflow; };
  }, [open]);

  function close() {
    try { sessionStorage.setItem(storageKey, "1"); } catch {}
    setOpen(false);
    setCampPromoGate("clear");
  }

  if (!open || !promo || skip) return null;
  const startsMs = Date.parse(promo.startsAt);
  if (now >= startsMs) return null;
  const ebMs = promo.earlyBirdEndsAt ? Date.parse(promo.earlyBirdEndsAt) : 0;
  const earlyBird = ebMs > now;
  const left = parts((earlyBird ? ebMs : startsMs) - now);
  const maxSavings = Math.max(0, ...promo.groups.map((g) => g.savings));

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="camp-promo-title">
      <div className="candy-stripe-thin camp-promo-pop w-full max-w-md rounded-2xl p-[3px] shadow-2xl shadow-sky-400/30">
        <div className="relative max-h-[88vh] overflow-y-auto overflow-x-hidden rounded-[14px] bg-gradient-to-b from-sky-300 via-sky-600 to-blue-900 px-5 pb-12 pt-7 text-center sm:px-7">
          <div aria-hidden className="festive-snow pointer-events-none absolute inset-0" />
          <div aria-hidden className="pointer-events-none absolute inset-0">
            {FLAKES.map((f, i) => (
              <span key={i} className="festive-flake" style={{ left: `${f.left}%`, fontSize: `${f.size}rem`, opacity: f.opacity, animationDuration: `${f.duration}s`, animationDelay: `${f.delay}s` }}>❄</span>
            ))}
          </div>
          <svg aria-hidden viewBox="0 0 400 30" preserveAspectRatio="none" className="pointer-events-none absolute inset-x-0 bottom-0 h-8 w-full">
            <path d="M0 18 Q20 8 45 15 T95 13 T150 16 T205 11 T260 15 T315 12 T365 16 T400 12 V30 H0 Z" fill="#f8fafc" fillOpacity="0.9" />
            <path d="M0 23 Q30 16 60 21 T125 20 T190 22 T255 19 T320 22 T400 19 V30 H0 Z" fill="#e0f2fe" />
          </svg>

          <button
            ref={closeRef}
            onClick={close}
            aria-label="Close"
            className="absolute right-2.5 top-2.5 z-10 flex h-9 w-9 items-center justify-center rounded-full bg-blue-950/60 text-white ring-1 ring-white/50 transition hover:bg-blue-950/90"
          >
            <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>

          <div className="relative">
            <p className="inline-flex items-center gap-1.5 rounded-full bg-sky-100/90 px-3 py-0.5 text-[11px] font-bold uppercase tracking-wider text-sky-900 ring-1 ring-white/60">
              <span aria-hidden>❄️</span> Winter Break <span aria-hidden>⛄</span>
            </p>
            <h2 id="camp-promo-title" className="mt-2 font-[family-name:var(--font-fira-cond)] text-[1.6rem] font-extrabold uppercase leading-tight tracking-wide text-white drop-shadow sm:text-[1.85rem]">{promo.name}</h2>
            <p className="mt-1 text-sm font-semibold text-sky-50">{promo.dates} &bull; {promo.location}</p>

            <div className="mt-4 rounded-xl bg-blue-950/55 px-3 py-3 ring-1 ring-sky-200/40">
              <p className="text-[11px] font-bold uppercase tracking-wider text-sky-100">
                {earlyBird ? `Early bird ends in${maxSavings ? ` · save up to $${maxSavings}` : ""}` : "Camp starts in"}
              </p>
              <div className="mt-2 flex justify-center gap-2">
                {([["days", left.days], ["hrs", left.hours], ["min", left.mins], ["sec", left.secs]] as const).map(([label, v]) => (
                  <div key={label} className="w-14 rounded-lg bg-white/95 py-1.5 shadow">
                    <p className="font-[family-name:var(--font-oswald)] text-2xl font-bold leading-none text-blue-900 tabular-nums">{String(v).padStart(2, "0")}</p>
                    <p className="mt-0.5 text-[10px] font-semibold uppercase tracking-wide text-blue-900/70">{label}</p>
                  </div>
                ))}
              </div>
            </div>

            <div className="mt-3 grid gap-2">
              {promo.groups.map((g) => (
                <div key={g.label + g.time} className="flex items-center justify-between gap-3 rounded-lg border border-sky-200/50 bg-blue-950/60 px-3 py-2 text-left">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-white">{g.label}</p>
                    <p className="text-xs text-sky-100/80">{g.time}</p>
                  </div>
                  <p className="shrink-0 text-right">
                    <span className={`text-lg font-bold ${g.regularPrice ? "text-green-400" : "text-mesa-accent"}`}>{g.price}</span>
                    {g.regularPrice && <span className="ml-1.5 text-xs text-sky-100/70 line-through">{g.regularPrice}</span>}
                  </p>
                </div>
              ))}
            </div>

            <a
              href="/schedule#camps"
              onClick={close}
              className="mt-4 inline-block rounded-lg bg-mesa-accent px-6 py-2.5 text-sm font-bold uppercase tracking-wide text-white shadow-lg transition hover:bg-yellow-600"
            >
              Reserve a spot
            </a>
            <p className="mt-2 text-[11px] font-semibold uppercase tracking-wide text-sky-50/90">Limited spots{promo.fullCampOnly ? " · full camp registration" : ""}</p>
          </div>
        </div>
      </div>
    </div>
  );
}
