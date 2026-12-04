import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { readOtaPausedBanner } from "../src/lib/runtime";
import "./globals.css";

export const metadata: Metadata = {
  title: "Big Apple Connect Fleet",
  description: "Private OTA control plane for Big Apple Connect managed boxes",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const bannerState = await readOtaPausedBanner();

  return (
    <html lang="en">
      <body>
        <header>
          <nav>
            <strong>BAC Fleet</strong>
            <Link href="/">Fleet</Link>
            <Link href="/releases">Releases</Link>
            <Link href="/rollouts">Rollouts</Link>
          </nav>
          {bannerState === "paused" && <span className="badge badge-amber">OTA PAUSED</span>}
          {bannerState === "unknown" && (
            <span className="badge badge-red">OTA status unknown</span>
          )}
        </header>
        <main>
          {bannerState === "paused" && (
            <div className="banner">
              Global kill switch ota-paused is enabled in Vercel Flags. No update directives are
              being offered.
            </div>
          )}
          {bannerState === "unknown" && (
            <div className="banner-error">
              Could not read the ota-paused flag from big-apple-connect-checkin (check
              CHECKIN_FLAGS_PROJECT_ID and Vercel Flags Project Connection). Actual check-in
              behavior is unknown from this dashboard.
            </div>
          )}
          {children}
        </main>
      </body>
    </html>
  );
}
