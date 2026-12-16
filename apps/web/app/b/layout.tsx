import type { ReactNode } from "react";
import { SiteHeader } from "../site-header";

// Existing QR reports have their own footer and do not require an account.
export default function BoxLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <SiteHeader />
      {children}
    </>
  );
}
