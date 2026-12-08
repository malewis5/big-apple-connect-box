import "./globals.css";
import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";

// globals.css maps Tailwind's font-sans and font-mono to these variables.
const sans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const mono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "Fleet | Big Apple Connect Box",
  robots: { index: false, follow: false },
};

// The look is https://vercel.com/design.md in Tailwind CSS (app/globals.css).
// The components are UI SDK's (https://ui-sdk.dev), styled in components/ui.
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body className="bg-background text-foreground font-sans antialiased">{children}</body>
    </html>
  );
}
