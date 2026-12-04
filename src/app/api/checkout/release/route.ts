import { NextRequest, NextResponse } from "next/server";
import { findPendingCheckoutSessionId, isRateLimited } from "@/lib/supabase";
import { getStripe } from "@/lib/stripe";
import { expireAbandonedCheckoutSession } from "@/lib/booking-finalize";

// A client who leaves the Stripe page without paying (Stripe's own back
// arrow, the browser's back button) lands back on our site. Stripe would
// otherwise keep that checkout open for its 30-minute minimum, so the
// booking sat as "awaiting payment" and held the slot the whole time. This
// ends the checkout right away instead: Stripe expires it (so the old page
// can't be paid later), and the booking goes through the exact same
// abandonment path the checkout.session.expired webhook uses (credits given
// back, slot freed, the usual abandoned-checkout email). That webhook still
// arrives afterwards and finds nothing left to do.
//
// Identified by either the Stripe session id (remembered in the tab that
// went to Stripe, see lib/checkout-return.ts) or our own reference from the
// cancel_url (a booking batch id, or "pkg:<id>" for a monthly package). Both
// are unguessable ids, and only a checkout that is still unpaid is touched.
const SESSION_ID = /^cs_(live|test)_[A-Za-z0-9]{10,200}$/;

export async function POST(req: NextRequest) {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
  if (await isRateLimited(`checkout-release:ip:${ip}`, 30, 10 * 60 * 1000)) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }
  const body = await req.json().catch(() => ({}));
  const sessionIdIn = typeof body.sessionId === "string" ? body.sessionId : "";
  const ref = typeof body.ref === "string" ? body.ref : "";
  const sessionId = SESSION_ID.test(sessionIdIn) ? sessionIdIn : ref ? await findPendingCheckoutSessionId(ref) : null;
  if (!sessionId) return NextResponse.json({ released: false });

  try {
    const stripe = getStripe();
    let session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.payment_status === "paid" || session.status === "complete") {
      // They did pay (went back after paying, before Stripe redirected).
      // The completed-payment webhook confirms it; never expire this one.
      return NextResponse.json({ released: false, paid: true });
    }
    if (session.status === "open") session = await stripe.checkout.sessions.expire(sessionId);
    if (session.status === "expired") await expireAbandonedCheckoutSession(session);
    return NextResponse.json({ released: session.status === "expired" });
  } catch (err) {
    // Leave it to the webhook / daily sweep rather than guess.
    console.error("checkout release failed:", err);
    return NextResponse.json({ released: false });
  }
}
