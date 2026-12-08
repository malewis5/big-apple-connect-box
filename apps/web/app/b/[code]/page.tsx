import type { Metadata } from "next";
import { Suspense } from "react";
import { fetchBoxStatus, normalizeSetupCode } from "../../api/box-status/status";
import { getContent } from "../../content";
import { SiteFooter } from "../../info-page";
import BoxStatus, { type BoxStatusLabels, type BoxView } from "./box-status";

// Where the QR sticker on a box leads: /b/<setup code>. A resident lands here
// right after plugging the box in, to see that it's working. The page shell
// is static; the box's status is read per request inside <Suspense>, then
// box-status.tsx keeps it fresh in the browser through /api/box-status.
// Every box has its own address, so search engines are asked not to list any.
export async function generateMetadata(): Promise<Metadata> {
  const { boxStatus } = await getContent();
  return {
    title: boxStatus.title,
    description: boxStatus.description,
    alternates: { canonical: null },
    robots: { index: false, follow: false },
  };
}

export default async function BoxPage({ params }: PageProps<"/b/[code]">) {
  const { boxStatus: c } = await getContent();
  const labels: BoxStatusLabels = {
    codeLabel: c.codeLabel,
    checking: c.checking,
    unavailable: c.unavailable,
    online: c.online,
    waiting: c.waiting,
    offline: c.offline,
    lights: c.lights,
    notFound: c.notFound,
    help: c.help,
    helpHref: c.helpHref,
  };
  return (
    <div className="flex flex-1 flex-col bg-white text-zinc-900">
      <main id="main" tabIndex={-1} className="mx-auto w-full max-w-2xl flex-1 px-6 pt-8 pb-24 outline-none sm:pt-16">
        <Suspense fallback={<Checking label={c.checking} />}>
          <LiveStatus params={params} labels={labels} />
        </Suspense>
      </main>
      {/* The footer's links read the current path, which on this dynamic
          route is only known per request. */}
      <Suspense>
        <SiteFooter />
      </Suspense>
    </div>
  );
}

async function LiveStatus({ params, labels }: { params: Promise<{ code: string }>; labels: BoxStatusLabels }) {
  const { code } = await params;
  const normalized = normalizeSetupCode(code);
  let initial: BoxView = "not_found";
  if (normalized) {
    const result = await fetchBoxStatus(normalized);
    initial = result.kind === "found" ? result.status.status : result.kind;
  }
  return <BoxStatus code={normalized} initial={initial} labels={labels} />;
}

function Checking({ label }: { label: string }) {
  return (
    <p role="status" className="flex min-h-12 items-center gap-3 text-lg text-zinc-600">
      <span className="size-3 rounded-full bg-zinc-300 motion-safe:animate-pulse" aria-hidden="true" />
      {label}
    </p>
  );
}
