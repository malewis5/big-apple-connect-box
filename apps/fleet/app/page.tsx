import { Progress, ProgressLabel } from "@ui-sdk/react/progress";
import { ScrollArea, ScrollAreaContent, ScrollAreaViewport } from "@ui-sdk/react/scroll-area";
import { cacheLife } from "next/cache";
import { connection } from "next/server";
import { Suspense } from "react";
import { createClient } from "redis";

// What the check-in endpoint keeps for each box, under sha256 of the box's
// id (apps/web/app/api/checkin). This page reads it and never writes.
type Box = { version: string; uptime_s: number; last_result: string; last_seen: string };

// A box checks in about once an hour, and only the hour is kept. After a day
// without a check-in, plus two hours of slack, its row is marked.
const STALE_HOURS = 26;

// Where GitHub sends /releases/latest when the newest release is vX.Y.Z.
const LATEST = /^https:\/\/github\.com\/malewis5\/big-apple-connect-box\/releases\/tag\/(v\d+\.\d+\.\d+)$/;

// Every box, most recently seen first, with the whole hours since then. The
// hash is named for where the site runs, as the endpoint names it. One
// connection per request, with no retry: if the store is down the page fails
// at once instead of waiting.
async function readBoxes() {
  const client = await createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } })
    // An error event nobody listens for would end the process.
    .on("error", () => {})
    .connect();
  try {
    const now = Date.now();
    return Object.entries(await client.hGetAll(`boxes:${process.env.VERCEL_ENV ?? "development"}`))
      .map(([key, value]) => ({ key, ...(JSON.parse(value) as Box) }))
      .map((box) => ({ ...box, age: Math.floor((now - Date.parse(box.last_seen)) / 3_600_000) }))
      .sort((a, b) => a.age - b.age);
  } finally {
    client.destroy();
  }
}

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

// 93,784 seconds as "1 d 2 h": the two largest units.
function duration(seconds: number) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const min = Math.floor((seconds % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${min} min` : `${min} min`;
}

async function Boxes() {
  // Wait for a request, so nothing is read while the site is built.
  await connection();
  const [boxes, latest] = await Promise.all([readBoxes(), latestTag()]);
  if (boxes.length === 0) return <p>No box has checked in yet.</p>;
  // On a narrow screen the table scrolls sideways; the scroll area lets the
  // keyboard reach it. Its content part is the table itself, because the
  // stylesheet styles a table directly inside vbg-table-wrap.
  return (
    <ScrollArea>
      <ScrollAreaViewport className="vbg-table-wrap" role="region" aria-label="Boxes">
        <ScrollAreaContent render={<table />}>
          <caption>
            {boxes.length === 1 ? "1 box" : `${boxes.length} boxes`}, most recently seen first. The latest release
            is {latest ?? "unknown"}. Stale means no check-in for 26 hours.
          </caption>
          <thead>
            <tr>
              <th scope="col">Box</th>
              <th scope="col">Version</th>
              <th scope="col" className="vbg-numeric">
                Last seen
              </th>
              <th scope="col" className="vbg-numeric">
                Uptime
              </th>
              <th scope="col">Last result</th>
            </tr>
          </thead>
          <tbody>
            {boxes.map((box) => {
              // Digits compare as numbers, so v0.1.9 is behind v0.1.10.
              const behind = latest !== null && box.version.localeCompare(latest, "en", { numeric: true }) < 0;
              return (
                <tr key={box.key}>
                  <th scope="row" className="vbg-mono">
                    {box.key.slice(0, 8)}
                  </th>
                  <td>
                    {box.version}
                    {behind && <strong> behind</strong>}
                  </td>
                  <td className="vbg-numeric">
                    {box.age > STALE_HOURS && <strong>stale </strong>}
                    <time dateTime={box.last_seen}>{box.age} h ago</time>
                  </td>
                  <td className="vbg-numeric">{duration(box.uptime_s)}</td>
                  <td>{box.last_result}</td>
                </tr>
              );
            })}
          </tbody>
        </ScrollAreaContent>
      </ScrollAreaViewport>
    </ScrollArea>
  );
}

export default function Page() {
  return (
    <main>
      <h1 className="vbg-title">Big Apple Connect Box fleet</h1>
      <Suspense
        fallback={
          <Progress value={null}>
            <ProgressLabel>Reading the store…</ProgressLabel>
          </Progress>
        }
      >
        <Boxes />
      </Suspense>
    </main>
  );
}
