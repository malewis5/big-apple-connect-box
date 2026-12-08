import { plural } from "@/app/fleet";
import type { DiagnosticRow } from "@/app/model";
import {
  BOX_COLUMNS,
  DIAG_CELL,
  DiagnosticCode,
  DiagnosticsTable,
  Hour,
  Message,
  Site,
} from "@/components/diagnostics/diagnostics-table";
import { Signal } from "@/components/signal";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { TableCell, TableRow, TableRowHeader } from "@/components/ui/table";
import { cn } from "@/lib/utils";

export const BOX_DIAG_TITLE = "Faults";
export const BOX_DIAG_DESCRIPTION = "Diagnostic faults reported by this box, newest first.";

// What else the box said with a fault: an HTTP status, an exit code.
const extra = ({ http_status, exit_code }: DiagnosticRow) =>
  [http_status !== null && `HTTP ${http_status}`, exit_code !== null && `exit ${exit_code}`].filter(Boolean).join(" · ");

// The box's faults by version, code and site, or a calm single-line confirmation.
export function BoxDiagnostics({ rows }: { rows: DiagnosticRow[] }) {
  return (
    <Card className="overflow-hidden">
      <CardHeader>
        <CardTitle>{BOX_DIAG_TITLE}</CardTitle>
        <CardDescription>{BOX_DIAG_DESCRIPTION}</CardDescription>
        <CardAction className="text-[13px] text-muted-foreground tabular-nums">{plural(rows.length, "fault")}</CardAction>
      </CardHeader>
      {rows.length === 0 ? (
        <CardContent>
          <Signal status="healthy" className="text-sm text-foreground">
            No faults reported by this box.
          </Signal>
        </CardContent>
      ) : (
        <DiagnosticsTable label="This box's faults" columns={BOX_COLUMNS}>
          {rows.map((row) => (
            <TableRow key={`${row.version} ${row.code} ${row.site}`}>
              <TableRowHeader className={DIAG_CELL}>
                <DiagnosticCode code={row.code} />
              </TableRowHeader>
              <TableCell className={cn(DIAG_CELL, "font-mono text-[13px]")}>{row.version}</TableCell>
              <TableCell className={DIAG_CELL}>{row.subsystem}</TableCell>
              <TableCell className={DIAG_CELL}>
                <span className="flex min-w-0 items-baseline gap-2">
                  <Message>{row.message}</Message>
                  {extra(row) && <span className="font-mono text-xs text-muted-foreground">{extra(row)}</span>}
                </span>
              </TableCell>
              <TableCell className={DIAG_CELL}>
                <Site site={row.site} />
              </TableCell>
              <TableCell numeric className={DIAG_CELL}>
                {row.count}
              </TableCell>
              <TableCell numeric className={DIAG_CELL}>
                <Hour at={row.last_seen} />
              </TableCell>
            </TableRow>
          ))}
        </DiagnosticsTable>
      )}
    </Card>
  );
}
