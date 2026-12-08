import { cache, Suspense } from "react";
import { FleetEmptyState } from "@/components/fleet/fleet-empty-state";
import { FleetKpiStrip } from "@/components/fleet/fleet-kpi-strip";
import { FleetTable, SHOW, type Show } from "@/components/fleet/fleet-table";
import { formatHour, readFleet, summarizeFleet } from "./fleet";
import { Frame } from "./frame";
import { Pending } from "./pending";
import { requireOperator } from "../lib/session.ts";

// The fleet, read once for a render: the header and the overview share it.
// The session is checked first, before the store is read.
const fleetForOperator = cache(async () => {
  await requireOperator();
  return readFleet();
});

// Beside the title: when the fleet last checked in. (The target release is
// in the sidebar.) Mono only for the UTC time itself.
async function HeaderMeta() {
  const { boxes, latest } = await fleetForOperator();
  const { lastSeen } = summarizeFleet(boxes, latest);
  return (
    <dl className="flex items-baseline gap-2 text-[13px]">
      <dt className="text-muted-foreground">Last check-in</dt>
      <dd>
        {lastSeen ? (
          <time dateTime={lastSeen} className="font-mono text-foreground">
            {formatHour(lastSeen)}
          </time>
        ) : (
          <span className="text-muted-foreground">None yet</span>
        )}
      </dd>
    </dl>
  );
}

// The overview: four counts, then every box under the fleet's health bar and
// tabs that filter it. With no boxes, the counts are zeros and the list is
// replaced by how boxes join.
async function Overview({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const { boxes, latest } = await fleetForOperator();
  const asked = (await searchParams).show;
  const show: Show = asked && Object.hasOwn(SHOW, asked) ? (asked as Show) : "all";
  const summary = summarizeFleet(boxes, latest);
  return (
    <>
      <FleetKpiStrip boxes={boxes} summary={summary} />
      {boxes.length === 0 ? (
        <FleetEmptyState />
      ) : (
        <FleetTable boxes={boxes} latest={latest} summary={summary} show={show} />
      )}
    </>
  );
}

export default function Page({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  return (
    <Frame
      title="Fleet"
      description="Approved boxes, the release they run and their health, from signed hourly check-ins."
      headerMeta={
        <Suspense fallback={null}>
          <HeaderMeta />
        </Suspense>
      }
    >
      <div className="flex min-w-0 flex-col gap-6">
        <Pending />
        <Overview searchParams={searchParams} />
      </div>
    </Frame>
  );
}
