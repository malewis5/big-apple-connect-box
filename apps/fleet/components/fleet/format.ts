import type { FleetBox } from "@/app/fleet";

// Table cells that run to the card's edge keep the card's own padding.
export const EDGE_CELL = "first:pl-4 last:pr-4 sm:first:pl-5 sm:last:pr-5";

// A share as a whole percentage: 0.4567 as "46%". An empty whole is "0%".
export const percent = (count: number, total: number) => `${total === 0 ? 0 : Math.round((count / total) * 100)}%`;

// The middle of the boxes' uptimes in seconds, or null with no boxes.
export function medianUptime(fleet: FleetBox[]) {
  if (fleet.length === 0) return null;
  const sorted = fleet.map((box) => box.uptime_s).sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

// Pings in the last 24 h, summed over the boxes that send a health report.
export const pings24h = (fleet: FleetBox[]) => fleet.reduce((sum, box) => sum + (box.health?.pings_24h ?? 0), 0);

// The update results that mean nothing went wrong, shown quietly.
export const QUIET_RESULTS = new Set(["", "up to date", "updated"]);
