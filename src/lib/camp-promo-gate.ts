// Tells other on-screen motion (the coach-home ticker) whether the holiday camp
// popup is still covering the page. "pending" until the popup decides whether
// to show; "open" while it shows; "clear" once it's closed or won't show.
type GateState = "pending" | "open" | "clear";

let state: GateState = "pending";
const listeners = new Set<(s: GateState) => void>();

export function setCampPromoGate(next: GateState) {
  if (state === next) return;
  state = next;
  listeners.forEach((l) => l(state));
}

export const campPromoGate = () => state;

/** Calls `fn` once the popup isn't blocking the page (immediately if it already isn't). Returns an unsubscribe. */
export function whenCampPromoClear(fn: () => void): () => void {
  if (state === "clear") { fn(); return () => {}; }
  const l = (s: GateState) => { if (s === "clear") { listeners.delete(l); fn(); } };
  listeners.add(l);
  return () => listeners.delete(l);
}
