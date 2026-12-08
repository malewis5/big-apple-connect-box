import { cacheLife } from "next/cache";
import { ERRORS, type BoxRow, type Health } from "./model";
import { readBoxes } from "./store";

// A box checks in about once an hour, and only the hour is kept. A day
// without a check-in, plus two hours of slack, and it is stale: 26 h or more.
export const STALE_HOURS = 26;

// 93,600 seconds as "1 d 2 h".
export function duration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  return hours < 24 ? `${hours} h` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

// An age in seconds as its largest part: "40 s", "12 min", "3 h", "1 d 2 h".
export const since = (seconds: number) =>
  seconds < 60 ? `${seconds} s` : seconds < 3600 ? `${Math.floor(seconds / 60)} min` : duration(seconds);

// Where GitHub sends /releases/latest when the newest release is vX.Y.Z.
const LATEST = /^https:\/\/github\.com\/malewis5\/big-apple-connect-box\/releases\/tag\/(v\d+\.\d+\.\d+)$/;

// The newest release's tag, found the way a box finds it, or null when
// GitHub doesn't say. Asked once every ten minutes at most. Cached, so the
// shell can show it without reading the store.
export async function latestTag(): Promise<string | null> {
  "use cache";
  cacheLife({ revalidate: 600 });
  const response = await fetch("https://github.com/malewis5/big-apple-connect-box/releases/latest", {
    redirect: "manual",
  }).catch(() => null);
  return response?.headers.get("location")?.match(LATEST)?.[1] ?? null;
}

// The box's words for an update that did not go through. "skipped" means it
// gave up on a release after three tries.
const failed = (result: string) =>
  result.endsWith("failed") || result === "rolled back" || result === "skipped";

// The mark a last result gets: a warning for a release given up on, a cross
// for any other failure, a tick otherwise.
export const resultMark = (result: string) =>
  result === "skipped" ? "warning" : failed(result) ? "failing" : "ok";

// A box as every page sees it: its row, its age in whole hours, and the marks.
// It is one of three things: stale, or else behind, or else ok (up to date).
// Failing is apart from those.
export type FleetBox = BoxRow & {
  age: number;
  stale: boolean;
  behind: boolean;
  ok: boolean;
  failing: boolean;
};

// The latest release and every box. A stale box's version is old news.
export async function readFleet(): Promise<{ latest: string | null; boxes: FleetBox[] }> {
  const [boxes, latest] = await Promise.all([readBoxes(), latestTag()]);
  return {
    latest,
    boxes: boxes.map((box) => {
      const stale = box.age >= STALE_HOURS;
      // Digits compare as numbers, so v0.1.9 is behind v0.1.10.
      const behind = !stale && latest !== null && box.version.localeCompare(latest, "en", { numeric: true }) < 0;
      return { ...box, stale, behind, ok: !stale && !behind, failing: failed(box.last_result) };
    }),
  };
}

// Whether a box's own health report says something is wrong: an error, or a
// scan that ran and did not pass. A box with no report yet has no issue.
export const hasHealthIssue = (box: Pick<BoxRow, "health">) =>
  box.health !== null &&
  (box.health.last_error !== "none" || (box.health.last_scan_age_s !== null && !box.health.last_scan_passed));

// A box's last error in words, the same on every page.
export const ERROR_LABELS: Record<Health["last_error"], string> = {
  none: "No errors",
  db: "Database error",
  network: "Network error",
  dns: "DNS error",
  scan: "Scan error",
};

// A count with its noun: plural(1, "ping") is "1 ping", plural(3, "ping") is
// "3 pings", plural(2, "box", "boxes") is "2 boxes".
export const plural = (count: number, singular: string, pluralForm = `${singular}s`) =>
  `${count} ${count === 1 ? singular : pluralForm}`;

// The fleet in counts. Every count is of `total`; ok + behind + stale = total.
// Each box is counted once in each count, however many marks it has.
export type FleetSummary = {
  latest: string | null;
  total: number;
  ok: number;
  behind: number;
  stale: number;
  failing: number;
  // Seen within STALE_HOURS: total - stale.
  fresh: number;
  healthIssues: number;
  // Boxes with a failing update or a health issue (or both).
  issueBoxes: number;
  // Boxes an operator should look at: failing, behind, stale or with a
  // health issue (any of them, counted once).
  attention: number;
  // Boxes that have sent a health report.
  reporting: number;
  // The most recent check-in (boxes come most recently seen first), or null.
  lastSeen: string | null;
  lastAge: number | null;
};

export function summarizeFleet(boxes: FleetBox[], latest: string | null): FleetSummary {
  const count = (test: (box: FleetBox) => boolean) => boxes.filter(test).length;
  const newest = boxes.reduce<FleetBox | null>((best, box) => (best === null || box.age < best.age ? box : best), null);
  const stale = count((box) => box.stale);
  return {
    latest,
    total: boxes.length,
    ok: count((box) => box.ok),
    behind: count((box) => box.behind),
    stale,
    failing: count((box) => box.failing),
    fresh: boxes.length - stale,
    healthIssues: count(hasHealthIssue),
    issueBoxes: count((box) => box.failing || hasHealthIssue(box)),
    attention: count((box) => box.failing || box.behind || box.stale || hasHealthIssue(box)),
    reporting: count((box) => box.health !== null),
    lastSeen: newest?.last_seen ?? null,
    lastAge: newest?.age ?? null,
  };
}

// A share of the fleet, 0 to 1. Zero when there are no boxes.
const share = (count: number, total: number) => (total === 0 ? 0 : count / total);

// Each version some box runs, newest first, with how many run it.
export function versionBreakdown(boxes: FleetBox[], latest: string | null) {
  const counts = new Map<string, number>();
  for (const box of boxes) counts.set(box.version, (counts.get(box.version) ?? 0) + 1);
  return [...counts]
    .sort(([a], [b]) => b.localeCompare(a, "en", { numeric: true }))
    .map(([version, count]) => ({ version, count, share: share(count, boxes.length), latest: version === latest }));
}

// Each last result some box reports, most common first, with its mark. A box
// with no result yet counts as "none".
export function resultBreakdown(boxes: FleetBox[]) {
  const counts = new Map<string, number>();
  for (const box of boxes) {
    const result = box.last_result || "none";
    counts.set(result, (counts.get(result) ?? 0) + 1);
  }
  return [...counts]
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .map(([result, count]) => ({
      result,
      count,
      share: share(count, boxes.length),
      mark: result === "none" ? ("ok" as const) : resultMark(result),
    }));
}

// How many boxes report each last error, in the order the box knows them
// ("none" first), zeros included, so repeated rows share one scale. Only
// boxes with a health report are counted; `share` is of those.
export function healthErrorBreakdown(boxes: FleetBox[]) {
  const reporting = boxes.filter((box) => box.health !== null);
  return ERRORS.map((error: Health["last_error"]) => {
    const count = reporting.filter((box) => box.health?.last_error === error).length;
    return { error, count, share: share(count, reporting.length) };
  });
}

// "2026-12-07T05:00:00Z" as "7 Dec 2026, 05:00 UTC". Only the hour is kept.
export const formatHour = (at: string) =>
  new Date(at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";

// A date or an hour as its day: "3 Dec".
export const formatDay = (at: string) =>
  new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

// An age in whole hours, as a box's last check-in is kept: "Under 1 h ago",
// "5 h ago", "1 d 2 h ago".
export const formatRelativeAge = (hours: number) =>
  hours < 1 ? "Under 1 h ago" : `${duration(hours * 3600)} ago`;
