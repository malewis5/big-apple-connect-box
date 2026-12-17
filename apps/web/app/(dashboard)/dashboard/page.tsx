import { Suspense } from "react";
import { getContent } from "../../content";
import { PAGE_SHELL } from "../../ui";
import { AccountHeader } from "../account-header";
import { OwnedBoxes } from "./owned-boxes";

export async function generateMetadata() {
  const { dashboard } = await getContent();
  return { title: dashboard.title };
}

export default async function DashboardPage({ searchParams }: PageProps<"/dashboard">) {
  const { dashboard, boxPage } = await getContent();
  return (
    <>
      <AccountHeader />
      <main
        id="main"
        tabIndex={-1}
        aria-label={dashboard.title}
        className={`${PAGE_SHELL} border-t border-ink/10 px-6 pt-10 pb-20 print:bg-white print:text-black`}
      >
        <Suspense fallback={<p role="status" className="text-center text-copy">{boxPage.checking}</p>}>
          <OwnedBoxes searchParams={searchParams} />
        </Suspense>
      </main>
    </>
  );
}
