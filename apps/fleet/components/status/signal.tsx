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
