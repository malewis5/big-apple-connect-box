import { Button as ButtonPrimitive } from "@ui-sdk/react/button";
import type { ComponentProps } from "react";
import { cn, type WithClassName } from "@/lib/utils";

const VARIANTS = {
  default: "border border-transparent bg-primary text-primary-foreground hover:bg-primary-hover",
  outline: "border border-border bg-background text-foreground hover:bg-accent",
  ghost: "border border-transparent bg-transparent text-foreground hover:bg-accent",
  destructive: "border border-transparent bg-error text-background hover:opacity-90",
} as const;

const SIZES = {
  sm: "h-8 gap-1.5 px-2.5 text-[13px]",
  default: "h-9 gap-2 px-3 text-sm",
  icon: "size-9 p-0",
} as const;

export type ButtonVariant = keyof typeof VARIANTS;
export type ButtonSize = keyof typeof SIZES;

// The classes a button of this variant and size gets, for a part of another
// component that looks like a button, such as a drawer's trigger.
export function buttonVariants({
  variant = "default",
  size = "default",
  className,
}: { variant?: ButtonVariant; size?: ButtonSize; className?: string } = {}) {
  return cn(
    "inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-md font-medium select-none",
    "transition-colors duration-150 [&_svg]:size-4 [&_svg]:shrink-0",
    "data-disabled:pointer-events-none data-disabled:opacity-50 data-pending:cursor-progress",
    VARIANTS[variant],
    SIZES[size],
    className,
  );
}

export type ButtonProps = WithClassName<ComponentProps<typeof ButtonPrimitive>> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
};

// UI SDK's Button (pending state, focusable when disabled, renders links with
// `render`) in the design's four variants and three sizes.
export function Button({ variant, size, className, ...props }: ButtonProps) {
  return (
    <ButtonPrimitive
      data-variant={variant ?? "default"}
      data-size={size ?? "default"}
      className={buttonVariants({ variant, size, className })}
      {...props}
    />
  );
}
