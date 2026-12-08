import { Suspense } from "react";
import { RecentEvents } from "@/components/status/recent-events";
import { RecentEventsSkeleton, StatusOverviewSkeleton } from "@/components/status/status-skeleton";
import { StatusSummary } from "@/components/status/status-summary";
import { VersionRollout } from "@/components/status/version-rollout";
import { readFleet, summarizeFleet, versionBreakdown } from "../fleet";
import { Frame } from "../frame";
import { requireOperator } from "../../lib/session.ts";
import { readFleetEvents } from "../store";

export const metadata = { title: "Status | Big Apple Connect Box" };

// Fleet check-in liveness and release rollout. An empty fleet keeps the layout
// calm with zero figures and a concise prompt back to Fleet.
async function StatusOverview() {
  await requireOperator();
  const { boxes, latest } = await readFleet();
  const summary = summarizeFleet(boxes, latest);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <StatusSummary summary={summary} />
      <VersionRollout versions={versionBreakdown(boxes, latest)} total={summary.total} latest={latest} />
    </div>
  );
}

// Recent check-in state changes: independent read so it streams without
// blocking liveness and rollout above.
async function StatusEvents() {
  await requireOperator();
  const events = await readFleetEvents(20);
  return <RecentEvents events={events} />;
}

// Static shell holds the frame, headings, StatStrip labels, card titles, and
// timeline structure; dynamic islands stream into shape-matched skeletons.
export default function Page() {
  return (
    <Frame
      title="Status"
      activeNav="status"
      description="Check-in liveness, release rollout, and recent state changes."
      manageSuspense
    >
      <div className="flex min-w-0 flex-col gap-6">
        <Suspense fallback={<StatusOverviewSkeleton />}>
          <StatusOverview />
        </Suspense>
        <Suspense fallback={<RecentEventsSkeleton />}>
          <StatusEvents />
        </Suspense>
      </div>
    </Frame>
  );
}
