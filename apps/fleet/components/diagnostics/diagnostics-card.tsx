import { plural } from "@/app/fleet";
import { DIAG_KEPT_DAYS, type DiagnosticGroup } from "@/app/model";
import { Signal } from "@/components/signal";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { TableCell, TableRow, TableRowHeader } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import {
  AffectedBoxes,
  DIAG_CELL,
  DiagnosticCode,
  DiagnosticsTable,
  FLEET_COLUMNS,
  Hour,
  Message,
  Site,
} from "./diagnostics-table";

export const CARD_TITLE = "Reported faults";
export const CARD_DESCRIPTION = `Grouped by code and version over the last ${DIAG_KEPT_DAYS} days. Messages are scrubbed on the box.`;

// The fleet's faults by (code, version), or a calm single-line confirmation when none.
export function DiagnosticsCard({ groups }: { groups: DiagnosticGroup[] }) {
  return (
    <Card className="overflow-hidden">
      <CardHeader>
        <CardTitle>{CARD_TITLE}</CardTitle>
        <CardDescription>{CARD_DESCRIPTION}</CardDescription>
        {groups.length > 0 && (
          <CardAction className="text-[13px] text-muted-foreground tabular-nums">{plural(groups.length, "group")}</CardAction>
        )}
      </CardHeader>
      {groups.length === 0 ? (
        <CardContent>
          <Signal status="healthy" className="text-sm text-foreground">
            No faults reported in the last {DIAG_KEPT_DAYS} days.
          </Signal>
        </CardContent>
      ) : (
        <DiagnosticsTable label="Faults by code and version" columns={FLEET_COLUMNS}>
          {groups.map((group) => (
            <TableRow key={`${group.code} ${group.version}`}>
              <TableRowHeader className={DIAG_CELL}>
                <DiagnosticCode code={group.code} />
              </TableRowHeader>
              <TableCell className={cn(DIAG_CELL, "font-mono text-[13px]")}>{group.version}</TableCell>
              <TableCell className={DIAG_CELL}>{group.subsystem}</TableCell>
              <TableCell className={DIAG_CELL}>
                <Message>{group.message}</Message>
              </TableCell>
              <TableCell className={DIAG_CELL}>
                <Site site={group.site} />
              </TableCell>
              <TableCell className={DIAG_CELL}>
                <AffectedBoxes boxes={group.boxes} />
              </TableCell>
              <TableCell numeric className={DIAG_CELL}>
                {group.count}
              </TableCell>
              <TableCell numeric className={DIAG_CELL}>
                <Hour at={group.last_seen} />
              </TableCell>
            </TableRow>
          ))}
        </DiagnosticsTable>
      )}
    </Card>
  );
}
