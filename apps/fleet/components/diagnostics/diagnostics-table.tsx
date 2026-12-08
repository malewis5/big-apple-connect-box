import { ChevronDown } from "lucide-react";
import Link from "next/link";
import { formatHour, plural } from "@/app/fleet";
import { Signal } from "@/components/signal";
import { ScrollArea, ScrollAreaContent, ScrollAreaScrollbar, ScrollAreaViewport } from "@/components/ui/scroll-area";
import { EDGE_CELL, Table, TableBody, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

export type Column = { label: string; numeric?: boolean };

// Shared cell spacing for diagnostics tables so all 8 columns fit cleanly at
// 1440px desktop without horizontal scroll while staying flush to card edges.
export const DIAG_CELL = cn(EDGE_CELL, "px-2.5");

// The fleet's columns: one row per (code, version).
export const FLEET_COLUMNS: readonly Column[] = [
  { label: "Code" },
  { label: "Version" },
  { label: "Subsystem" },
  { label: "Message" },
  { label: "Site" },
  { label: "Boxes" },
  { label: "Count", numeric: true },
  { label: "Last seen", numeric: true },
];

// One box's columns: one row per (version, code, site).
export const BOX_COLUMNS: readonly Column[] = FLEET_COLUMNS.filter(({ label }) => label !== "Boxes");

// A table of diagnostics on hairlines, flush to the card edges so desktop gets
// full width and mobile scrolls smoothly inside ScrollArea.
export function DiagnosticsTable({
  label,
  columns,
  children,
}: {
  label: string;
  columns: readonly Column[];
  children: React.ReactNode;
}) {
  return (
    <ScrollArea className="mt-4 border-t border-border">
      <ScrollAreaViewport role="region" aria-label={label} tabIndex={0}>
        <ScrollAreaContent render={<Table className="whitespace-nowrap" />}>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {columns.map(({ label, numeric }) => (
                <TableHead key={label} numeric={numeric} className={DIAG_CELL}>
                  {label}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>{children}</TableBody>
        </ScrollAreaContent>
      </ScrollAreaViewport>
      <ScrollAreaScrollbar orientation="horizontal" />
    </ScrollArea>
  );
}

// A code in mono beside its mark. Only a panic carries colour; every other
// fault keeps a quiet mark, so panics stand out immediately.
export function DiagnosticCode({ code }: { code: string }) {
  const panic = code === "runtime.panic";
  return (
    <Signal status={panic ? "error" : "warning"} muted={!panic} className="font-mono text-[13px] text-foreground">
      {code}
    </Signal>
  );
}

// The scrubbed message on one line, tightened so all 8 columns fit at 1440px;
// full text is available on hover.
export const Message = ({ children }: { children: string }) => (
  <span title={children} className="block max-w-[13rem] truncate">
    {children}
  </span>
);

// Where in the box's code it happened, or a quiet "None".
export const Site = ({ site }: { site: string }) =>
  site ? (
    <span title={site} className="block max-w-[10rem] truncate font-mono text-xs text-muted-foreground">
      {site}
    </span>
  ) : (
    <span className="text-muted-foreground">None</span>
  );

export const Hour = ({ at }: { at: string }) => (
  <time dateTime={at} className="font-mono text-xs text-muted-foreground">
    {formatHour(at)}
  </time>
);

const BoxLink = ({ box }: { box: string }) => (
  <Link href={`/box/${box}`} className="font-mono text-[13px] underline-offset-4 hover:underline">
    {box.slice(0, 8)}
  </Link>
);

// The boxes that reported it: one box is a link; more open into a list.
export function AffectedBoxes({ boxes }: { boxes: string[] }) {
  if (boxes.length === 1) return <BoxLink box={boxes[0]} />;
  return (
    <details className="group/boxes">
      <summary className="inline-flex cursor-pointer list-none items-center gap-1 tabular-nums underline-offset-4 hover:underline [&::-webkit-details-marker]:hidden">
        {plural(boxes.length, "box", "boxes")}
        <ChevronDown aria-hidden="true" className="size-3.5 text-muted-foreground transition-transform group-open/boxes:rotate-180" />
      </summary>
      <span className="mt-1.5 flex flex-col gap-1">
        {boxes.map((box) => (
          <BoxLink key={box} box={box} />
        ))}
      </span>
    </details>
  );
}
