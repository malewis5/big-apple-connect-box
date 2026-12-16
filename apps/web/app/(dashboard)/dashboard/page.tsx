import { redirect } from "next/navigation";
import { Suspense } from "react";
import { currentUserId } from "@/lib/auth/server";
import { getContent } from "../../content";
import { StepArt } from "../../neighborhood";
import { SiteHeader } from "../../site-header";
import { HEADER_CTA } from "../../ui";
import { SignOutButton } from "./sign-out-button";

export async function generateMetadata() {
  const { dashboard } = await getContent();
  return { title: dashboard.title };
}

async function SessionAction() {
  if (!(await currentUserId())) redirect("/sign-in");
  const { dashboard } = await getContent();
  return <SignOutButton label={dashboard.signOut} error={dashboard.signOutError} />;
}

export default async function DashboardPage() {
  const { dashboard } = await getContent();
  return (
    <>
      <SiteHeader showNotice={false}>
        <Suspense fallback={
          <span aria-hidden="true" className={`${HEADER_CTA} invisible`}>{dashboard.signOut}</span>
        }>
          <SessionAction />
        </Suspense>
      </SiteHeader>
      <main
        id="main"
        tabIndex={-1}
        aria-label={dashboard.title}
        className="grid flex-1 place-items-center border-t border-ink/10 bg-paper px-6 pt-10 pb-20 text-center text-ink"
      >
        <div className="w-full max-w-lg">
          <div className="mx-auto max-w-xs sm:max-w-sm">
            <StepArt step="checks" />
          </div>
          <h1 className="mt-6 text-4xl font-semibold tracking-[-0.04em] text-balance sm:text-6xl">
            {dashboard.comingSoon}
          </h1>
          <p className="mx-auto mt-4 max-w-sm text-lg leading-relaxed text-balance text-copy">
            {dashboard.description}
          </p>
        </div>
      </main>
    </>
  );
}
