import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

// Each state a box or an event can be in, with a small line drawing, a tone
// and a default word. Colour never stands alone: the shape differs for every
// state, and the word is always there (visible, or for screen readers only).
const STATUSES = {
  ok: { path: "M2 6.5l3 3 5-6", tone: "ok", label: "Up to date" }, // a tick
  healthy: { path: "M2 6.5l3 3 5-6", tone: "ok", label: "Healthy" }, // a tick
  behind: { path: "M6 2v8M2.5 6.5 6 10l3.5-3.5", tone: "warning", label: "Behind" }, // an arrow down
  warning: { path: "M6 2v5.5M6 9.5v.5", tone: "warning", label: "Warning" }, // an exclamation mark
  stale: { path: "M6 3.5V6l2 1M6 1a5 5 0 1 0 0 10A5 5 0 0 0 6 1", tone: "muted", label: "Stale" }, // a clock
  failing: { path: "M2.5 2.5l7 7m0-7-7 7", tone: "error", label: "Failing" }, // a cross
  error: { path: "M2.5 2.5l7 7m0-7-7 7", tone: "error", label: "Error" }, // a cross
  "first seen": { path: "M6 2v8M2 6h8", tone: "neutral", label: "First seen" }, // a plus
  version: { path: "M6 10V2M2.5 5.5 6 2l3.5 3.5", tone: "neutral", label: "Version" }, // an arrow up
  restarted: { path: "M10 6a4 4 0 1 1-1.2-2.8M10 1.5V4H7.5", tone: "neutral", label: "Restarted" }, // an arrow going round
} as const;

export type Status = keyof typeof STATUSES;
export type StatusTone = (typeof STATUSES)[Status]["tone"];

export const STATUS_LABELS: Record<Status, string> = Object.fromEntries(
  Object.entries(STATUSES).map(([status, { label }]) => [status, label]),
) as Record<Status, string>;

const TONE_CLASS: Record<StatusTone, string> = {
  ok: "text-ok",
  warning: "text-warning",
  error: "text-error",
  muted: "text-muted-foreground",
  neutral: "text-foreground",
};

// Whether a string names a state, for event types read from the store.
export const isStatus = (value: string): value is Status => Object.hasOwn(STATUSES, value);

// The tone of a state: ok, warning, error, muted or neutral.
export const statusTone = (status: Status): StatusTone => STATUSES[status].tone;

// The text colour class of a state's tone, for a figure or a fill that sits
// beside a StatusIndicator.
export const statusToneClass = (status: Status) => TONE_CLASS[STATUSES[status].tone];

// The shape alone, 12px, hidden from screen readers. For a timeline marker or
// a spot where the word is already written beside it.
export function StatusShape({ status, className, ...props }: { status: Status } & ComponentProps<"svg">) {
  return (
    <svg
      data-slot="status-shape"
      data-status={status}
      viewBox="0 0 12 12"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="square"
      strokeLinejoin="miter"
      className={cn("size-3 shrink-0", TONE_CLASS[STATUSES[status].tone], className)}
      {...props}
    >
      <path d={STATUSES[status].path} />
    </svg>
  );
}

// The shape and a word. The word is the children, or the state's default
// label; `hideLabel` keeps it for screen readers only.
export function StatusIndicator({
  status,
  children,
  hideLabel = false,
  className,
  ...props
}: { status: Status; hideLabel?: boolean } & ComponentProps<"span">) {
  return (
    <span
      data-slot="status-indicator"
      data-status={status}
      className={cn("inline-flex min-w-0 items-center gap-1.5 align-baseline", className)}
      {...props}
    >
      <StatusShape status={status} />
      <span className={cn("min-w-0", hideLabel && "sr-only")}>{children ?? STATUSES[status].label}</span>
    </span>
  );
}
