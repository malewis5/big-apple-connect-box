import type { Metadata } from "next";
import { Suspense } from "react";
import { hashToken, type BoxViewData } from "@/lib/measurements/model";
import { getMeasurementsStore } from "@/lib/measurements/postgres-store";
import { DEFAULT_WINDOW_DAYS, isValidViewToken } from "@/lib/measurements/validate";
import { getContent, type Content } from "../../content";
import { SiteFooter } from "../../info-page";
import BoxDashboard, { type InitialBoxResult } from "./box-dashboard";

// Where the QR sticker on a box leads: /b/<view_token>. Every box has its own
// unguessable URL, so search engines are asked never to index or follow it.
export async function generateMetadata(): Promise<Metadata> {
  const { boxPage } = await getContent();
  return {
    title: boxPage.title,
    description: boxPage.description,
    alternates: { canonical: null },
    robots: { index: false, follow: false },
  };
}

export default async function ResidentBoxPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { boxPage } = await getContent();
  return (
    <div className="flex flex-1 flex-col bg-white text-zinc-900">
      <main
        id="main"
        tabIndex={-1}
        className="mx-auto w-full max-w-4xl flex-1 px-6 pt-8 pb-24 outline-none sm:pt-14"
      >
        <Suspense fallback={<LoadingState label={boxPage.checking} />}>
          <LiveBox params={params} labels={boxPage} />
        </Suspense>
      </main>
      <Suspense>
        <SiteFooter />
      </Suspense>
    </div>
  );
}

async function LiveBox({
  params,
  labels,
}: {
  params: Promise<{ token: string }>;
  labels: Content["boxPage"];
}) {
  const { token } = await params;

  let initial: InitialBoxResult;
  const store = getMeasurementsStore();
  if (!store) {
    initial = { kind: "unavailable" };
  } else if (!isValidViewToken(token)) {
    initial = { kind: "not_found" };
  } else {
    try {
      const data: BoxViewData | null = await store.getBoxViewByTokenHash(
        hashToken(token),
        DEFAULT_WINDOW_DAYS,
      );
      initial = data ? { kind: "found", data } : { kind: "not_found" };
    } catch {
      initial = { kind: "unavailable" };
    }
  }

  return <BoxDashboard token={token} initial={initial} labels={labels} />;
}

function LoadingState({ label }: { label: string }) {
  return (
    <p
      role="status"
      className="flex min-h-12 items-center gap-3 text-lg text-zinc-600"
    >
      <span
        className="size-3 rounded-full bg-zinc-300 motion-safe:animate-pulse"
        aria-hidden="true"
      />
      {label}
    </p>
  );
}
