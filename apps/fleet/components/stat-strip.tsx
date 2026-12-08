import { ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

const COLUMNS = {
  2: "grid-cols-2",
  3: "grid-cols-1 sm:grid-cols-3",
  4: "grid-cols-2 xl:grid-cols-4",
  // Two by two, the fifth across the bottom, until there is room for a row.
  5: "grid-cols-2 lg:grid-cols-5 [&>*:last-child]:col-span-2 lg:[&>*:last-child]:col-span-1",
} as const;

// The classes of each part of a StatItem, shared with StatItemSkeleton so the
// skeleton's line boxes are the item's, to the pixel.
const ITEM = "flex min-w-0 flex-col gap-1 bg-background p-4 sm:p-5";
const LABEL_ROW = "flex min-w-0 items-center justify-between gap-2";
const LABEL = "truncate text-[13px] text-muted-foreground";
const VALUE = "block min-w-0 font-semibold tracking-tight text-foreground tabular-nums";
const VALUE_SIZE = { lg: "text-2xl leading-8", md: "text-lg leading-7" } as const;
const DETAIL = "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted-foreground tabular-nums";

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
      <span className={LABEL_ROW}>
        <span className={LABEL}>{label}</span>
        {href && (
          <ArrowUpRight
            aria-hidden="true"
            strokeWidth={1.75}
            className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover/stat:text-foreground"
          />
        )}
      </span>
      <span className={cn(VALUE, "truncate", VALUE_SIZE[size], mono && "font-mono font-medium tracking-normal")}>
        {value}
      </span>
      {detail && <span className={DETAIL}>{detail}</span>}
    </>
  );
  const layout = cn(ITEM, className);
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

// One line of text that has not arrived: a non-breaking space keeps the line
// box exactly as tall as the real text in the same classes, and the bar sits
// inside it, so nothing moves when the text replaces it.
function SkeletonLine({ className, bar }: { className: string; bar: string }) {
  return (
    <span className={cn("relative", className)}>
      {"\u00a0"}
      <Skeleton className={cn("absolute inset-y-[0.3em] left-0 max-w-full", bar)} />
    </span>
  );
}

export type StatItemSkeletonProps = {
  // The item's label, shown as real text: it is static, so it ships in the
  // prerendered shell.
  label: string;
  // Matches StatItem's size: `lg` for headline figures, `md` for facts.
  size?: "lg" | "md";
  // Whether the loaded item has a detail line. Defaults to true.
  detail?: boolean;
  className?: string;
};

// A StatItem whose label is known but whose value and detail are still
// streaming in: the same box, padding and line heights, with quiet bars.
export function StatItemSkeleton({ label, size = "lg", detail = true, className }: StatItemSkeletonProps) {
  return (
    <div data-slot="stat-item" className={cn(ITEM, className)}>
      <span className={LABEL_ROW}>
        <span className={LABEL}>{label}</span>
      </span>
      <SkeletonLine className={cn(VALUE, VALUE_SIZE[size])} bar={size === "lg" ? "w-16" : "w-20"} />
      {detail && <SkeletonLine className={DETAIL} bar="w-32" />}
    </div>
  );
}

// A label for StatStripSkeleton: just the text, or the text and whether the
// loaded item has a detail line.
export type StatSkeletonItem = string | { label: string; detail?: boolean };

export type StatStripSkeletonProps = {
  // The same column count as the StatStrip it stands in for.
  columns: StatStripProps["columns"];
  // The static labels, in order: one item each.
  labels: readonly StatSkeletonItem[];
  // Matches the items' StatItem size. Defaults to `lg`.
  size?: "lg" | "md";
  // The loaded strip's name, like "Fleet summary". Also says what is loading.
  "aria-label"?: string;
  // Says "Loading …" to screen readers. Defaults to true; pass false when a
  // skeleton that holds this strip already says it once for the whole boundary.
  announce?: boolean;
  className?: string;
};

// The StatStrip a page shows while its figures stream in: the same surface,
// hairlines and columns, the real labels, and a bar for each value and
// detail. Screen readers hear "Loading" once, not every bar.
export function StatStripSkeleton({
  columns,
  labels,
  size = "lg",
  announce = true,
  className,
  ...props
}: StatStripSkeletonProps) {
  const name = props["aria-label"];
  return (
    <StatStrip columns={columns} aria-label={name} className={className}>
      {/* First, so the 5-column layout's last-child rule still finds the last item. */}
      {announce && (
        <span role="status" className="sr-only">
          {name ? `Loading ${name.toLowerCase()}…` : "Loading…"}
        </span>
      )}
      {labels.map((item, place) => {
        const { label, detail } = typeof item === "string" ? { label: item, detail: true } : item;
        return <StatItemSkeleton key={place} label={label} size={size} detail={detail} />;
      })}
    </StatStrip>
  );
}
