import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { formatHour, formatRelativeAge, hasBoxIssue, plural, resultMark, type FleetBox } from "@/app/fleet";
import { ClickableTableRow } from "@/components/clickable-row";
import { healthStatus, Signal } from "@/components/signal";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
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
import { cn } from "@/lib/utils";

export const ISSUES_TITLE = "Update and health issues";
export const ISSUES_DESCRIPTION = "Approved boxes currently reporting a failing update or health error.";

// Boxes with failing updates or active health errors from readFleet().
// Shows only affected boxes, linking each row to /box/[hash], or a calm
// single-line confirmation when all boxes are clear.
export function BoxIssuesCard({ boxes }: { boxes: FleetBox[] }) {
  const issues = boxes.filter(hasBoxIssue);
  const cell = cn(EDGE_CELL, "whitespace-nowrap");

  return (
    <Card className="overflow-hidden">
      <CardHeader>
        <CardTitle>{ISSUES_TITLE}</CardTitle>
        <CardDescription>{ISSUES_DESCRIPTION}</CardDescription>
        <CardAction>
          <Badge variant={issues.length > 0 ? "error" : "outline"}>{plural(issues.length, "box", "boxes")}</Badge>
        </CardAction>
      </CardHeader>
      {issues.length === 0 ? (
        <CardContent>
          <Signal status="healthy" className="text-sm text-foreground">
            {boxes.length === 0 ? "No boxes to check yet." : "No boxes report a failing update or health error."}
          </Signal>
        </CardContent>
      ) : (
        <ScrollArea className="mt-4 border-t border-border">
          <ScrollAreaViewport role="region" aria-label="Boxes with update or health issues" tabIndex={0}>
            <ScrollAreaContent render={<Table />}>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className={EDGE_CELL}>Box</TableHead>
                  <TableHead className={EDGE_CELL}>Version</TableHead>
                  <TableHead className={EDGE_CELL}>Update</TableHead>
                  <TableHead className={EDGE_CELL}>Health</TableHead>
                  <TableHead numeric className={EDGE_CELL}>
                    Last seen
                  </TableHead>
                  <TableHead className={cn(EDGE_CELL, "w-8")}>
                    <span className="sr-only">Open</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {issues.map((box) => {
                  const health = healthStatus(box);
                  return (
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
                        {box.failing ? (
                          <Signal status={resultMark(box.last_result)}>{box.last_result}</Signal>
                        ) : (
                          <span className="text-muted-foreground">{box.last_result || "None"}</span>
                        )}
                      </TableCell>
                      <TableCell className={cell}>
                        {health.status === "healthy" ? (
                          <span className="text-muted-foreground">{health.label}</span>
                        ) : (
                          <Signal status={health.status}>{health.label}</Signal>
                        )}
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
                  );
                })}
              </TableBody>
            </ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollAreaScrollbar orientation="horizontal" />
        </ScrollArea>
      )}
    </Card>
  );
}
