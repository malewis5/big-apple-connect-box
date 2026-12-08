import { plural, type versionBreakdown } from "@/app/fleet";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Meter, MeterIndicator, MeterLabel, MeterTrack, MeterValue } from "@/components/ui/meter";
import { cn } from "@/lib/utils";
import { EmptyFleet } from "./empty-fleet";
import { percent } from "./format";

type Version = ReturnType<typeof versionBreakdown>[number];

// One meter per version, newest first. Every row is a subgrid of one shared
// grid, so the version labels, the square tracks and the right-aligned counts
// each sit in a lane with the same vertical lines.
export function VersionRollout({
  versions,
  total,
  latest,
  className,
}: {
  versions: Version[];
  total: number;
  latest: string | null;
  className?: string;
}) {
  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle>Version rollout</CardTitle>
        <CardDescription>Share of the fleet on each reported version, newest first.</CardDescription>
        <CardAction className="flex items-center gap-2 text-[13px] text-muted-foreground">
          <span>Target</span>
          {latest ? <Badge mono>{latest}</Badge> : <Badge variant="outline">Unknown</Badge>}
        </CardAction>
      </CardHeader>
      <CardContent className="flex-1">
        {versions.length === 0 ? (
          <EmptyFleet latest={latest} />
        ) : (
          <div className="grid min-w-0 grid-cols-[minmax(7.5rem,auto)_1fr_minmax(5.5rem,auto)] gap-x-4 gap-y-3">
            {versions.map((row) => (
              <Meter
                key={row.version}
                value={row.count}
                max={Math.max(total, 1)}
                className="col-span-3 grid-cols-subgrid items-center gap-x-4 gap-y-0"
              >
                <MeterLabel className="col-start-1 row-start-1 flex items-center gap-2">
                  <span className="truncate font-mono text-[13px]">{row.version}</span>
                  {row.latest && <Badge variant="outline">latest</Badge>}
                </MeterLabel>
                <MeterTrack className="col-span-1 col-start-2 row-start-1">
                  <MeterIndicator className={cn(!row.latest && latest !== null && "bg-muted-foreground")} />
                </MeterTrack>
                <MeterValue className="col-start-3 row-start-1 flex items-baseline justify-end gap-3">
                  <span className="text-foreground">{row.count}</span>
                  <span className="w-10 text-right">{percent(row.count, total)}</span>
                </MeterValue>
              </Meter>
            ))}
          </div>
        )}
      </CardContent>
      {versions.length > 0 && (
        <CardFooter className="justify-between text-[13px] text-muted-foreground tabular-nums">
          <span>{plural(total, "box", "boxes")}</span>
          <span>{plural(versions.length, "version")}</span>
        </CardFooter>
      )}
    </Card>
  );
}
