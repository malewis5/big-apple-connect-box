import {
  FieldDescription as FieldDescriptionPrimitive,
  FieldError as FieldErrorPrimitive,
  FieldLabel as FieldLabelPrimitive,
  Field as FieldPrimitive,
} from "@ui-sdk/react/field";
import type { ComponentProps } from "react";
import { cn, type WithClassName } from "@/lib/utils";

// A label, a control and its messages, joined by UI SDK's Field: the label
// names the control, and the error shows after a submit finds it invalid.
export function Field({ className, ...props }: WithClassName<ComponentProps<typeof FieldPrimitive>>) {
  return <FieldPrimitive className={cn("flex min-w-0 flex-col gap-1.5", className)} {...props} />;
}

export function FieldLabel({ className, ...props }: WithClassName<ComponentProps<typeof FieldLabelPrimitive>>) {
  return (
    <FieldLabelPrimitive
      className={cn("text-[13px] font-medium text-foreground data-disabled:opacity-50", className)}
      {...props}
    />
  );
}

export function FieldDescription({ className, ...props }: WithClassName<ComponentProps<typeof FieldDescriptionPrimitive>>) {
  return <FieldDescriptionPrimitive className={cn("text-[13px] text-muted-foreground", className)} {...props} />;
}

export function FieldError({ className, ...props }: WithClassName<ComponentProps<typeof FieldErrorPrimitive>>) {
  return <FieldErrorPrimitive className={cn("text-[13px] text-error", className)} {...props} />;
}
