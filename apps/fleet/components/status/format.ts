import { ERROR_LABELS, hasHealthIssue, type FleetBox } from "@/app/fleet";
import type { Status } from "@/components/status-indicator";

// A count as a whole percentage of a total: "60%". 0% of an empty fleet.
export const percent = (count: number, total: number) => `${total === 0 ? 0 : Math.round((count / total) * 100)}%`;

// What a box's own health report says, as a state and the shared words.
export function healthStatus(box: Pick<FleetBox, "health">): { status: Status; label: string } {
  const { health } = box;
  if (health === null) return { status: "stale", label: "No report" };
  if (health.last_error !== "none") return { status: "error", label: ERROR_LABELS[health.last_error] };
  if (hasHealthIssue(box)) return { status: "error", label: "Scan failed" };
  return { status: "healthy", label: "Healthy" };
}

// A box at a glance, the most pressing state first: stale (nothing new to
// trust), a failing update, a health error, behind the target release, else
// healthy.
export function boxStatus(box: FleetBox): { status: Status; label: string } {
  if (box.stale) return { status: "stale", label: "Stale" };
  if (box.failing) return { status: "failing", label: "Update failing" };
  if (hasHealthIssue(box)) return { status: "error", label: "Health issue" };
  if (box.behind) return { status: "behind", label: "Behind" };
  return { status: "healthy", label: "Healthy" };
}
