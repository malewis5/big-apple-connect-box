import { cache, Suspense } from "react";
import { FleetEmptyState } from "@/components/fleet/fleet-empty-state";
import { FleetSkeleton, HeaderMetaSkeleton } from "@/components/fleet/fleet-skeleton";
import { FleetTable, SHOW, type Show } from "@/components/fleet/fleet-table";
import { Badge } from "@/components/ui/badge";
import { plural, readFleet } from "./fleet";
import { Frame } from "./frame";
import { Pending, pendingForOperator } from "./pending";
import { requireOperator } from "../lib/session.ts";

// The fleet, read once for a render: the header and the roster share it.
// The session is checked first, before the store is read.
const fleetForOperator = cache(async () => {
  await requireOperator();
  return readFleet();
});

// Above the fold beside the title: approved count and a direct jump to Pending
// admissions whenever any box is waiting. Fixed height matches its skeleton so
// nothing shifts when the counts stream in.
async function HeaderMeta() {
  const [{ boxes }, waiting] = await Promise.all([fleetForOperator(), pendingForOperator()]);
  return (
    <div className="flex h-6 items-center gap-2 text-[13px] tabular-nums">
      <span className="text-muted-foreground">{plural(boxes.length, "approved box", "approved boxes")}</span>
      <span aria-hidden="true" className="text-border-strong">
        ·
      </span>
      {waiting.length > 0 ? (
        <a
          href="#pending"
          aria-label={`${plural(waiting.length, "box", "boxes")} pending admission`}
          className="inline-flex items-center rounded-sm transition-opacity hover:opacity-80"
        >
          <Badge variant="warning">{waiting.length} pending</Badge>
        </a>
      ) : (
        <span className="text-muted-foreground">0 pending</span>
      )}
    </div>
  );
}

// The roster of approved boxes. With no boxes, a calm minimal empty state
// explains how boxes join.
async function Roster({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const { boxes } = await fleetForOperator();
  const asked = (await searchParams).show;
  const show: Show = asked && Object.hasOwn(SHOW, asked) ? (asked as Show) : "all";
  return boxes.length === 0 ? <FleetEmptyState /> : <FleetTable boxes={boxes} show={show} />;
}

// The frame, title and description are static and ship in the prerendered
// shell. HeaderMeta streams the above-the-fold pending cue into a fixed-height
// slot; Pending sits below the roster inside the same Suspense boundary so it
// never pushes the roster down (0.000 CLS).
export default function Page({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  return (
    <Frame
      title="Fleet"
      description="Approved boxes and pending admissions."
      headerMeta={
        <Suspense fallback={<HeaderMetaSkeleton />}>
          <HeaderMeta />
        </Suspense>
      }
      manageSuspense
    >
      <div className="flex min-w-0 flex-col gap-6">
        <Suspense fallback={<FleetSkeleton />}>
          <Roster searchParams={searchParams} />
          <Suspense fallback={null}>
            <Pending />
          </Suspense>
        </Suspense>
      </div>
    </Frame>
  );
}
