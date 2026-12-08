import { EventRowsSkeleton, SkeletonText } from "@/components/skeleton-parts";
import { StatStripSkeleton } from "@/components/stat-strip";
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { STATUS_SUMMARY_LABELS } from "./status-summary";

function VersionRolloutSkeleton() {
  return (
    <Card aria-busy="true">
      <CardHeader>
        <CardTitle>Version rollout</CardTitle>
        <CardDescription>Share of approved boxes on each reported version, newest first.</CardDescription>
        <CardAction className="flex items-center gap-2 text-[13px] text-muted-foreground">
          <span>Target</span>
          <Skeleton className="h-5 w-14 rounded-sm" />
        </CardAction>
      </CardHeader>
      <CardContent className="flex-1">
        <div
          className="grid min-w-0 grid-cols-[minmax(7.5rem,auto)_1fr_minmax(5.5rem,auto)] gap-x-4 gap-y-3"
          aria-hidden="true"
        >
          {["w-16", "w-14", "w-16"].map((bar, place) => (
            <div key={place} className="col-span-3 grid grid-cols-subgrid items-center gap-x-4">
              <SkeletonText className="text-sm" bar={bar} />
              <Skeleton square className="h-2 w-full" />
              <SkeletonText className="text-sm" bar="w-16" align="right" />
            </div>
          ))}
        </div>
      </CardContent>
      <CardFooter className="justify-between text-[13px] text-muted-foreground tabular-nums" aria-hidden="true">
        <SkeletonText bar="w-16" className="w-16" />
        <SkeletonText bar="w-16" align="right" className="w-16" />
      </CardFooter>
    </Card>
  );
}

// Status overview while readFleet() streams in. StatStripSkeleton emits the
// single role="status" for this Suspense boundary.
export function StatusOverviewSkeleton() {
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <StatStripSkeleton columns={3} aria-label="Fleet status summary" labels={STATUS_SUMMARY_LABELS} />
      <VersionRolloutSkeleton />
    </div>
  );
}

// Recent check-in events while readFleetEvents() streams in independently.
export function RecentEventsSkeleton() {
  return (
    <Card aria-busy="true">
      <CardHeader>
        <CardTitle>Recent check-in events</CardTitle>
        <CardDescription>Version changes, update results, and restarts across approved boxes.</CardDescription>
        <CardAction aria-hidden="true">
          <SkeletonText className="w-16 text-[13px]" bar="w-16" align="right" />
        </CardAction>
      </CardHeader>
      <CardContent>
        <span role="status" className="sr-only">
          Loading recent check-in events…
        </span>
        <EventRowsSkeleton box />
      </CardContent>
    </Card>
  );
}
