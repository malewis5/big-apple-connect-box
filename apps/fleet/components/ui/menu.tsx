import {
  MenuContent as MenuContentPrimitive,
  MenuGroupLabel as MenuGroupLabelPrimitive,
  MenuGroup as MenuGroupPrimitive,
  MenuItemIcon as MenuItemIconPrimitive,
  MenuItem as MenuItemPrimitive,
  Menu as MenuPrimitive,
  MenuSeparator as MenuSeparatorPrimitive,
  MenuTrigger as MenuTriggerPrimitive,
} from "@ui-sdk/react/menu";
import type { ComponentProps } from "react";
import { cn, type WithClassName } from "@/lib/utils";

// UI SDK's Menu: keyboard-navigable popover menu with pending-action state
// and automatic dismissal. Monochrome surface on a 1px hairline, no shadow.
export const Menu = MenuPrimitive;

export function MenuTrigger({ className, ...props }: WithClassName<ComponentProps<typeof MenuTriggerPrimitive>>) {
  return <MenuTriggerPrimitive className={cn(className)} {...props} />;
}

export function MenuContent({
  className,
  sideOffset = 6,
  ...props
}: WithClassName<ComponentProps<typeof MenuContentPrimitive>>) {
  return (
    <MenuContentPrimitive
      sideOffset={sideOffset}
      className={cn(
        "z-[60] min-w-[13.5rem] overflow-hidden rounded-lg border border-border bg-popover p-1 text-popover-foreground outline-none",
        "origin-(--transform-origin) transition-[opacity,scale] duration-100",
        "data-starting-style:scale-95 data-starting-style:opacity-0 data-ending-style:opacity-0 data-instant:transition-none",
        className,
      )}
      {...props}
    />
  );
}

export function MenuGroup({ className, ...props }: WithClassName<ComponentProps<typeof MenuGroupPrimitive>>) {
  return <MenuGroupPrimitive className={cn("flex flex-col", className)} {...props} />;
}

export function MenuGroupLabel({
  className,
  ...props
}: WithClassName<ComponentProps<typeof MenuGroupLabelPrimitive>>) {
  return <MenuGroupLabelPrimitive className={cn("px-2 py-1.5 text-xs text-muted-foreground", className)} {...props} />;
}

export function MenuItem({ className, ...props }: WithClassName<ComponentProps<typeof MenuItemPrimitive>>) {
  return (
    <MenuItemPrimitive
      className={cn(
        "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-sm text-foreground outline-none select-none",
        "transition-colors duration-100 data-highlighted:bg-accent",
        "data-disabled:pointer-events-none data-disabled:opacity-50",
        "data-destructive:text-error data-destructive:data-highlighted:bg-error-subtle",
        className,
      )}
      {...props}
    />
  );
}

export function MenuItemIcon({ className, ...props }: WithClassName<ComponentProps<typeof MenuItemIconPrimitive>>) {
  return (
    <MenuItemIconPrimitive
      className={cn("flex size-4 shrink-0 items-center justify-center text-muted-foreground [&_svg]:size-3.5", className)}
      {...props}
    />
  );
}

export function MenuSeparator({
  className,
  ...props
}: WithClassName<ComponentProps<typeof MenuSeparatorPrimitive>>) {
  return <MenuSeparatorPrimitive className={cn("-mx-1 my-1 h-px bg-border", className)} {...props} />;
}
