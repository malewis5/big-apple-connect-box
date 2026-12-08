import { SkeletonText } from "@/components/skeleton-parts";
import { StatStripSkeleton } from "@/components/stat-strip";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { TableCell, TableRow } from "@/components/ui/table";
import { ISSUES_DESCRIPTION, ISSUES_TITLE } from "./box-issues-card";
import { CARD_DESCRIPTION, CARD_TITLE } from "./diagnostics-card";
import { SUMMARY_LABELS } from "./diagnostics-summary";
import { type Column, DIAG_CELL, DiagnosticsTable, FLEET_COLUMNS } from "./diagnostics-table";

const COLUMN_WIDTHS: Record<string, string> = {
  Code: "w-28",
  Version: "w-12",
  Subsystem: "w-14",
  Message: "w-44",
  Site: "w-28",
  Boxes: "w-16",
  Count: "w-8",
  "Last seen": "w-28",
};

// Quiet rows under a DiagnosticsTable's real headers, in its cells' line
// boxes, so the loaded rows land where these were.
export function DiagnosticRowsSkeleton({ columns, rows = 5 }: { columns: readonly Column[]; rows?: number }) {
  return Array.from({ length: rows }, (_, row) => (
    <TableRow key={row} className="hover:bg-transparent" aria-hidden="true">
      {columns.map(({ label, numeric }) => {
        const width = COLUMN_WIDTHS[label] ?? "w-16";
        return (
          <TableCell key={label} numeric={numeric} className={DIAG_CELL}>
            <SkeletonText className={width} bar={width} align={numeric ? "right" : "left"} />
          </TableCell>
        );
      })}
    </TableRow>
  ));
}

// Diagnostics page skeleton: StatStripSkeleton emits the single role="status"
// for the boundary; both cards render their static headings and headers.
export function DiagnosticsSkeleton() {
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <StatStripSkeleton columns={4} aria-label="Diagnostics summary" labels={SUMMARY_LABELS} />
      <Card className="overflow-hidden" aria-busy="true">
        <CardHeader>
          <CardTitle>{CARD_TITLE}</CardTitle>
          <CardDescription>{CARD_DESCRIPTION}</CardDescription>
          <CardAction aria-hidden="true">
            <SkeletonText className="w-16 text-[13px]" bar="w-16" align="right" />
          </CardAction>
        </CardHeader>
        <DiagnosticsTable label="Faults by code and version" columns={FLEET_COLUMNS}>
          <DiagnosticRowsSkeleton columns={FLEET_COLUMNS} />
        </DiagnosticsTable>
      </Card>
      <Card aria-busy="true">
        <CardHeader>
          <CardTitle>{ISSUES_TITLE}</CardTitle>
          <CardDescription>{ISSUES_DESCRIPTION}</CardDescription>
          <CardAction aria-hidden="true">
            <Skeleton className="h-5 w-16 rounded-sm" />
          </CardAction>
        </CardHeader>
        <CardContent aria-hidden="true">
          <SkeletonText className="text-sm" bar="w-72" />
        </CardContent>
      </Card>
    </div>
  );
}
