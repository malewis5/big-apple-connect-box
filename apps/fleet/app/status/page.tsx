import { BreakdownCard } from "@/components/status/breakdown-card";
import { FailingUpdates } from "@/components/status/failing-updates";
import { KpiStrip } from "@/components/status/kpi-strip";
import { RecentEvents } from "@/components/status/recent-events";
import { VersionRollout } from "@/components/status/version-rollout";
import { healthErrorBreakdown, readFleet, resultBreakdown, summarizeFleet, versionBreakdown } from "../fleet";
import { Frame } from "../frame";
import { requireOperator } from "../../lib/session.ts";
import { readFleetEvents } from "../store";

export const metadata = { title: "Status | Big Apple Connect Box" };

// Fleet health and rollout. An empty fleet keeps the whole layout, with zero
// figures and calm empty panels.
async function Status() {
  await requireOperator();
  const [{ boxes, latest }, events] = await Promise.all([readFleet(), readFleetEvents(20)]);
  const summary = summarizeFleet(boxes, latest);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <KpiStrip summary={summary} />
      <div className="grid min-w-0 grid-cols-1 items-start gap-6 lg:grid-cols-12">
        <VersionRollout
          className="lg:col-span-7"
          versions={versionBreakdown(boxes, latest)}
          total={summary.total}
          latest={latest}
        />
        <BreakdownCard
          className="lg:col-span-5"
          results={resultBreakdown(boxes)}
          healthErrors={healthErrorBreakdown(boxes)}
          total={summary.total}
          reporting={summary.reporting}
        />
      </div>
      <FailingUpdates failing={boxes.filter((box) => box.failing)} total={summary.total} />
      <RecentEvents events={events} />
    </div>
  );
}

export default function Page() {
  return (
    <Frame
      title="Status"
      activeNav="status"
      description="Fleet health and rollout, from each box's latest hourly check-in."
    >
      <Status />
    </Frame>
  );
}
