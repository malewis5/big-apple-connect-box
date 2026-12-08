import Link from "next/link";
import { STALE_HOURS, type FleetSummary } from "@/app/fleet";
import { type Status, StatusIndicator } from "@/components/status-indicator";
import { cn } from "@/lib/utils";
import { percent } from "./format";

// The three states every box is exactly one of. The fill matches the shape's
// colour in the legend: green, amber, grey. Behind and stale link to their
// filter, so the legend is also a way into the table.
const PARTS: { status: Status; label: string; fill: string; href?: string; count: (s: FleetSummary) => number }[] = [
  { status: "ok", label: "Up to date", fill: "bg-ok", count: (s) => s.ok },
  { status: "behind", label: "Behind", fill: "bg-warning", href: "/?show=behind", count: (s) => s.behind },
  { status: "stale", label: `Stale ${STALE_HOURS} h+`, fill: "bg-muted-foreground", href: "/?show=stale", count: (s) => s.stale },
];

// One thin square-edged bar for the whole fleet, each part as wide as its
// share, with a one-line legend that says the same in words and figures.
// The bar is a picture of the legend, so screen readers read only the legend.
export function FleetHealthBar({ summary, className }: { summary: FleetSummary; className?: string }) {
  const { total } = summary;
  return (
    <div className={cn("flex min-w-0 flex-col gap-2.5", className)}>
      <div aria-hidden="true" className="flex h-2 w-full gap-0.5 overflow-hidden rounded-none bg-chart-track">
        {PARTS.map(({ status, fill, count }) => {
          const n = count(summary);
          return n > 0 && <div key={status} className={cn(fill, "h-full rounded-none")} style={{ flexGrow: n, flexBasis: 0 }} />;
        })}
      </div>
      <ul aria-label="Fleet health" className="flex flex-wrap items-baseline gap-x-5 gap-y-1 text-[13px]">
        {PARTS.map(({ status, label, href, count }) => {
          const n = count(summary);
          const body = (
            <>
              <StatusIndicator status={status}>{label}</StatusIndicator>
              <span className="font-medium text-foreground tabular-nums">{n}</span>
              <span className="text-muted-foreground tabular-nums">{percent(n, total)}</span>
            </>
          );
          return (
            <li key={status}>
              {href && n > 0 ? (
                <Link
                  href={href}
                  className="inline-flex items-baseline gap-2 rounded-sm underline-offset-4 hover:underline"
                >
                  {body}
                </Link>
              ) : (
                <span className="inline-flex items-baseline gap-2">{body}</span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
