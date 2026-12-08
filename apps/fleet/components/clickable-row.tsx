"use client";

import { useRouter } from "next/navigation";
import type { ComponentProps, MouseEvent } from "react";
import { TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

// What inside a row does a thing of its own, so a click on it is not the row's.
const INTERACTIVE = "a, button, input, select, textarea, label, summary, [role='button'], [role='link'], [contenteditable='true']";

export type ClickableTableRowProps = ComponentProps<typeof TableRow> & { href: string };

// A table row that goes to `href` when clicked anywhere, a big target for a
// pointer. Keyboard and screen reader users get there by the link that the
// row should still hold (its first cell's), so the row keeps its table
// semantics. A click is left alone when it lands on a link, button or field
// in the row, uses a modifier key (so Cmd-click on the inner link opens a new
// tab as usual), is not the main button, or ends a text selection.
export function ClickableTableRow({ href, className, onClick, onMouseEnter, ...props }: ClickableTableRowProps) {
  const router = useRouter();

  function go(event: MouseEvent<HTMLTableRowElement>) {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target as Element;
    const inside = target.closest(INTERACTIVE);
    if (inside && event.currentTarget.contains(inside)) return;
    if ((window.getSelection()?.toString() ?? "") !== "") return;
    router.push(href);
  }

  return (
    <TableRow
      data-href={href}
      className={cn("cursor-pointer", className)}
      onClick={go}
      onMouseEnter={(event) => {
        onMouseEnter?.(event);
        router.prefetch(href);
      }}
      {...props}
    />
  );
}
