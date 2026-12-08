import { ERROR_LABELS, since } from "@/app/fleet";
import type { Health } from "@/app/model";
import { Signal } from "@/components/status/signal";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

// One metric: its name, its value, and a line under the value.
function Metric({ label, children, detail }: { label: string; children: React.ReactNode; detail?: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="text-[13px] text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-base font-medium text-foreground tabular-nums">{children}</dd>
      {detail && <dd className="min-w-0 text-[13px] text-muted-foreground">{detail}</dd>}
    </div>
  );
}

// An age before the last check-in, or "None yet": "10 min before check-in".
const before = (seconds: number | null) => (seconds === null ? "None yet" : `${since(seconds)} before check-in`);

// What the box says about itself in its last check-in, or a calm line when it
// has not sent a health report.
export function HealthTelemetry({ health }: { health: Health | null }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Box health telemetry</CardTitle>
        <CardDescription>As reported by the box with its last check-in.</CardDescription>
      </CardHeader>
      <CardContent>
        {health === null ? (
          <div className="flex min-w-0 flex-col gap-1">
            <Signal status="stale" className="text-sm text-foreground">
              No health report received yet
            </Signal>
            <p className="text-[13px] text-muted-foreground">
              Pings, scans, database size and errors appear here once the box includes a health report in a check-in.
            </p>
          </div>
        ) : (
          <dl className="grid min-w-0 grid-cols-2 gap-x-6 gap-y-5 sm:grid-cols-3 lg:grid-cols-5">
            <Metric label="Pings in 24 h">{health.pings_24h}</Metric>
            <Metric label="Last ping">{before(health.last_ping_age_s)}</Metric>
            <Metric
              label="Last scan"
              detail={
                health.last_scan_age_s !== null &&
                (health.last_scan_passed ? (
                  <Signal status="healthy">Passed</Signal>
                ) : (
                  <Signal status="failing">Failed</Signal>
                ))
              }
            >
              {before(health.last_scan_age_s)}
            </Metric>
            <Metric label="Database">{health.db_mb} MB</Metric>
            <Metric label="Last error">
              <Signal status={health.last_error === "none" ? "healthy" : "error"}>{ERROR_LABELS[health.last_error]}</Signal>
            </Metric>
          </dl>
        )}
      </CardContent>
    </Card>
  );
}
