import { ERROR_LABELS, type healthErrorBreakdown, type resultBreakdown, resultMark } from "@/app/fleet";
import type { Status } from "@/components/status-indicator";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableRowHeader } from "@/components/ui/table";
import { percent } from "./format";
import { Signal } from "./signal";

type Row = { key: string; status: Status; label: string; count: number };

// A small table of one breakdown: the state with its shape, then how many
// boxes and their share of the fleet, right-aligned under their headers.
// Normal states are quiet; only the exceptions carry colour.
function Breakdown({
  caption,
  head,
  rows,
  total,
  footer,
}: {
  caption: string;
  head: string;
  rows: Row[];
  total: number;
  footer?: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <h3 className="text-[13px] font-medium text-foreground">{caption}</h3>
      <Table aria-label={caption}>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>{head}</TableHead>
            <TableHead numeric className="w-16">
              Boxes
            </TableHead>
            <TableHead numeric className="w-16">
              Share
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.key}>
              <TableRowHeader className="py-2">
                <Signal status={row.status}>{row.label}</Signal>
              </TableRowHeader>
              <TableCell numeric className="py-2">
                {row.count}
              </TableCell>
              <TableCell numeric className="py-2 text-muted-foreground">
                {percent(row.count, total)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {footer && <p className="pt-1 text-[13px] text-muted-foreground">{footer}</p>}
    </div>
  );
}

// Every box's last update result and last reported health error, grouped.
// Shares are of the whole fleet. Health errors no box reports are left out
// of the table and named on one quiet line under it.
export function BreakdownCard({
  results,
  healthErrors,
  total,
  reporting,
  className,
}: {
  results: ReturnType<typeof resultBreakdown>;
  healthErrors: ReturnType<typeof healthErrorBreakdown>;
  total: number;
  reporting: number;
  className?: string;
}) {
  const resultRows = results.map(
    ({ result, count }): Row => ({
      key: result,
      // No result yet is not a pass: it gets the muted clock, not a tick.
      status: result === "none" ? "stale" : resultMark(result),
      label: result === "none" ? "No result yet" : result,
      count,
    }),
  );
  // "No errors" stays while any box reports, even at zero: that no box is
  // clean is news. An error no box reports moves to the footer.
  const healthRows: Row[] = healthErrors
    .filter(({ error, count }) => count > 0 || (error === "none" && reporting > 0))
    .map(({ error, count }) => ({ key: error, status: error === "none" ? "healthy" : "error", label: ERROR_LABELS[error], count }));
  if (total > reporting) healthRows.push({ key: "no report", status: "stale", label: "No report", count: total - reporting });
  const quiet = healthErrors.filter(({ error, count }) => error !== "none" && count === 0).map(({ error }) => ERROR_LABELS[error]);

  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle>Update & health breakdown</CardTitle>
        <CardDescription>Each box&apos;s last update result and last reported health error.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {total === 0 ? (
          <p className="text-[13px] text-muted-foreground">
            No update results or health reports yet. They appear once approved boxes check in.
          </p>
        ) : (
          <>
            <Breakdown caption="Last update result" head="Result" rows={resultRows} total={total} />
            <Breakdown
              caption="Health errors"
              head="Last error"
              rows={healthRows}
              total={total}
              footer={reporting > 0 && quiet.length > 0 && `No boxes reporting: ${quiet.join(", ")}.`}
            />
          </>
        )}
      </CardContent>
    </Card>
  );
}
