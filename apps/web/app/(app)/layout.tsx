import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { BoxMark } from "../box-mark";
import { SITE_NAME } from "../site";

export const metadata: Metadata = {
  robots: { index: false, follow: false },
  referrer: "no-referrer",
  openGraph: null,
  twitter: null,
};

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <main className="mx-auto w-full max-w-lg px-6 py-12 text-ink sm:px-8 sm:py-24">
      <Link href="/" className="mb-8 inline-flex min-h-11 items-center gap-2.5 rounded-sm font-semibold tracking-tight">
        <BoxMark />
        {SITE_NAME}
      </Link>
      {children}
    </main>
  );
}
