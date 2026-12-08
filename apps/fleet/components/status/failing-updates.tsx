import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { duration, formatHour, formatRelativeAge, resultMark, type FleetBox } from "@/app/fleet";
import { ClickableTableRow } from "@/components/clickable-row";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea, ScrollAreaContent, ScrollAreaScrollbar, ScrollAreaViewport } from "@/components/ui/scroll-area";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHeader } from "@/components/ui/table";
import { healthStatus } from "./format";
import { Signal } from "./signal";

// Boxes whose last update failed, rolled back or was skipped. A click
// anywhere on a row opens the box; the short ID is the real link, for the
// keyboard and screen readers. A calm line when there are none.
export function FailingUpdates({ failing, total }: { failing: FleetBox[]; total: number }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Failing updates</CardTitle>
        <CardDescription>Boxes whose last update failed, rolled back or was skipped.</CardDescription>
        <CardAction>
          <Badge variant={failing.length > 0 ? "error" : "outline"}>{failing.length} failing</Badge>
        </CardAction>
      </CardHeader>
      <CardContent>
        {failing.length === 0 ? (
          <Signal status="healthy" className="text-sm text-foreground">
            {total === 0 ? "No boxes to check yet." : "No box reports a failed, rolled back or skipped update."}
          </Signal>
        ) : (
          <ScrollArea>
            <ScrollAreaViewport role="region" aria-label="Failing boxes">
              <ScrollAreaContent render={<Table className="whitespace-nowrap" />}>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead>Box</TableHead>
                    <TableHead>Version</TableHead>
                    <TableHead>Last result</TableHead>
                    <TableHead>Health</TableHead>
                    <TableHead numeric>Uptime</TableHead>
                    <TableHead numeric>Last seen</TableHead>
                    <TableHead className="w-4">
                      <span className="sr-only">Open</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {failing.map((box) => {
                    const health = healthStatus(box);
                    return (
                      <ClickableTableRow key={box.key} href={`/box/${box.key}`} className="group/row">
                        <TableRowHeader className="font-mono text-[13px]">
                          <Link href={`/box/${box.key}`} className="underline-offset-4 hover:underline">
                            {box.key.slice(0, 8)}
                          </Link>
                        </TableRowHeader>
                        <TableCell className="font-mono text-[13px]">{box.version}</TableCell>
                        <TableCell>
                          <Signal status={resultMark(box.last_result)}>{box.last_result}</Signal>
                        </TableCell>
                        <TableCell>
                          <Signal status={health.status}>{health.label}</Signal>
                        </TableCell>
                        <TableCell numeric>{duration(box.uptime_s)}</TableCell>
                        <TableCell numeric>
                          <time dateTime={box.last_seen} title={formatHour(box.last_seen)}>
                            {formatRelativeAge(box.age)}
                          </time>
                        </TableCell>
                        <TableCell className="w-4 align-middle">
                          <ChevronRight
                            aria-hidden="true"
                            className="size-4 text-muted-foreground transition-colors group-hover/row:text-foreground"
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
      </CardContent>
    </Card>
  );
}
