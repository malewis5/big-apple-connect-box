import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

// A plain table on hairlines, with tabular figures throughout. Body rows sit
// on their text's baseline. Pass `numeric` to a head and its cells to right-
// align a column of numbers, so the header lines up with its figures.
//
// The table does not scroll by itself: put it in
// `<ScrollArea><ScrollAreaViewport><ScrollAreaContent render={<Table />}>`
// or in an `overflow-x-auto` wrapper, so a phone scrolls it sideways.
// Table cells that run to a card's edge keep the card's horizontal padding.
export const EDGE_CELL = "first:pl-4 last:pr-4 sm:first:pl-5 sm:last:pr-5";

export function Table({ className, ...props }: ComponentProps<"table">) {
  return (
    <table
      data-slot="table"
      className={cn("w-full caption-bottom border-collapse text-left text-sm tabular-nums", className)}
      {...props}
    />
  );
}

export function TableHeader({ className, ...props }: ComponentProps<"thead">) {
  return <thead data-slot="table-header" className={cn("[&_tr]:border-b", className)} {...props} />;
}

export function TableBody({ className, ...props }: ComponentProps<"tbody">) {
  return <tbody data-slot="table-body" className={cn("[&_tr:last-child]:border-0", className)} {...props} />;
}

export function TableFooter({ className, ...props }: ComponentProps<"tfoot">) {
  return (
    <tfoot data-slot="table-footer" className={cn("border-t bg-muted font-medium [&>tr]:last:border-b-0", className)} {...props} />
  );
}

export function TableRow({ className, ...props }: ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn("border-b border-border align-baseline transition-colors duration-150 hover:bg-muted/60", className)}
      {...props}
    />
  );
}

type Cell = { numeric?: boolean };

export function TableHead({ className, numeric, ...props }: ComponentProps<"th"> & Cell) {
  return (
    <th
      data-slot="table-head"
      scope="col"
      className={cn(
        "h-9 px-3 text-left align-middle text-[13px] font-medium whitespace-nowrap text-muted-foreground first:pl-0 last:pr-0",
        numeric && "text-right",
        className,
      )}
      {...props}
    />
  );
}

const CELL = "px-3 py-2.5 text-left align-baseline font-normal text-foreground first:pl-0 last:pr-0";

export function TableCell({ className, numeric, ...props }: ComponentProps<"td"> & Cell) {
  return <td data-slot="table-cell" className={cn(CELL, numeric && "text-right", className)} {...props} />;
}

// The cell that names its row, like a box's hash: a <th scope="row"> that
// looks like a body cell.
export function TableRowHeader({ className, numeric, ...props }: ComponentProps<"th"> & Cell) {
  return (
    <th data-slot="table-row-header" scope="row" className={cn(CELL, numeric && "text-right", className)} {...props} />
  );
}

export function TableCaption({ className, ...props }: ComponentProps<"caption">) {
  return <caption data-slot="table-caption" className={cn("mt-3 text-[13px] text-muted-foreground", className)} {...props} />;
}
