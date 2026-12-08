import {
  TabsList as TabsListPrimitive,
  TabsPanel as TabsPanelPrimitive,
  Tabs as TabsPrimitive,
  TabsTab as TabsTabPrimitive,
} from "@ui-sdk/react/tabs";
import type { ComponentProps } from "react";
import { cn, type WithClassName } from "@/lib/utils";

// UI SDK's Tabs. Give a TabsTab `render={<Link href="…" />}` to make each tab
// a link, so the choice lives in the address.
export function Tabs({ className, ...props }: WithClassName<ComponentProps<typeof TabsPrimitive>>) {
  return <TabsPrimitive className={cn("flex min-w-0 flex-col gap-4", className)} {...props} />;
}

// An underlined row of tabs on a hairline. It scrolls sideways on a narrow
// screen rather than wrapping.
export function TabsList({ className, ...props }: WithClassName<ComponentProps<typeof TabsListPrimitive>>) {
  return (
    <TabsListPrimitive
      className={cn(
        "flex min-w-0 items-stretch gap-4 overflow-x-auto border-b border-border [scrollbar-width:none]",
        className,
      )}
      {...props}
    />
  );
}

export function TabsTab({ className, ...props }: WithClassName<ComponentProps<typeof TabsTabPrimitive>>) {
  return (
    <TabsTabPrimitive
      className={cn(
        "-mb-px inline-flex h-10 shrink-0 items-center gap-1.5 border-b-2 border-transparent px-0.5 text-sm whitespace-nowrap",
        "text-muted-foreground tabular-nums transition-colors duration-150 hover:text-foreground",
        "data-selected:border-foreground data-selected:text-foreground data-disabled:opacity-50",
        "focus-visible:outline-offset-[-2px]",
        className,
      )}
      {...props}
    />
  );
}

export function TabsPanel({ className, ...props }: WithClassName<ComponentProps<typeof TabsPanelPrimitive>>) {
  return <TabsPanelPrimitive className={cn("min-w-0 focus-visible:outline-offset-4", className)} {...props} />;
}
