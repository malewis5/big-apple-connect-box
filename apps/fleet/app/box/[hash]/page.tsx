import { notFound } from "next/navigation";
import { Suspense } from "react";
import { BoxDiagnostics } from "@/components/box/box-diagnostics";
import { BoxEvents } from "@/components/box/box-events";
import { BoxFacts } from "@/components/box/box-facts";
import { BoxIdentity } from "@/components/box/box-identity";
import { BoxHistorySkeleton, BoxPageSkeleton } from "@/components/box/box-skeleton";
import { CheckinActivity } from "@/components/box/checkin-activity";
import { HealthTelemetry } from "@/components/box/health-telemetry";
import { SetupShipping } from "@/components/box/setup-shipping";
import { Skeleton } from "@/components/ui/skeleton";
import { readFleet } from "../../fleet";
import { Frame } from "../../frame";
import { requireOperator } from "../../../lib/session.ts";
import { readBoxDiagnostics, readHistory } from "../../store";

export const metadata = { title: "Box | Big Apple Connect Box" };

type Params = Promise<{ hash: string }>;

// The last step of the trail: the box's short ID, read from the address.
async function ShortHash({ params }: { params: Params }) {
  const { hash } = await params;
  return <>{hash.slice(0, 8)}</>;
}

// One box's identity, facts and health, from the fleet read alone. Anything
// that isn't an approved box's hash is a 404.
async function Box({ params }: { params: Params }) {
  await requireOperator();
  const { hash } = await params;
  const { boxes, latest } = await readFleet();
  const box = boxes.find((box) => box.key === hash);
  if (!box) notFound();
  return (
    <>
      <BoxIdentity box={box} />
      <BoxFacts box={box} latest={latest} />
      <HealthTelemetry health={box.health} />
      <SetupShipping box={box} />
    </>
  );
}

// The box's 30 days of check-ins, its faults and its event log: the heavier
// reads, so they stream on their own and never hold up the box's identity
// and health. They land together, last on the page, so nothing moves.
async function BoxHistory({ params }: { params: Params }) {
  await requireOperator();
  const { hash } = await params;
  const [history, diagnostics] = await Promise.all([readHistory(hash), readBoxDiagnostics(hash)]);
  if (!history) notFound();
  return (
    <>
      <CheckinActivity days={history.days} />
      <BoxDiagnostics rows={diagnostics} />
      <BoxEvents events={history.events} />
    </>
  );
}

// The frame, the trail and the page's static chrome are in the prerendered
// shell. The box streams into BoxPageSkeleton; its history, read alongside it
// in a nested boundary, is shown no sooner than the box, in its own skeleton.
export default function Page({ params }: { params: Params }) {
  return (
    <Frame
      title="Box"
      // BoxIdentity is the page's one heading: the short ID and its state.
      hideHeader
      activeNav="fleet"
      manageSuspense
      breadcrumbs={[
        { label: "Fleet", href: "/" },
        {
          label: (
            <Suspense fallback={<Skeleton className="inline-block h-4 w-16 align-middle" />}>
              <ShortHash params={params} />
            </Suspense>
          ),
          mono: true,
        },
      ]}
    >
      <Suspense fallback={<BoxPageSkeleton />}>
        <div className="flex min-w-0 flex-col gap-6">
          <Box params={params} />
          <Suspense fallback={<BoxHistorySkeleton />}>
            <BoxHistory params={params} />
          </Suspense>
        </div>
      </Suspense>
    </Frame>
  );
}
