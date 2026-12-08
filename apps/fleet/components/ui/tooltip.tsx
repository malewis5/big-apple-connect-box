import {
  TooltipContent as TooltipContentPrimitive,
  Tooltip as TooltipPrimitive,
  TooltipTrigger as TooltipTriggerPrimitive,
} from "@ui-sdk/react/tooltip";
import type { ComponentProps } from "react";
import { cn, type WithClassName } from "@/lib/utils";

// UI SDK's Tooltip. Plain text only: a tooltip can't be focused. Pass
// `toggleable` so a touch screen can open it too, and `type="label"` when the
// tip is the trigger's only name.
export const Tooltip = TooltipPrimitive;

export function TooltipTrigger({ className, ...props }: WithClassName<ComponentProps<typeof TooltipTriggerPrimitive>>) {
  return <TooltipTriggerPrimitive className={cn(className)} {...props} />;
}

export function TooltipContent({
  className,
  sideOffset = 6,
  ...props
}: WithClassName<ComponentProps<typeof TooltipContentPrimitive>>) {
  return (
    <TooltipContentPrimitive
      sideOffset={sideOffset}
      className={cn(
        "z-50 max-w-64 rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground tabular-nums",
        "origin-(--transform-origin) transition-[opacity,scale] duration-100",
        "data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:opacity-0 data-instant:transition-none",
        className,
      )}
      {...props}
    />
  );
}
