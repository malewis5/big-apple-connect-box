import {
  MeterIndicator as MeterIndicatorPrimitive,
  MeterLabel as MeterLabelPrimitive,
  Meter as MeterPrimitive,
  MeterTrack as MeterTrackPrimitive,
  MeterValue as MeterValuePrimitive,
} from "@ui-sdk/react/meter";
import type { ComponentProps } from "react";
import { cn, type WithClassName } from "@/lib/utils";

// UI SDK's Meter: a share of something known, like boxes on a version. The
// label and value sit on one baseline above a square track; the indicator's
// width is set inline by the meter. Square marks only (rounded-none).
export function Meter({ className, ...props }: WithClassName<ComponentProps<typeof MeterPrimitive>>) {
  return (
    <MeterPrimitive
      className={cn("grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1.5", className)}
      {...props}
    />
  );
}

export function MeterLabel({ className, ...props }: WithClassName<ComponentProps<typeof MeterLabelPrimitive>>) {
  return <MeterLabelPrimitive className={cn("min-w-0 truncate text-sm text-foreground", className)} {...props} />;
}

export function MeterValue({ className, ...props }: WithClassName<ComponentProps<typeof MeterValuePrimitive>>) {
  return (
    <MeterValuePrimitive
      className={cn("text-right text-sm text-muted-foreground tabular-nums", className)}
      {...props}
    />
  );
}

export function MeterTrack({ className, ...props }: WithClassName<ComponentProps<typeof MeterTrackPrimitive>>) {
  return (
    <MeterTrackPrimitive
      className={cn("col-span-2 h-2 w-full overflow-hidden rounded-none bg-chart-track", className)}
      {...props}
    />
  );
}

// The fill. Pass a status colour class (bg-ok, bg-warning, bg-error) only
// beside a word or a shape that says the same.
export function MeterIndicator({
  className,
  ...props
}: WithClassName<ComponentProps<typeof MeterIndicatorPrimitive>>) {
  return <MeterIndicatorPrimitive className={cn("h-full rounded-none bg-chart", className)} {...props} />;
}
