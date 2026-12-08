import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export type SkeletonProps = ComponentProps<"span"> & {
  // Square corners, for chart marks, meter tracks and fills. Text lines and
  // controls keep the 6px control radius.
  square?: boolean;
};

// A quiet placeholder bar while dynamic data streams in: a muted wash that
// pulses (still under prefers-reduced-motion), with no shimmer or gradient.
// It is a block span, so it is valid inside a value, a <dd>, a <p> or a cell.
// Size it with classes (h-*, w-*). It is hidden from screen readers: the
// skeleton that holds it says "Loading" once, in a role="status".
export function Skeleton({ className, square = false, ...props }: SkeletonProps) {
  return (
    <span
      {...props}
      data-slot="skeleton"
      aria-hidden="true"
      className={cn(
        "block animate-pulse bg-muted motion-reduce:animate-none",
        square ? "rounded-none" : "rounded-md",
        className,
      )}
    />
  );
}
