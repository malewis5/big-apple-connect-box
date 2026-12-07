import "./fleet.css";
import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";

// The stylesheet below reads the two fonts from these variables.
const sans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const mono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "Fleet | Big Apple Connect Box",
  robots: { index: false, follow: false },
};

// The look is Vercel's published stylesheet (https://vercel.com/design.md),
// used as it is. The components are UI SDK's (https://ui-sdk.dev); fleet.css
// gives them its default look in the design's colours.
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body className="vbg-report">
        <link rel="stylesheet" href="https://vercel.com/geist/vercel-brand.css" precedence="vbg" />
        <div className="vbg-shell">{children}</div>
      </body>
    </html>
  );
}
