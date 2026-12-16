"use client";

import { useState } from "react";
import { formatTrainerForDisplay, normalizeTrainerNameForComparison, sortTrainerNames } from "@/lib/trainers";
import type { PairedTime } from "@/lib/paired-times";

// Paired times tab: every paired time (a group and a private at the same date,
// time, trainer and location in the Google Sheet) and which side holds it.
// The owner sees all of them (with a trainer filter); a trainer sees only
// their own (the server filters them). Clients never see this; the site just
// shows the side that's still open (see src/lib/paired-times.ts).

export interface PairedPerson { kids: string; parent: string; players: number }
export interface PairedUpcoming {
  pair: PairedTime;
  status: "open" | "group" | "private" | "clash";
  group: PairedPerson[];
  private: PairedPerson[];
}
export interface PairedData { pairs: PairedTime[]; upcoming: PairedUpcoming[]; past?: PairedUpcoming[] }

const names = (people: PairedPerson[]) => people.map((p) => p.kids || p.parent || "—").join(", ");
const players = (people: PairedPerson[]) => people.reduce((n, p) => n + (p.players || 1), 0);

function sortKey(p: PairedTime) {
  const d = new Date(`${p.date} 12:00:00`).getTime();
  const m = p.startTime.match(/(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  const mins = m ? ((parseInt(m[1]) % 12) + (m[3].toUpperCase() === "PM" ? 12 : 0)) * 60 + parseInt(m[2]) : 0;
  return d + mins * 60000;
}

export default function PairedTimesTab({ data, error, onRefresh, showTrainerFilter = false }: { data: PairedData | null; error: string; onRefresh: () => void; showTrainerFilter?: boolean }) {
  if (error) return <p className="text-sm text-red-400">{error}</p>;
  if (!data) return <p className="text-sm text-brown-400">Loading paired times…</p>;
  return <PairedList data={data} onRefresh={onRefresh} showTrainerFilter={showTrainerFilter} />;
}

function PairedList({ data, onRefresh, showTrainerFilter }: { data: PairedData; onRefresh: () => void; showTrainerFilter: boolean }) {
  const [view, setView] = useState<"upcoming" | "past">("upcoming");
  const [trainer, setTrainer] = useState("all");
  const isPast = view === "past";
  // Trainers who have any paired time, shown by their sheet spelling (first seen).
  const trainers = (() => {
    const seen = new Map<string, string>();
    for (const u of [...data.upcoming, ...(data.past || [])]) {
      const k = normalizeTrainerNameForComparison(u.pair.trainer);
      if (!seen.has(k)) seen.set(k, u.pair.trainer);
    }
    return sortTrainerNames([...seen.values()]);
  })();
  const byTrainer = (u: PairedUpcoming) => trainer === "all" || normalizeTrainerNameForComparison(u.pair.trainer) === normalizeTrainerNameForComparison(trainer);
  const upcoming = data.upcoming.filter(byTrainer), past = (data.past || []).filter(byTrainer);
  // Upcoming soonest first; past most recent first.
  const list = [...(isPast ? past : upcoming)].sort((a, b) => (isPast ? sortKey(b.pair) - sortKey(a.pair) : sortKey(a.pair) - sortKey(b.pair)));
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1">
          {(["upcoming", "past"] as const).map((v) => (
            <button key={v} onClick={() => setView(v)} className={`rounded-full px-3 py-1.5 text-xs font-medium transition ${view === v ? "bg-mesa-accent text-white" : "border border-brown-700 text-brown-400 hover:text-white"}`}>
              {v === "upcoming" ? `Upcoming (${upcoming.length})` : `Past (${past.length})`}
            </button>
          ))}
        </div>
        {showTrainerFilter && trainers.length > 0 && (
          <label className="flex items-center gap-2">
            <span className="text-xs uppercase tracking-wider text-brown-500">Trainer</span>
            <select value={trainer} onChange={(e) => setTrainer(e.target.value)} className="rounded-lg border border-brown-700 bg-brown-800/60 px-3 py-1.5 text-sm text-white focus:border-mesa-accent focus:outline-none">
              <option value="all">All Trainers</option>
              {trainers.map((t) => <option key={t} value={t}>{formatTrainerForDisplay(t)}</option>)}
            </select>
          </label>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-brown-400 max-w-xl">
          A group and a private on the same date, time, trainer and location in the Google Sheet. Whichever is booked first
          takes the time; the other is removed from the site until everyone on the booked side is cancelled, removed or moved.
        </p>
        <button onClick={onRefresh} className="rounded-lg border border-brown-700 px-3 py-1.5 text-xs text-brown-300 hover:text-white">Refresh</button>
      </div>
      {list.length === 0 && (
        <p className="rounded-xl border border-brown-700 bg-brown-900/40 px-4 py-6 text-center text-sm text-brown-400">
          {isPast ? "No past paired times." : "No upcoming paired times. Add a private slot in the sheet with the same date, start and end time, location and trainer as a group."}
        </p>
      )}
      {list.map((u) => {
        const p = u.pair;
        const chip = isPast
          ? (u.status === "open" ? { cls: "bg-brown-800 text-brown-300", label: "Neither booked" }
            : u.status === "private" ? { cls: "bg-mesa-accent/30 text-mesa-accent", label: "Private took it" }
            : u.status === "group" ? { cls: "bg-blue-900/60 text-blue-300", label: `Group took it (${players(u.group)})` }
            : { cls: "bg-red-900/60 text-red-300", label: "Both booked" })
          : u.status === "open"
          ? { cls: "bg-green-900/50 text-green-300", label: "Both open" }
          : u.status === "private"
            ? { cls: "bg-mesa-accent/30 text-mesa-accent", label: "Private booked · group hidden" }
            : u.status === "group"
              ? { cls: "bg-blue-900/60 text-blue-300", label: `Group booked (${players(u.group)}) · private hidden` }
              : { cls: "bg-red-900/60 text-red-300", label: "Clash · both booked" };
        return (
          <div key={p.key} className={`rounded-xl border-2 px-4 py-3 ${u.status === "clash" ? "border-red-800 bg-red-950/30" : "border-brown-600 bg-brown-900/40"}`}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-white">{p.date}</span>
              <span className="text-sm text-brown-300">{p.startTime}-{p.endTime}</span>
              <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${chip.cls}`}>{chip.label}</span>
            </div>
            <div className="mt-1 text-xs text-brown-400">{formatTrainerForDisplay(p.trainer)} · {p.location}</div>
            <div className="mt-2 grid gap-1 text-xs sm:grid-cols-2">
              <div className={u.status === "private" ? "text-brown-500 line-through" : "text-brown-200"}>
                <span className="uppercase tracking-wider text-brown-500 mr-1">Group</span>
                {p.groups.join(" + ")}
                {u.group.length > 0 && <span className="text-brown-300"> · {names(u.group)}</span>}
              </div>
              <div className={u.status === "group" ? "text-brown-500 line-through" : "text-brown-200"}>
                <span className="uppercase tracking-wider text-brown-500 mr-1">Private</span>
                {u.private.length > 0 ? names(u.private) : isPast ? "not booked" : "open"}
              </div>
            </div>
            {u.status === "clash" && !isPast && (
              <p className="mt-2 text-xs text-red-300">{showTrainerFilter
                ? "Both sides are booked (most likely from a sheet edit). Nothing was cancelled; move or cancel one side if needed."
                : "Both sides are booked. Nothing was cancelled, and Artemios has been notified."}</p>
            )}
          </div>
        );
      })}
    </div>
  );
}
