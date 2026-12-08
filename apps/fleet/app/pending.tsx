import { cache } from "react";
import { PendingActionsCell, PendingDismissDialog } from "@/components/fleet/pending-actions-cell";
import { Badge } from "@/components/ui/badge";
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
import { cn } from "@/lib/utils";
import { formatHour } from "./fleet";
import { MOST_PENDING } from "./model";
import { approveBox, dismissBox } from "./pending-actions";
import { requireOperator } from "../lib/session.ts";
import { readPending } from "./store";

// The boxes waiting for approval, read once for a render: this card and the
// fleet's "Total boxes" figure share it. The session is checked first.
export const pendingForOperator = cache(async () => {
  await requireOperator();
  return readPending();
});

// The boxes that have checked in with a good signature and wait to be let
// in. Until approved, a box is kept out of the fleet, and may not upload.
// Nothing is drawn when none is waiting. On a phone each box is a stacked
// row with its buttons in reach; from sm up it is a table. It sits under the
// fleet, so it never pushes it down; the fleet's figures link here (#pending).
export async function Pending() {
  const waiting = await pendingForOperator();
  if (waiting.length === 0) return null;
  const cell = cn(EDGE_CELL, "whitespace-nowrap align-middle");
  return (
    <PendingDismissDialog dismiss={dismissBox}>
      <Card id="pending" className="scroll-mt-20 overflow-hidden border-border-strong">
        <CardHeader>
          <CardTitle>Pending admissions</CardTitle>
          <CardDescription>Signed by a valid Ed25519 key, these boxes wait for approval to join the fleet.</CardDescription>
          <CardAction>
            <Badge variant="warning" className="tabular-nums">
              {waiting.length} of {MOST_PENDING}
            </Badge>
          </CardAction>
        </CardHeader>

        <ul aria-label="Pending boxes" className="mt-4 divide-y divide-border border-t border-border sm:hidden">
          {waiting.map((box) => (
            <li key={box.key} className="flex flex-col gap-3 px-4 py-3">
              <div className="flex min-w-0 items-baseline justify-between gap-3">
                <span className="font-mono text-[13px] font-medium" title={box.key}>
                  {box.key.slice(0, 8)}
                </span>
                <span className="font-mono text-[13px] text-muted-foreground">{box.version}</span>
              </div>
              <p className="text-xs text-muted-foreground">
                First seen{" "}
                <time dateTime={box.first_seen} className="font-mono">
                  {formatHour(box.first_seen)}
                </time>
              </p>
              <PendingActionsCell boxKey={box.key} approve={approveBox} />
            </li>
          ))}
        </ul>

        <ScrollArea className="mt-4 hidden border-t border-border sm:block">
          <ScrollAreaViewport role="region" aria-label="Pending boxes" tabIndex={0}>
            <ScrollAreaContent render={<Table />}>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className={EDGE_CELL}>Box</TableHead>
                  <TableHead className={EDGE_CELL}>Version</TableHead>
                  <TableHead numeric className={EDGE_CELL}>
                    First seen
                  </TableHead>
                  <TableHead numeric className={EDGE_CELL}>
                    Action
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {waiting.map((box) => (
                  <TableRow key={box.key} className="align-middle">
                    <TableRowHeader className={cell} title={box.key}>
                      <span className="font-mono text-[13px] font-medium">{box.key.slice(0, 8)}</span>
                    </TableRowHeader>
                    <TableCell className={cn(cell, "font-mono text-[13px]")}>{box.version}</TableCell>
                    <TableCell numeric className={cell}>
                      <time dateTime={box.first_seen} className="font-mono text-[13px] text-muted-foreground">
                        {formatHour(box.first_seen)}
                      </time>
                    </TableCell>
                    <TableCell numeric className={cn(cell, "py-2")}>
                      <PendingActionsCell boxKey={box.key} approve={approveBox} className="justify-end" />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollAreaScrollbar orientation="horizontal" />
        </ScrollArea>
      </Card>
    </PendingDismissDialog>
  );
}
