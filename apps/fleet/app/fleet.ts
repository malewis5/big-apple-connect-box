import { cacheLife } from "next/cache";
import { readBoxes } from "./store";

// A box checks in about once an hour, and only the hour is kept. After a day
// without a check-in, plus two hours of slack, it is stale.
export const STALE_HOURS = 26;

// 93,600 seconds as "1 d 2 h". The endpoint keeps uptime in whole hours.
export function duration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  return hours < 24 ? `${hours} h` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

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

// The box's words for an update that did not go through.
export const failed = (result: string) => result.endsWith("failed") || result === "rolled back";

// The latest release and every box, each with the three things the pages mark.
export async function readFleet() {
  const [boxes, latest] = await Promise.all([readBoxes(), latestTag()]);
  return {
    latest,
    boxes: boxes.map((box) => ({
      ...box,
      // Digits compare as numbers, so v0.1.9 is behind v0.1.10.
      behind: latest !== null && box.version.localeCompare(latest, "en", { numeric: true }) < 0,
      stale: box.age > STALE_HOURS,
      failing: failed(box.last_result),
    })),
  };
}
