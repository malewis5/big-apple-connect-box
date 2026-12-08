import { SkeletonText } from "@/components/skeleton-parts";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea, ScrollAreaContent, ScrollAreaScrollbar, ScrollAreaViewport } from "@/components/ui/scroll-area";
import { Skeleton } from "@/components/ui/skeleton";
import {
  EDGE_CELL,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableRowHeader,
} from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { SHOW, type Show } from "./fleet-table";

const ROWS = 5;

// Matches HeaderMeta's single-line h-6 slot so nothing shifts when counts stream in.
export function HeaderMetaSkeleton() {
  return (
    <div className="flex h-6 items-center gap-2 text-[13px]" aria-hidden="true">
      <Skeleton className="h-3.5 w-24" />
      <span className="text-border-strong">·</span>
      <Skeleton className="h-5 w-18 rounded-sm" />
    </div>
  );
}

// Shape-matched skeleton for the Fleet roster card: static card heading, filter
// tab labels, and table column headers ship in the prerendered shell.
export function FleetSkeleton() {
  const cell = cn(EDGE_CELL, "whitespace-nowrap");
  return (
    <Card className="overflow-hidden" aria-busy="true">
      <span role="status" className="sr-only">
        Loading fleet…
      </span>
      <CardHeader>
        <CardTitle>Approved boxes</CardTitle>
        <CardDescription>Most recently seen first. Select a box to inspect its check-ins, health, and faults.</CardDescription>
        <CardAction aria-hidden="true">
          <SkeletonText className="w-14 text-[13px]" bar="w-14" align="right" />
        </CardAction>
      </CardHeader>

      <div className="mt-3 flex min-w-0 items-stretch gap-4 overflow-x-auto border-b border-border px-4 [scrollbar-width:none] sm:px-5">
        {(Object.keys(SHOW) as Show[]).map((name) => (
          <span
            key={name}
            className="-mb-px inline-flex h-10 shrink-0 items-center gap-1.5 border-b-2 border-transparent px-0.5 text-sm whitespace-nowrap text-muted-foreground"
          >
            {SHOW[name]}
            <Skeleton className="h-3 w-3" />
          </span>
        ))}
      </div>

      <ScrollArea>
        <ScrollAreaViewport>
          <ScrollAreaContent render={<Table />}>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className={EDGE_CELL}>Box</TableHead>
                <TableHead className={EDGE_CELL}>Version</TableHead>
                <TableHead className={EDGE_CELL}>State</TableHead>
                <TableHead numeric className={EDGE_CELL}>
                  Last seen
                </TableHead>
                <TableHead className={cn(EDGE_CELL, "w-8")}>
                  <span className="sr-only">Open</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody aria-hidden="true">
              {Array.from({ length: ROWS }, (_, row) => (
                <TableRow key={row} className="hover:bg-transparent">
                  <TableRowHeader className={cell}>
                    <SkeletonText className="font-mono text-[13px]" bar="w-[8ch]" />
                  </TableRowHeader>
                  <TableCell className={cell}>
                    <SkeletonText className="font-mono text-[13px]" bar="w-[6ch]" />
                  </TableCell>
                  <TableCell className={cell}>
                    <SkeletonText bar="w-24" />
                  </TableCell>
                  <TableCell numeric className={cell}>
                    <SkeletonText bar="w-20" align="right" />
                  </TableCell>
                  <TableCell className={cn(EDGE_CELL, "w-8 text-right")} />
                </TableRow>
              ))}
            </TableBody>
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollAreaScrollbar orientation="horizontal" />
      </ScrollArea>
    </Card>
  );
}
