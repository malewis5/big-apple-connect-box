import Link from "next/link";
import { STALE_HOURS } from "@/app/fleet";
import { BOX_KEPT_DAYS } from "@/app/model";
import { StatusIndicator } from "@/components/status-indicator";
import { cn } from "@/lib/utils";

// What an empty fleet means and how a box gets into it, in place of a chart
// with nothing to draw.
export function EmptyFleet({ latest, className }: { latest: string | null; className?: string }) {
  const facts = [
    ["Check-ins", "Hourly"],
    ["Stale after", `${STALE_HOURS} h`],
    ["Retention", `${BOX_KEPT_DAYS} days`],
  ] as const;
  return (
    <div className={cn("flex min-w-0 flex-col gap-4 rounded-md border border-border bg-muted p-4", className)}>
      <div className="flex min-w-0 flex-col gap-1.5">
        <StatusIndicator status="stale" className="text-sm font-medium text-foreground">
          No boxes in the fleet yet
        </StatusIndicator>
        <p className="text-[13px] leading-5 text-muted-foreground">
          A box sends a signed Ed25519 check-in. New boxes wait under Pending on the{" "}
          <Link href="/" className="text-foreground underline underline-offset-4">
            Fleet
          </Link>{" "}
          page until an operator approves them, then join the active fleet and report here.
        </p>
      </div>
      <dl className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-2 text-[13px] sm:grid-cols-4">
        {facts.map(([term, value]) => (
          <div key={term} className="flex min-w-0 flex-col gap-0.5">
            <dt className="text-muted-foreground">{term}</dt>
            <dd className="text-foreground tabular-nums">{value}</dd>
          </div>
        ))}
        <div className="flex min-w-0 flex-col gap-0.5">
          <dt className="text-muted-foreground">Target release</dt>
          <dd className={cn("truncate", latest ? "font-mono text-foreground" : "text-muted-foreground")}>
            {latest ?? "Unknown"}
          </dd>
        </div>
      </dl>
    </div>
  );
}
