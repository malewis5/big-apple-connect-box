import {
  ScrollAreaContent as ScrollAreaContentPrimitive,
  ScrollArea as ScrollAreaPrimitive,
  ScrollAreaScrollbar as ScrollAreaScrollbarPrimitive,
  ScrollAreaThumb as ScrollAreaThumbPrimitive,
  ScrollAreaViewport as ScrollAreaViewportPrimitive,
} from "@ui-sdk/react/scroll-area";
import type { ComponentProps } from "react";
import { cn, type WithClassName } from "@/lib/utils";

// UI SDK's ScrollArea parts. The viewport is the real scroller: give the root
// a size (or a max height) and the viewport fills it. A wide table goes in
// `ScrollAreaContent render={<table />}` so it scrolls sideways on a phone.
export function ScrollArea({ className, ...props }: WithClassName<ComponentProps<typeof ScrollAreaPrimitive>>) {
  return <ScrollAreaPrimitive className={cn("relative min-w-0 overflow-hidden", className)} {...props} />;
}

export function ScrollAreaViewport({
  className,
  ...props
}: WithClassName<ComponentProps<typeof ScrollAreaViewportPrimitive>>) {
  return (
    <ScrollAreaViewportPrimitive
      className={cn("size-full max-h-[inherit] rounded-[inherit] focus-visible:outline-offset-[-2px]", className)}
      {...props}
    />
  );
}

export function ScrollAreaContent({
  className,
  ...props
}: WithClassName<ComponentProps<typeof ScrollAreaContentPrimitive>>) {
  return <ScrollAreaContentPrimitive className={cn("min-w-full", className)} {...props} />;
}

export function ScrollAreaScrollbar({
  className,
  orientation = "vertical",
  ...props
}: WithClassName<ComponentProps<typeof ScrollAreaScrollbarPrimitive>>) {
  return (
    <ScrollAreaScrollbarPrimitive
      orientation={orientation}
      className={cn(
        "flex touch-none p-px opacity-0 transition-opacity duration-150 select-none data-visible:opacity-100",
        orientation === "vertical" ? "w-2" : "h-2 flex-col",
        className,
      )}
      {...props}
    >
      <ScrollAreaThumbPrimitive className="flex-1 rounded-full bg-border-strong" />
    </ScrollAreaScrollbarPrimitive>
  );
}
