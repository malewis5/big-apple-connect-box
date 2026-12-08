import { notFound } from "next/navigation";
import { Suspense } from "react";
import { BoxEvents } from "@/components/box/box-events";
import { BoxFacts } from "@/components/box/box-facts";
import { BoxIdentity } from "@/components/box/box-identity";
import { CheckinActivity } from "@/components/box/checkin-activity";
import { HealthTelemetry } from "@/components/box/health-telemetry";
import { readFleet } from "../../fleet";
import { Frame } from "../../frame";
import { requireOperator } from "../../../lib/session.ts";
import { readHistory } from "../../store";

export const metadata = { title: "Box | Big Apple Connect Box" };

type Params = Promise<{ hash: string }>;

// The last step of the trail: the box's short ID, read from the address.
async function ShortHash({ params }: { params: Params }) {
  const { hash } = await params;
  return <>{hash.slice(0, 8)}</>;
}

// One box's telemetry and history.
async function Box({ params }: { params: Params }) {
  await requireOperator();
  const { hash } = await params;
  const [{ boxes, latest }, history] = await Promise.all([readFleet(), readHistory(hash)]);
  const box = boxes.find((box) => box.key === hash);
  if (!box || !history) notFound();
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <BoxIdentity box={box} />
      <BoxFacts box={box} latest={latest} />
      <HealthTelemetry health={box.health} />
      <CheckinActivity days={history.days} />
      <BoxEvents events={history.events} />
    </div>
  );
}

export default function Page({ params }: { params: Params }) {
  return (
    <Frame
      title="Box"
      // BoxIdentity is the page's one heading: the short ID and its state.
      hideHeader
      activeNav="fleet"
      breadcrumbs={[
        { label: "Fleet", href: "/" },
        {
          label: (
            <Suspense fallback="…">
              <ShortHash params={params} />
            </Suspense>
          ),
          mono: true,
        },
      ]}
    >
      <Box params={params} />
    </Frame>
  );
}
