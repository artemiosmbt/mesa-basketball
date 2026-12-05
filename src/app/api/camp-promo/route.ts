import { NextResponse } from "next/server";
import { getCampPromo } from "@/lib/camp-promo";

export const dynamic = "force-dynamic";

// The holiday camp popup's data (src/lib/camp-promo.ts). The popup normally
// gets it with the page from layout.tsx; this is the fallback.
export async function GET() {
  return NextResponse.json({ promo: await getCampPromo() });
}
