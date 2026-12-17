import type { ReactNode } from "react";
import { SiteFooter } from "../info-page";
import { SiteHeader } from "../site-header";
import Telemetry from "../telemetry";

export default function MarketingLayout({ children }: { children: ReactNode }) {
  return (
    <>
      <SiteHeader />
      {children}
      <SiteFooter />
      <Telemetry />
    </>
  );
}
