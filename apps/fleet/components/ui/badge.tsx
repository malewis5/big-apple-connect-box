import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

const VARIANTS = {
  default: "border-border bg-muted text-foreground",
  outline: "border-border bg-transparent text-muted-foreground",
  ok: "border-transparent bg-ok-subtle text-ok",
  warning: "border-transparent bg-warning-subtle text-warning",
  error: "border-transparent bg-error-subtle text-error",
} as const;

export type BadgeVariant = keyof typeof VARIANTS;

// A small label on a hairline: a count, a version, a state. The status
// variants carry colour, so put a word in them (and a StatusIndicator shape
// where it helps). Pass `mono` for hashes and version tags.
export function Badge({
  className,
  variant = "default",
  mono = false,
  ...props
}: ComponentProps<"span"> & { variant?: BadgeVariant; mono?: boolean }) {
  return (
    <span
      data-slot="badge"
      data-variant={variant}
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border px-1.5 align-baseline text-xs font-medium whitespace-nowrap tabular-nums",
        "[&_svg]:size-3 [&_svg]:shrink-0",
        mono && "font-mono font-normal",
        VARIANTS[variant],
        className,
      )}
      {...props}
    />
  );
}
