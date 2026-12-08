import {
  TimelineConnector as TimelineConnectorPrimitive,
  TimelineDescription as TimelineDescriptionPrimitive,
  TimelineItem as TimelineItemPrimitive,
  TimelineMarker as TimelineMarkerPrimitive,
  Timeline as TimelinePrimitive,
  TimelineTime as TimelineTimePrimitive,
  TimelineTitle as TimelineTitlePrimitive,
} from "@ui-sdk/react/timeline";
import type { ComponentProps } from "react";
import { cn, type WithClassName } from "@/lib/utils";

// UI SDK's Timeline, laid out as a grid: a 16px marker column with the
// connector running down it, then title, time and description. Put a
// StatusIndicator's shape (or any 12px glyph) in the marker.
export function Timeline({ className, ...props }: WithClassName<ComponentProps<typeof TimelinePrimitive>>) {
  return <TimelinePrimitive className={cn("flex min-w-0 flex-col", className)} {...props} />;
}

export function TimelineItem({ className, ...props }: WithClassName<ComponentProps<typeof TimelineItemPrimitive>>) {
  return (
    <TimelineItemPrimitive
      className={cn(
        "group/item relative grid min-w-0 grid-cols-[16px_minmax(0,1fr)] gap-x-3 pb-4 last:pb-0",
        "sm:grid-cols-[16px_minmax(0,1fr)_auto]",
        className,
      )}
      {...props}
    />
  );
}

export function TimelineMarker({ className, ...props }: WithClassName<ComponentProps<typeof TimelineMarkerPrimitive>>) {
  return (
    <TimelineMarkerPrimitive
      className={cn(
        "relative z-10 col-start-1 row-start-1 flex size-4 items-center justify-center bg-background text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

export function TimelineConnector({
  className,
  ...props
}: WithClassName<ComponentProps<typeof TimelineConnectorPrimitive>>) {
  return (
    <TimelineConnectorPrimitive
      className={cn(
        "absolute top-5 bottom-1 left-[7.5px] w-px bg-border group-last/item:hidden data-last:hidden",
        className,
      )}
      {...props}
    />
  );
}

export function TimelineTitle({ className, ...props }: WithClassName<ComponentProps<typeof TimelineTitlePrimitive>>) {
  return (
    <TimelineTitlePrimitive
      className={cn("col-start-2 row-start-1 min-w-0 text-sm leading-4 text-foreground break-words", className)}
      {...props}
    />
  );
}

export function TimelineTime({ className, ...props }: WithClassName<ComponentProps<typeof TimelineTimePrimitive>>) {
  return (
    <TimelineTimePrimitive
      className={cn(
        "col-start-2 font-mono text-xs leading-4 text-muted-foreground tabular-nums",
        "sm:col-start-3 sm:row-start-1 sm:text-right",
        className,
      )}
      {...props}
    />
  );
}

export function TimelineDescription({
  className,
  ...props
}: WithClassName<ComponentProps<typeof TimelineDescriptionPrimitive>>) {
  return (
    <TimelineDescriptionPrimitive
      className={cn("col-start-2 mt-1 min-w-0 text-[13px] text-muted-foreground", className)}
      {...props}
    />
  );
}
