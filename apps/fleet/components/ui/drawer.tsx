import {
  DrawerBackdrop as DrawerBackdropPrimitive,
  DrawerClose as DrawerClosePrimitive,
  DrawerContent as DrawerContentPrimitive,
  DrawerDescription as DrawerDescriptionPrimitive,
  Drawer as DrawerPrimitive,
  DrawerTitle as DrawerTitlePrimitive,
  DrawerTrigger as DrawerTriggerPrimitive,
} from "@ui-sdk/react/drawer";
import type { ComponentProps } from "react";
import { cn, type WithClassName } from "@/lib/utils";

// UI SDK's Drawer: a modal sheet from an edge. The drawer positions and moves
// the content and fades the backdrop itself; these parts give them a size and
// a surface. `side="left"` is the mobile sidebar.
export const Drawer = DrawerPrimitive;

export function DrawerTrigger({ className, ...props }: WithClassName<ComponentProps<typeof DrawerTriggerPrimitive>>) {
  return <DrawerTriggerPrimitive className={cn(className)} {...props} />;
}

export function DrawerClose({ className, ...props }: WithClassName<ComponentProps<typeof DrawerClosePrimitive>>) {
  return <DrawerClosePrimitive className={cn(className)} {...props} />;
}

export function DrawerBackdrop({
  className,
  ...props
}: WithClassName<ComponentProps<typeof DrawerBackdropPrimitive>>) {
  return <DrawerBackdropPrimitive className={cn("fixed inset-0 z-40 bg-black/40", className)} {...props} />;
}

// A side sheet the full height of the screen, or a bottom sheet the full
// width, by the drawer's side.
export function DrawerContent({ className, ...props }: WithClassName<ComponentProps<typeof DrawerContentPrimitive>>) {
  return (
    <DrawerContentPrimitive
      className={cn(
        "z-50 flex flex-col overflow-hidden bg-background text-foreground outline-none",
        "data-[side=left]:h-dvh data-[side=left]:w-[min(85vw,280px)] data-[side=left]:border-r",
        "data-[side=right]:h-dvh data-[side=right]:w-[min(85vw,320px)] data-[side=right]:border-l",
        "data-[side=bottom]:max-h-[85dvh] data-[side=bottom]:w-full data-[side=bottom]:rounded-t-lg data-[side=bottom]:border-t",
        "data-[side=top]:w-full data-[side=top]:rounded-b-lg data-[side=top]:border-b",
        className,
      )}
      {...props}
    />
  );
}

export function DrawerTitle({ className, ...props }: WithClassName<ComponentProps<typeof DrawerTitlePrimitive>>) {
  return <DrawerTitlePrimitive className={cn("text-sm font-semibold text-foreground", className)} {...props} />;
}

export function DrawerDescription({
  className,
  ...props
}: WithClassName<ComponentProps<typeof DrawerDescriptionPrimitive>>) {
  return <DrawerDescriptionPrimitive className={cn("text-[13px] text-muted-foreground", className)} {...props} />;
}
