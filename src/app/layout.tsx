import type { Metadata } from "next";
import { Oswald, Fira_Sans_Condensed } from "next/font/google";
import "./globals.css";
import { AppInstallBanner, AppInstallDesktopPopup } from "./AppInstall";
import CampPromoPopup from "./CampPromoPopup";
import CoachHomeTicker from "./CoachHomeTicker";
import { getCampPromo } from "@/lib/camp-promo";

const oswald = Oswald({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-oswald",
});

const firaCond = Fira_Sans_Condensed({
  subsets: ["latin", "greek"],
  weight: ["700", "800", "900"],
  variable: "--font-fira-cond",
});

export const metadata: Metadata = {
  title: {
    default: "Long Island Basketball Training | Mesa Basketball Training",
    template: "%s | Mesa Basketball Training",
  },
  // No manual `icons` field here on purpose — src/app/icon.png and
  // src/app/apple-icon.png are Next's file-convention names, auto-detected
  // and auto-linked (<link rel="icon">/<link rel="apple-touch-icon">) with
  // zero config. Declaring `icons` manually (even just for one of the two)
  // silently disables that auto-detection for BOTH, which is exactly what
  // regressed the browser-tab icon down to the small public/favicon.ico
  // fallback instead of a smoothly-downscaled 512x512 PNG.
  description:
    "Long Island basketball training with former D1 and international professional player Artemios Gavalas. Group sessions, private lessons, and mini camps for all ages.",
  keywords: [
    "Long Island basketball training",
    "basketball training Long Island",
    "youth basketball training Long Island",
    "private basketball lessons Long Island",
    "basketball camps Long Island",
    "basketball trainer Nassau County",
    "basketball trainer Suffolk County",
    "elite basketball training Long Island",
    "AAU basketball training Long Island",
    "Artemios Gavalas",
    "Mesa Basketball Training",
  ],
  metadataBase: new URL("https://www.mesabasketballtraining.com"),
  alternates: {
    canonical: "/",
  },
  openGraph: {
    title: "Long Island Basketball Training | Mesa Basketball Training",
    description: "Long Island basketball training with former D1 and international professional player Artemios Gavalas.",
    url: "https://www.mesabasketballtraining.com",
    siteName: "Mesa Basketball Training",
    images: [{ url: "/og-image.jpg", width: 1200, height: 630 }],
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Long Island Basketball Training | Mesa Basketball Training",
    description: "Long Island basketball training. Group sessions, private lessons, and mini camps.",
    images: ["/og-image.jpg"],
  },
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Sent with the page so the holiday camp popup opens without waiting on a second request.
  const campPromo = await getCampPromo().catch(() => null);
  return (
    <html lang="en">
      <head>
        <meta name="color-scheme" content="light" />
      </head>
      <body className={`${oswald.variable} ${firaCond.variable} antialiased`}>
        <CoachHomeTicker placement="top" />
        {children}
        <AppInstallBanner />
        <AppInstallDesktopPopup />
        <CampPromoPopup initial={campPromo} />
      </body>
    </html>
  );
}
