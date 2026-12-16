import { getSessionCookie } from "better-auth/cookies";
import { headers } from "next/headers";
import { Suspense, type ReactNode } from "react";
import { getContent } from "../content";
import { SiteFooter } from "../info-page";
import { MarketingNavigation, SiteHeader } from "../site-header";
import Telemetry from "../telemetry";
import { AccountLink } from "./account-link";

// The cookie is a navigation hint only. /dashboard verifies the session.
async function AccountNavigation() {
  const hasSessionCookie = Boolean(getSessionCookie(await headers()));
  const { header, dashboard } = await getContent();
  return <AccountLink hasSessionCookie={hasSessionCookie} signIn={header.signIn} dashboard={dashboard.title} />;
}

export default async function MarketingLayout({ children }: { children: ReactNode }) {
  const { dashboard } = await getContent();
  return (
    <>
      <SiteHeader>
        <MarketingNavigation>
          <div className="grid justify-items-end text-sm font-medium text-emerald-900">
            <span aria-hidden="true" className="invisible col-start-1 row-start-1 min-h-11">{dashboard.title}</span>
            <Suspense fallback={null}>
              <AccountNavigation />
            </Suspense>
          </div>
        </MarketingNavigation>
      </SiteHeader>
      {children}
      <SiteFooter />
      <Telemetry />
    </>
  );
}
