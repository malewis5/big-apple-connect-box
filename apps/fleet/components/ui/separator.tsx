import { Separator as SeparatorPrimitive } from "@ui-sdk/react/separator";
import type { ComponentProps } from "react";
import { cn, type WithClassName } from "@/lib/utils";

// UI SDK's Separator as a 1px hairline. Pass `decorative` for a line that is
// only visual, and `orientation="vertical"` to divide items in a row.
export function Separator({
  className,
  orientation = "horizontal",
  ...props
}: WithClassName<ComponentProps<typeof SeparatorPrimitive>>) {
  return (
    <SeparatorPrimitive
      orientation={orientation}
      className={cn(
        "shrink-0 bg-border",
        orientation === "vertical" ? "w-px self-stretch" : "h-px w-full",
        className,
      )}
      {...props}
    />
  );
}
