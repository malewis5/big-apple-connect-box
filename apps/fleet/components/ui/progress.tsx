import {
  ProgressIndicator as ProgressIndicatorPrimitive,
  ProgressLabel as ProgressLabelPrimitive,
  Progress as ProgressPrimitive,
  ProgressTrack as ProgressTrackPrimitive,
  ProgressValue as ProgressValuePrimitive,
} from "@ui-sdk/react/progress";
import type { ComponentProps } from "react";
import { cn, type WithClassName } from "@/lib/utils";

// UI SDK's Progress: a task under way. `value={null}` is a task whose end is
// unknown, like reading the store; the label alone says so, with no bar.
export function Progress({ className, ...props }: WithClassName<ComponentProps<typeof ProgressPrimitive>>) {
  return (
    <ProgressPrimitive
      className={cn("grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1.5", className)}
      {...props}
    />
  );
}

export function ProgressLabel({ className, ...props }: WithClassName<ComponentProps<typeof ProgressLabelPrimitive>>) {
  return <ProgressLabelPrimitive className={cn("text-sm text-muted-foreground", className)} {...props} />;
}

export function ProgressValue({ className, ...props }: WithClassName<ComponentProps<typeof ProgressValuePrimitive>>) {
  return (
    <ProgressValuePrimitive
      className={cn("text-right text-sm text-muted-foreground tabular-nums", className)}
      {...props}
    />
  );
}

export function ProgressTrack({ className, ...props }: WithClassName<ComponentProps<typeof ProgressTrackPrimitive>>) {
  return (
    <ProgressTrackPrimitive
      className={cn("col-span-2 h-1 w-full overflow-hidden rounded-none bg-chart-track", className)}
      {...props}
    />
  );
}

export function ProgressIndicator({
  className,
  ...props
}: WithClassName<ComponentProps<typeof ProgressIndicatorPrimitive>>) {
  return (
    <ProgressIndicatorPrimitive
      className={cn("h-full rounded-none bg-chart transition-[width] duration-200", className)}
      {...props}
    />
  );
}
