import { ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { cn } from "@/lib/utils";

const COLUMNS = {
  2: "grid-cols-2",
  3: "grid-cols-1 sm:grid-cols-3",
  4: "grid-cols-2 xl:grid-cols-4",
  // Two by two, the fifth across the bottom, until there is room for a row.
  5: "grid-cols-2 lg:grid-cols-5 [&>*:last-child]:col-span-2 lg:[&>*:last-child]:col-span-1",
} as const;

export type StatStripProps = {
  // How many items it holds on a wide screen. Narrower screens wrap them.
  columns: keyof typeof COLUMNS;
  // Names the strip for screen readers, like "Fleet summary".
  "aria-label"?: string;
  className?: string;
  children: React.ReactNode;
};

// A row of figures on one surface, divided by 1px hairlines: the same strip
// on the fleet, status and box pages. The hairlines are the surface's border
// colour showing through a 1px gap, so they hold at every column count.
export function StatStrip({ columns, className, children, ...props }: StatStripProps) {
  return (
    <section
      data-slot="stat-strip"
      aria-label={props["aria-label"]}
      className={cn(
        "grid min-w-0 gap-px overflow-hidden rounded-lg border border-border bg-border",
        COLUMNS[columns],
        className,
      )}
    >
      {children}
    </section>
  );
}

export type StatItemProps = {
  label: string;
  // The figure: sans and tabular. Pass `mono` for a version tag or a hash.
  value: React.ReactNode;
  // Under the figure: a share, a breakdown, an exact UTC hour.
  detail?: React.ReactNode;
  // Makes the whole item a link, such as to /?show=failing, with an arrow
  // that shows it goes somewhere.
  href?: string;
  mono?: boolean;
  // `lg` for a page's headline figures, `md` for a row of facts.
  size?: "lg" | "md";
  className?: string;
};

// One figure in a StatStrip: a quiet label, a crisp value, a detail line.
export function StatItem({ label, value, detail, href, mono = false, size = "lg", className }: StatItemProps) {
  const body = (
    <>
      <span className="flex min-w-0 items-center justify-between gap-2">
        <span className="truncate text-[13px] text-muted-foreground">{label}</span>
        {href && (
          <ArrowUpRight
            aria-hidden="true"
            strokeWidth={1.75}
            className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover/stat:text-foreground"
          />
        )}
      </span>
      <span
        className={cn(
          "block min-w-0 truncate font-semibold tracking-tight text-foreground tabular-nums",
          size === "lg" ? "text-2xl leading-8" : "text-lg leading-7",
          mono && "font-mono font-medium tracking-normal",
        )}
      >
        {value}
      </span>
      {detail && (
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted-foreground tabular-nums">
          {detail}
        </span>
      )}
    </>
  );
  const layout = cn("flex min-w-0 flex-col gap-1 bg-background p-4 sm:p-5", className);
  return href ? (
    <Link
      href={href}
      data-slot="stat-item"
      className={cn(layout, "group/stat transition-colors duration-150 hover:bg-muted focus-visible:outline-offset-[-2px]")}
    >
      {body}
    </Link>
  ) : (
    <div data-slot="stat-item" role="group" aria-label={label} className={layout}>
      {body}
    </div>
  );
}
