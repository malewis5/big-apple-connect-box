import { getSessionCookie } from "better-auth/cookies";
import { headers } from "next/headers";
import Link from "next/link";
import { Suspense, type ReactNode } from "react";
import { getContent } from "../content";
import { SiteFooter } from "../info-page";
import { SiteHeader } from "../site-header";
import Telemetry from "../telemetry";

// The cookie is a navigation hint only. /dashboard verifies the session.
async function AccountLink({ signIn, dashboard }: { signIn: string; dashboard: string }) {
  const hasCookie = Boolean(getSessionCookie(await headers()));
  return (
    <Link
      href={hasCookie ? "/dashboard" : "/sign-in"}
      prefetch={false}
      className="col-start-1 row-start-1 inline-flex min-h-11 items-center rounded-sm underline-offset-4 hover:text-ink hover:underline"
    >
      {hasCookie ? dashboard : signIn}
    </Link>
  );
}

export default async function MarketingLayout({ children }: { children: ReactNode }) {
  const { header, dashboard } = await getContent();
  return (
    <>
      <SiteHeader accountLink={
        <div className="grid justify-items-end text-sm font-medium text-emerald-900">
          <span aria-hidden="true" className="invisible col-start-1 row-start-1 min-h-11">{dashboard.title}</span>
          <Suspense fallback={null}>
            <AccountLink signIn={header.signIn} dashboard={dashboard.title} />
          </Suspense>
        </div>
      } />
      {children}
      <SiteFooter />
      <Telemetry />
    </>
  );
}
