import { Input as InputPrimitive } from "@ui-sdk/react/input";
import type { ComponentProps } from "react";
import { cn, type WithClassName } from "@/lib/utils";

// UI SDK's Input: a native input that takes its name, label and validity
// from the Field around it.
export function Input({ className, ...props }: WithClassName<ComponentProps<typeof InputPrimitive>>) {
  return (
    <InputPrimitive
      className={cn(
        "h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 text-sm text-foreground",
        "placeholder:text-muted-foreground transition-colors duration-150 hover:border-border-strong",
        "focus-visible:border-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30",
        "data-disabled:cursor-not-allowed data-disabled:opacity-50",
        "[[data-invalid]_&]:border-error",
        className,
      )}
      {...props}
    />
  );
}
