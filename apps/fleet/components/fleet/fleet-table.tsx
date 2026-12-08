import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { formatHour, formatRelativeAge, needsAttention, plural, type FleetBox } from "@/app/fleet";
import { ClickableTableRow } from "@/components/clickable-row";
import { boxStatus } from "@/components/signal";
import { StatusIndicator } from "@/components/status-indicator";
import { Card, CardAction, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea, ScrollAreaContent, ScrollAreaScrollbar, ScrollAreaViewport } from "@/components/ui/scroll-area";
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
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";

// Minimal URL filter: every box, or only boxes that need an operator's look.
export const SHOW = { all: "All", attention: "Needs attention" } as const;
export type Show = keyof typeof SHOW;

const NONE: Record<Show, string> = {
  all: "No approved boxes.",
  attention: "Every approved box is healthy and up to date.",
};

// Exceptions carry a shape and status colour (Von Restorff); up-to-date boxes
// stay quiet muted text so anomalies stand out immediately.
function BoxState({ box }: { box: FleetBox }) {
  const { status, label } = boxStatus(box);
  if (status === "ok") return <span className="text-muted-foreground">{label}</span>;
  return <StatusIndicator status={status}>{label}</StatusIndicator>;
}

// Concise roster of approved boxes. Every row links to /box/[hash]; the short
// hash is the keyboard link and the chevron cues clickability.
export function FleetTable({ boxes, show }: { boxes: FleetBox[]; show: Show }) {
  const attentionCount = boxes.filter(needsAttention).length;
  const shown = show === "attention" ? boxes.filter(needsAttention) : boxes;
  const count = (of: Show) => (of === "attention" ? attentionCount : boxes.length);
  const cell = cn(EDGE_CELL, "whitespace-nowrap");

  return (
    <Card className="overflow-hidden">
      <CardHeader>
        <CardTitle>Approved boxes</CardTitle>
        <CardDescription>Most recently seen first. Select a box to inspect its check-ins, health, and faults.</CardDescription>
        <CardAction>
          <span className="text-[13px] text-muted-foreground tabular-nums">{plural(boxes.length, "box", "boxes")}</span>
        </CardAction>
      </CardHeader>
      <Tabs value={show} className="mt-3 gap-0">
        <TabsList aria-label="Filter boxes" className="px-4 sm:px-5">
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
                <TableBody>
                  {shown.length === 0 && (
                    <TableRow className="hover:bg-transparent">
                      <TableCell colSpan={5} className={cn(EDGE_CELL, "py-8 text-center text-muted-foreground")}>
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
                      <TableCell className={cn(cell, "font-mono text-[13px]")}>{box.version}</TableCell>
                      <TableCell className={cell}>
                        <BoxState box={box} />
                      </TableCell>
                      <TableCell numeric className={cell}>
                        <time
                          dateTime={box.last_seen}
                          title={formatHour(box.last_seen)}
                          className="text-muted-foreground"
                        >
                          {formatRelativeAge(box.age)}
                        </time>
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
