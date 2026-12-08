import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

// One line of text that has not arrived, in the classes the real text uses:
// a non-breaking space keeps the line box exactly as tall, and the bar sits
// inside it, so nothing moves when the text replaces it. The bar is capped
// at the line's width, so give a line that would shrink to fit (in a flex
// row, a card action) a width too.
export function SkeletonText({
  className,
  bar,
  align = "left",
}: {
  className?: string;
  bar: string;
  align?: "left" | "right";
}) {
  return (
    <span className={cn("relative block", className)}>
      {"\u00a0"}
      <Skeleton
        className={cn("absolute inset-y-[0.3em] max-w-full", align === "right" ? "right-0" : "left-0", bar)}
      />
    </span>
  );
}

// Rows on EventsTimeline's grid (TimelineItem's columns, marker, connector
// and line heights), each with a quiet shape, title and UTC hour. `box`
// adds the short-ID line that fleet events carry.
export function EventRowsSkeleton({ rows = 5, box = false }: { rows?: number; box?: boolean }) {
  const titles = ["w-40", "w-28", "w-48", "w-32", "w-36"];
  return (
    <div className="flex min-w-0 flex-col" aria-hidden="true">
      {Array.from({ length: rows }, (_, place) => (
        <div
          key={place}
          className="group/item relative grid min-w-0 grid-cols-[16px_minmax(0,1fr)] gap-x-3 pb-4 last:pb-0 sm:grid-cols-[16px_minmax(0,1fr)_auto]"
        >
          <span className="relative z-10 col-start-1 row-start-1 flex size-4 items-center justify-center bg-background">
            <Skeleton className="size-3" />
          </span>
          <span className="absolute top-5 bottom-1 left-[7.5px] w-px bg-border group-last/item:hidden" />
          <SkeletonText className="col-start-2 row-start-1 text-sm leading-4" bar={titles[place % titles.length]} />
          <SkeletonText
            className="col-start-2 font-mono text-xs leading-4 sm:col-start-3 sm:row-start-1 sm:w-28"
            bar="w-28"
            align="right"
          />
          {box && <SkeletonText className="col-start-2 mt-1 text-[13px]" bar="w-14" />}
        </div>
      ))}
    </div>
  );
}
