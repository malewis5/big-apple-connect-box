import {
  AlertDialogBackdrop as AlertDialogBackdropPrimitive,
  AlertDialogClose as AlertDialogClosePrimitive,
  AlertDialogContent as AlertDialogContentPrimitive,
  AlertDialogDescription as AlertDialogDescriptionPrimitive,
  AlertDialog as AlertDialogPrimitive,
  AlertDialogTitle as AlertDialogTitlePrimitive,
  AlertDialogTrigger as AlertDialogTriggerPrimitive,
} from "@ui-sdk/react/alert-dialog";
import type { ComponentProps } from "react";
import { cn, type WithClassName } from "@/lib/utils";

// UI SDK's AlertDialog: a question that must be answered before an action
// goes on, like dismissing a pending box. Escape and outside presses don't
// answer it. Each answer is an AlertDialogClose; `value="confirm"` is the
// agreeing one, and an `action` returning a Promise keeps the dialog open,
// pending, until it settles. Style a close as a button with
// `className={buttonVariants({ variant: "destructive" })}`.
export const AlertDialog = AlertDialogPrimitive;

export function AlertDialogTrigger({
  className,
  ...props
}: WithClassName<ComponentProps<typeof AlertDialogTriggerPrimitive>>) {
  return <AlertDialogTriggerPrimitive className={cn(className)} {...props} />;
}

export function AlertDialogClose({ className, ...props }: WithClassName<ComponentProps<typeof AlertDialogClosePrimitive>>) {
  return <AlertDialogClosePrimitive className={cn(className)} {...props} />;
}

export function AlertDialogBackdrop({
  className,
  ...props
}: WithClassName<ComponentProps<typeof AlertDialogBackdropPrimitive>>) {
  return (
    <AlertDialogBackdropPrimitive
      className={cn(
        "fixed inset-0 z-50 bg-black/40 transition-opacity duration-150",
        "data-starting-style:opacity-0 data-ending-style:opacity-0",
        className,
      )}
      {...props}
    />
  );
}

export function AlertDialogContent({
  className,
  ...props
}: WithClassName<ComponentProps<typeof AlertDialogContentPrimitive>>) {
  return (
    <AlertDialogContentPrimitive
      className={cn(
        "fixed inset-0 z-50 m-auto flex h-fit max-h-[calc(100dvh-2rem)] w-[min(26rem,calc(100%-2rem))] flex-col gap-4",
        "overflow-y-auto overscroll-contain rounded-lg border border-border bg-background p-5 text-foreground outline-none",
        "transition-[opacity,scale] duration-150 data-starting-style:scale-[0.98] data-starting-style:opacity-0",
        "data-ending-style:scale-[0.98] data-ending-style:opacity-0",
        className,
      )}
      {...props}
    />
  );
}

export function AlertDialogHeader({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="alert-dialog-header" className={cn("flex flex-col gap-1", className)} {...props} />;
}

export function AlertDialogFooter({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="alert-dialog-footer"
      className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)}
      {...props}
    />
  );
}

export function AlertDialogTitle({ className, ...props }: WithClassName<ComponentProps<typeof AlertDialogTitlePrimitive>>) {
  return <AlertDialogTitlePrimitive className={cn("text-base font-semibold text-foreground", className)} {...props} />;
}

export function AlertDialogDescription({
  className,
  ...props
}: WithClassName<ComponentProps<typeof AlertDialogDescriptionPrimitive>>) {
  return <AlertDialogDescriptionPrimitive className={cn("text-sm text-muted-foreground", className)} {...props} />;
}
