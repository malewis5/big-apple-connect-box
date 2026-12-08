import { ERROR_LABELS, hasHealthIssue, resultMark, type FleetBox } from "@/app/fleet";
import { type Status, StatusIndicator } from "@/components/status-indicator";
import { cn } from "@/lib/utils";

// The states that are normal: up to date, updated, healthy, no errors.
const NORMAL: ReadonlySet<Status> = new Set<Status>(["ok", "healthy"]);

// A StatusIndicator that stays quiet when all is well: a normal state keeps
// its shape and word but drops its colour, so the amber and red exceptions
// are what stands out (Von Restorff). Pass `muted` for a state no box is in.
export function Signal({
  status,
  muted = false,
  className,
  children,
}: {
  status: Status;
  muted?: boolean;
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <StatusIndicator
      status={status}
      className={cn(
        (NORMAL.has(status) || muted) && "[&_svg]:text-muted-foreground",
        muted && "text-muted-foreground",
        className,
      )}
    >
      {children}
    </StatusIndicator>
  );
}

// What a box's own health report says, as a state and the shared words.
export function healthStatus(box: Pick<FleetBox, "health">): { status: Status; label: string } {
  const { health } = box;
  if (health === null) return { status: "stale", label: "No report" };
  if (health.last_error !== "none") return { status: "error", label: ERROR_LABELS[health.last_error] };
  if (hasHealthIssue(box)) return { status: "error", label: "Scan failed" };
  return { status: "healthy", label: "Healthy" };
}

// A box at a glance, the most pressing state first: stale (nothing new to
// trust), a failing or skipped update, a health error or failed scan, behind
// the target release, else up to date.
export function boxStatus(box: FleetBox): { status: Status; label: string } {
  if (box.stale) return { status: "stale", label: "Stale" };
  if (box.failing) {
    const mark = resultMark(box.last_result);
    return { status: mark, label: box.last_result === "skipped" ? "Update skipped" : "Update failing" };
  }
  if (hasHealthIssue(box)) {
    const label = box.health && box.health.last_error !== "none" ? ERROR_LABELS[box.health.last_error] : "Scan failed";
    return { status: "error", label };
  }
  if (box.behind) return { status: "behind", label: "Behind" };
  return { status: "ok", label: "Up to date" };
}
