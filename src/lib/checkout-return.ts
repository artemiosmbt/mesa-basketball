// Client-side half of api/checkout/release. Before sending someone to
// Stripe, remember that checkout in this tab (sessionStorage, so another tab
// of the site can never end a checkout this tab is still paying in). If they
// come back to one of our pages without paying (the browser's back button
// restores the page, often from the back-forward cache, so this listens for
// pageshow, not just mount), or Stripe's own back arrow sends them to our
// cancel_url with ?ref=, the checkout is ended right away and the slot is
// free again. /booking-confirmed forgets it once they've paid.
const KEY = "mesa_open_checkout";

export function goToCheckout(checkoutUrl: string): void {
  const m = checkoutUrl.match(/cs_(?:live|test)_[A-Za-z0-9]+/);
  try {
    if (m) sessionStorage.setItem(KEY, m[0]);
  } catch {}
  window.location.href = checkoutUrl;
}

export function forgetCheckout(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {}
}

export function releaseOpenCheckout(): Promise<void> {
  let sessionId: string | null = null;
  try {
    sessionId = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
  } catch {}
  const ref = new URLSearchParams(window.location.search).get("ref");
  if (!sessionId && !ref) return Promise.resolve();
  if (ref) {
    const url = new URL(window.location.href);
    url.searchParams.delete("ref");
    window.history.replaceState(window.history.state, "", url.toString());
  }
  return fetch("/api/checkout/release", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(sessionId ? { sessionId } : { ref }),
    keepalive: true,
  }).then(() => undefined, () => undefined);
}

// For a page a client can land on when coming back from Stripe.
export function watchForCheckoutReturn(onReleased?: () => void): () => void {
  const run = () => { releaseOpenCheckout().then(() => onReleased?.()); };
  run();
  const onShow = (e: PageTransitionEvent) => { if (e.persisted) run(); };
  window.addEventListener("pageshow", onShow);
  return () => window.removeEventListener("pageshow", onShow);
}
