import { cacheLife } from "next/cache";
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
// GitHub doesn't say. Asked once every ten minutes at most.
async function latestTag() {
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

// The latest release and every box. A box is one of three things, and every
// page counts it as that one: stale, or else behind, or else up to date. A
// stale box's version is old news. Failing is apart from those.
export async function readFleet() {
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
