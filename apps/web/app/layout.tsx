import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { SiteHeader } from "./site-header";
import { BRAND, DEFAULT_LOCALE, SHORT_NAME, SITE_NAME, SITE_URL } from "./site";
import Telemetry from "./telemetry";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const viewport: Viewport = { themeColor: BRAND.mint, colorScheme: "light" };

// Canonical URLs, social cards and search descriptions belong to public pages
// only. Never inherit a marketing URL on a private box or confirmation page.
export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: SITE_NAME, template: `%s | ${SITE_NAME}` },
  applicationName: SITE_NAME,
  appleWebApp: { title: SHORT_NAME, capable: true },
  authors: [{ name: "Matt Lewis", url: "https://github.com/malewis5" }],
  creator: "Matt Lewis",
  category: "technology",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang={DEFAULT_LOCALE}
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <SiteHeader />
        {children}
        <Telemetry />
      </body>
    </html>
  );
}
