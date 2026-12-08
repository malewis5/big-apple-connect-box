import {
  NavigationMenuItem as NavigationMenuItemPrimitive,
  NavigationMenuLink as NavigationMenuLinkPrimitive,
  NavigationMenuList as NavigationMenuListPrimitive,
  NavigationMenu as NavigationMenuPrimitive,
} from "@ui-sdk/react/navigation-menu";
import type { ComponentProps } from "react";
import { cn, type WithClassName } from "@/lib/utils";

// UI SDK's NavigationMenu for links between pages. A link takes `current` for
// the page you are on (aria-current="page") and `render={<Link href="…" />}`
// for client-side navigation. `orientation="vertical"` is the sidebar's.
export function NavigationMenu({
  className,
  ...props
}: WithClassName<ComponentProps<typeof NavigationMenuPrimitive>>) {
  return <NavigationMenuPrimitive className={cn("min-w-0", className)} {...props} />;
}

export function NavigationMenuList({
  className,
  ...props
}: WithClassName<ComponentProps<typeof NavigationMenuListPrimitive>>) {
  return (
    <NavigationMenuListPrimitive
      className={cn("flex gap-1 data-[orientation=vertical]:flex-col data-[orientation=vertical]:gap-0.5", className)}
      {...props}
    />
  );
}

export function NavigationMenuItem({
  className,
  ...props
}: WithClassName<ComponentProps<typeof NavigationMenuItemPrimitive>>) {
  return <NavigationMenuItemPrimitive className={cn("min-w-0", className)} {...props} />;
}

export function NavigationMenuLink({
  className,
  ...props
}: WithClassName<ComponentProps<typeof NavigationMenuLinkPrimitive>>) {
  return (
    <NavigationMenuLinkPrimitive
      className={cn(
        "flex h-8 min-w-0 items-center gap-2 rounded-md px-2 text-sm text-muted-foreground",
        "transition-colors duration-150 hover:bg-accent hover:text-foreground [&_svg]:size-4 [&_svg]:shrink-0",
        "data-current:bg-active data-current:font-medium data-current:text-foreground",
        className,
      )}
      {...props}
    />
  );
}
