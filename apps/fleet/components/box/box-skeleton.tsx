import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { BOX_DIAG_DESCRIPTION, BOX_DIAG_TITLE } from "@/components/box/box-diagnostics";
import { DiagnosticRowsSkeleton } from "@/components/diagnostics/diagnostics-skeleton";
import { BOX_COLUMNS, DiagnosticsTable } from "@/components/diagnostics/diagnostics-table";
import { EventRowsSkeleton, SkeletonText } from "@/components/skeleton-parts";
import { StatItemSkeleton, StatStrip } from "@/components/stat-strip";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

const HISTORY_DAYS = 30;
const MAX_PER_DAY = 24;

// BoxIdentity while the box loads: the static inline back link, short ID,
// status, and single-line key + copy button placeholder, matching BoxIdentity
// height to the pixel (0.000 CLS).
export function BoxIdentitySkeleton() {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Link
        href="/"
        className="mb-1 inline-flex w-fit items-center gap-1.5 text-[13px] text-muted-foreground transition-colors hover:text-foreground"
      >
        <ArrowLeft className="size-3.5" aria-hidden="true" strokeWidth={1.75} />
        Fleet
      </Link>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <h1 className="w-28 font-mono text-2xl font-semibold tracking-tight text-foreground">
          <span className="sr-only">Box</span>
          <SkeletonText bar="w-28" />
        </h1>
        <SkeletonText className="w-20 text-sm" bar="w-20" />
      </div>
      <div className="flex min-w-0 items-center gap-2" aria-hidden="true">
        <SkeletonText className="w-[24rem] max-w-full font-mono text-xs" bar="w-full" />
        <Skeleton className="h-7 w-24 shrink-0" />
      </div>
    </div>
  );
}

function MetricSkeleton({ label, bar = "w-20", detail = false }: { label: string; bar?: string; detail?: boolean }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="text-[13px] text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-base font-medium" aria-hidden="true">
        <SkeletonText bar={bar} />
      </dd>
      {detail && (
        <dd className="min-w-0 text-[13px]" aria-hidden="true">
          <SkeletonText bar="w-14" />
        </dd>
      )}
    </div>
  );
}

export function HealthTelemetrySkeleton() {
  return (
    <Card aria-busy="true">
      <CardHeader>
        <CardTitle>Box health telemetry</CardTitle>
        <CardDescription>As reported by the box with its last check-in.</CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="grid min-w-0 grid-cols-2 gap-x-6 gap-y-5 sm:grid-cols-3 lg:grid-cols-5">
          <MetricSkeleton label="Pings in 24 h" bar="w-10" />
          <MetricSkeleton label="Last ping" bar="w-32" />
          <MetricSkeleton label="Last scan" bar="w-32" detail />
          <MetricSkeleton label="Database" bar="w-14" />
          <MetricSkeleton label="Last error" bar="w-20" />
        </dl>
      </CardContent>
    </Card>
  );
}

function SummarySkeleton({ label, children }: { label: string; children?: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="text-[13px] text-muted-foreground">{label}</dt>
      <dd className="text-base font-medium text-foreground tabular-nums">
        {children ?? <SkeletonText bar="w-12" />}
      </dd>
    </div>
  );
}

function BoxDiagnosticsSkeleton() {
  return (
    <Card className="overflow-hidden" aria-busy="true">
      <CardHeader>
        <CardTitle>{BOX_DIAG_TITLE}</CardTitle>
        <CardDescription>{BOX_DIAG_DESCRIPTION}</CardDescription>
        <CardAction aria-hidden="true">
          <SkeletonText className="w-16 text-[13px]" bar="w-16" align="right" />
        </CardAction>
      </CardHeader>
      <DiagnosticsTable label="This box's faults" columns={BOX_COLUMNS}>
        <DiagnosticRowsSkeleton columns={BOX_COLUMNS} rows={3} />
      </DiagnosticsTable>
    </Card>
  );
}

// CheckinActivity, BoxDiagnostics, and BoxEvents while they stream in.
// Single role="status" when used for its own boundary (`announce = true`).
export function BoxHistorySkeleton({ announce = true }: { announce?: boolean }) {
  return (
    <>
      <Card aria-busy="true">
        <CardHeader>
          <CardTitle>{`${HISTORY_DAYS}-day check-in activity`}</CardTitle>
          <CardDescription>Check-ins per UTC day. A box checks in hourly, so a full day is 24.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-6">
          {announce && (
            <span role="status" className="sr-only">
              Loading box history…
            </span>
          )}
          <dl className="grid min-w-0 grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4">
            <SummarySkeleton label={`Check-ins (${HISTORY_DAYS}d)`} />
            <SummarySkeleton label="Active days" />
            <SummarySkeleton label="Avg / active day" />
            <SummarySkeleton label="Max expected">{`${MAX_PER_DAY}/day`}</SummarySkeleton>
          </dl>
          <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2" aria-hidden="true">
            <div className="relative h-40 w-5 text-right text-xs text-muted-foreground tabular-nums">
              <span className="absolute top-0 right-0 -translate-y-1/2 leading-none">24</span>
              <span className="absolute top-1/2 right-0 -translate-y-1/2 leading-none">12</span>
              <span className="absolute right-0 bottom-0 translate-y-1/2 leading-none">0</span>
            </div>
            <div className="relative h-40 min-w-0 border-b border-border">
              <div className="absolute inset-x-0 top-0 border-t border-dashed border-border-strong" />
              <div className="absolute inset-x-0 top-1/2 border-t border-dashed border-border-strong" />
              <div className="absolute inset-0 flex items-end gap-px sm:gap-0.5">
                {Array.from({ length: HISTORY_DAYS }, (_, day) => (
                  <Skeleton key={day} square className="h-3/4 min-w-0 flex-1" />
                ))}
              </div>
            </div>
            <div />
            <div className="mt-2 grid min-w-0 grid-cols-3 text-xs text-muted-foreground tabular-nums">
              <SkeletonText bar="w-12" />
              <span className="flex justify-center">
                <SkeletonText className="w-12" bar="w-12" />
              </span>
              <span className="truncate text-right">Today</span>
            </div>
          </div>
        </CardContent>
      </Card>
      <BoxDiagnosticsSkeleton />
      <Card aria-busy="true">
        <CardHeader>
          <CardTitle>Event history</CardTitle>
          <CardDescription>Version changes, update results and restarts, newest first.</CardDescription>
          <CardAction aria-hidden="true">
            <SkeletonText className="w-16 text-[13px]" bar="w-16" align="right" />
          </CardAction>
        </CardHeader>
        <CardContent>
          <EventRowsSkeleton />
        </CardContent>
      </Card>
    </>
  );
}

// Whole box page skeleton: one role="status" for the outer boundary.
export function BoxPageSkeleton() {
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <span role="status" className="sr-only">
        Loading box…
      </span>
      <BoxIdentitySkeleton />
      <StatStrip columns={5} aria-label="Box facts">
        {["Version", "Last seen", "First seen", "Uptime", "Last update"].map((label) => (
          <StatItemSkeleton key={label} label={label} size="md" />
        ))}
      </StatStrip>
      <HealthTelemetrySkeleton />
      <Card aria-busy="true">
        <CardHeader>
          <CardTitle>Setup &amp; Shipping</CardTitle>
          <CardDescription>Include the setup code or QR code with the box so the resident can check its status.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col items-start gap-4 sm:flex-row sm:items-center sm:gap-6" aria-hidden="true">
          <Skeleton square className="size-[148px] shrink-0" />
          <div className="flex h-[122px] max-w-full flex-col justify-center gap-3">
            <Skeleton className="h-6 w-24" />
            <Skeleton className="h-5 w-64 max-w-full" />
            <Skeleton className="h-8 w-28" />
          </div>
        </CardContent>
      </Card>
      <BoxHistorySkeleton announce={false} />
    </div>
  );
}
