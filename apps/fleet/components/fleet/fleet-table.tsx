import { ChevronRight } from "lucide-react";
import Link from "next/link";
import {
  duration,
  ERROR_LABELS,
  formatHour,
  formatRelativeAge,
  plural,
  resultMark,
  type FleetBox,
  type FleetSummary,
} from "@/app/fleet";
import { ClickableTableRow } from "@/components/clickable-row";
import { StatusIndicator } from "@/components/status-indicator";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea, ScrollAreaContent, ScrollAreaScrollbar, ScrollAreaViewport } from "@/components/ui/scroll-area";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableRowHeader,
} from "@/components/ui/table";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { FleetHealthBar } from "./fleet-health-bar";
import { EDGE_CELL, QUIET_RESULTS } from "./format";

// The table can show every box or only those with one of the marks. Which one
// is in the address (/?show=stale), so it can be bookmarked and sent.
export const SHOW = { all: "All", behind: "Behind", stale: "Stale", failing: "Failing" } as const;
export type Show = keyof typeof SHOW;

// What an empty tab says.
const NONE: Record<Show, string> = {
  all: "No boxes.",
  behind: "No box is behind the target release.",
  stale: "Every box has checked in within the stale window.",
  failing: "No box reports a failed update.",
};

// Exceptions get a shape and a colour; what is expected is quiet text. That
// way the rows that need a look stand out from the ones that don't.
const quiet = "text-muted-foreground";

// Where a box stands: stale, else behind, else up to date (quiet).
function BoxStatus({ box }: { box: FleetBox }) {
  if (box.stale) return <StatusIndicator status="stale" />;
  if (box.behind) return <StatusIndicator status="behind" />;
  return <span className={quiet}>Up to date</span>;
}

// What the box last said about itself: an error, a failed scan or no report
// stand out; healthy is its ping count, quietly.
function BoxHealth({ box }: { box: FleetBox }) {
  const { health } = box;
  if (health === null) return <StatusIndicator status="stale">No report</StatusIndicator>;
  if (health.last_error !== "none") return <StatusIndicator status="error">{ERROR_LABELS[health.last_error]}</StatusIndicator>;
  if (health.last_scan_age_s !== null && !health.last_scan_passed)
    return <StatusIndicator status="warning">Scan failed</StatusIndicator>;
  return <span className={cn(quiet, "tabular-nums")}>Healthy · {plural(health.pings_24h, "ping")}</span>;
}

// The version, plain. A box behind says which release it should be on.
function BoxVersion({ box, latest }: { box: FleetBox; latest: string | null }) {
  return (
    <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className="font-mono text-[13px]">{box.version}</span>
      {box.behind && latest !== null && (
        <span className={cn(quiet, "text-xs")}>
          target <span className="font-mono">{latest}</span>
        </span>
      )}
    </span>
  );
}

// The last update's result: a failure stands out, success is quiet.
function LastUpdate({ result }: { result: string }) {
  if (QUIET_RESULTS.has(result)) return <span className={quiet}>{result || "None"}</span>;
  const mark = resultMark(result);
  return mark === "ok" ? <span className={quiet}>{result}</span> : <StatusIndicator status={mark}>{result}</StatusIndicator>;
}

// Every box in a table, under the fleet's health bar and tabs that filter it
// by mark. Each tab is a link, so choosing one loads the page with that
// address. A whole row opens the box; its hash is the link for the keyboard.
export function FleetTable({
  boxes,
  latest,
  summary,
  show,
}: {
  boxes: FleetBox[];
  latest: string | null;
  summary: FleetSummary;
  show: Show;
}) {
  const shown = show === "all" ? boxes : boxes.filter((box) => box[show]);
  const count = (of: Show) => (of === "all" ? boxes : boxes.filter((box) => box[of])).length;
  const cell = cn(EDGE_CELL, "whitespace-nowrap");

  return (
    <Card className="overflow-hidden">
      <CardHeader>
        <CardTitle>Boxes</CardTitle>
        <CardDescription>Most recently seen first. Select a row to open the box.</CardDescription>
        <CardAction>
          <span className="text-[13px] text-muted-foreground tabular-nums">{plural(boxes.length, "box", "boxes")}</span>
        </CardAction>
      </CardHeader>
      <CardContent className="pt-4 pb-0 sm:pt-4 sm:pb-0">
        <FleetHealthBar summary={summary} />
      </CardContent>
      <Tabs value={show} className="mt-3 gap-0">
        <TabsList aria-label="Show" className="px-4 sm:px-5">
          {(Object.keys(SHOW) as Show[]).map((name) => (
            <TabsTab key={name} value={name} render={<Link href={name === "all" ? "/" : `/?show=${name}`} />}>
              {SHOW[name]}
              <span className="text-muted-foreground tabular-nums">{count(name)}</span>
            </TabsTab>
          ))}
        </TabsList>
        <TabsPanel value={show}>
          <ScrollArea>
            <ScrollAreaViewport role="region" aria-label={`${SHOW[show]} boxes`} tabIndex={0}>
              <ScrollAreaContent render={<Table className="min-w-[720px]" />}>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className={EDGE_CELL}>Box</TableHead>
                    <TableHead className={EDGE_CELL}>Status</TableHead>
                    <TableHead className={EDGE_CELL}>Version</TableHead>
                    <TableHead className={EDGE_CELL}>Health</TableHead>
                    <TableHead numeric className={EDGE_CELL}>
                      Uptime
                    </TableHead>
                    <TableHead numeric className={EDGE_CELL}>
                      Last seen
                    </TableHead>
                    <TableHead className={EDGE_CELL}>Last update</TableHead>
                    <TableHead className={cn(EDGE_CELL, "w-8")}>
                      <span className="sr-only">Open</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {shown.length === 0 && (
                    <TableRow className="hover:bg-transparent">
                      <TableCell colSpan={8} className={cn(EDGE_CELL, "py-8 text-center text-muted-foreground")}>
                        {NONE[show]}
                      </TableCell>
                    </TableRow>
                  )}
                  {shown.map((box) => (
                    <ClickableTableRow key={box.key} href={`/box/${box.key}`} className="group/row">
                      <TableRowHeader className={cell}>
                        <Link
                          href={`/box/${box.key}`}
                          title={box.key}
                          className="font-mono text-[13px] font-medium underline-offset-4 hover:underline"
                        >
                          {box.key.slice(0, 8)}
                        </Link>
                      </TableRowHeader>
                      <TableCell className={cell}>
                        <BoxStatus box={box} />
                      </TableCell>
                      <TableCell className={EDGE_CELL}>
                        <BoxVersion box={box} latest={latest} />
                      </TableCell>
                      <TableCell className={cell}>
                        <BoxHealth box={box} />
                      </TableCell>
                      <TableCell numeric className={cell}>
                        {duration(box.uptime_s)}
                      </TableCell>
                      <TableCell numeric className={cell}>
                        <span className="flex flex-col items-end gap-0.5">
                          <span>{formatRelativeAge(box.age)}</span>
                          <time dateTime={box.last_seen} className="font-mono text-xs text-muted-foreground">
                            {formatHour(box.last_seen)}
                          </time>
                        </span>
                      </TableCell>
                      <TableCell className={cell}>
                        <LastUpdate result={box.last_result} />
                      </TableCell>
                      <TableCell className={cn(EDGE_CELL, "w-8 text-right")}>
                        <ChevronRight
                          aria-hidden="true"
                          strokeWidth={1.75}
                          className="inline size-4 text-border-strong transition-colors group-hover/row:text-foreground"
                        />
                      </TableCell>
                    </ClickableTableRow>
                  ))}
                </TableBody>
              </ScrollAreaContent>
            </ScrollAreaViewport>
            <ScrollAreaScrollbar orientation="horizontal" />
          </ScrollArea>
        </TabsPanel>
      </Tabs>
    </Card>
  );
}
