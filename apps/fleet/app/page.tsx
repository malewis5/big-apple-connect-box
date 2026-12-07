import { Progress, ProgressLabel } from "@ui-sdk/react/progress";
import { ScrollArea, ScrollAreaContent, ScrollAreaViewport } from "@ui-sdk/react/scroll-area";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import Link from "next/link";
import { Suspense } from "react";
import { readFleet, STALE_HOURS } from "./fleet";
import { Frame } from "./frame";

// The table can show every box or only those with one of the marks. Which one
// is in the address (/?show=stale), so it can be bookmarked and sent.
const SHOW = { all: "All", behind: "Behind", stale: "Stale", failing: "Failing" };
type Show = keyof typeof SHOW;

// 93,784 seconds as "1 d 2 h": the two largest units.
function duration(seconds: number) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const min = Math.floor((seconds % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${min} min` : `${min} min`;
}

async function Boxes({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  // Reading the address waits for a request, so nothing is read from the
  // store while the site is built.
  const asked = (await searchParams).show;
  const show: Show = asked && asked in SHOW ? (asked as Show) : "all";
  const { boxes, latest } = await readFleet();
  if (boxes.length === 0) return <p>No box has checked in yet.</p>;
  const shown = show === "all" ? boxes : boxes.filter((box) => box[show]);
  const behind = boxes.filter((box) => box.behind).length;
  const counts = {
    Boxes: boxes.length,
    "Up to date": boxes.length - behind,
    Behind: behind,
    Stale: boxes.filter((box) => box.stale).length,
  };
  return (
    <>
      <div className="vbg-stat-strip">
        {Object.entries(counts).map(([label, count]) => (
          <div className="vbg-stat" key={label}>
            <p className="vbg-stat-label">{label}</p>
            <p className="vbg-stat-value">{count}</p>
          </div>
        ))}
      </div>
      {/* Each tab is a link, so choosing one loads the page with that address. */}
      <Tabs value={show}>
        <TabsList aria-label="Show">
          {Object.entries(SHOW).map(([name, label]) => (
            <TabsTab key={name} value={name} render={<Link href={name === "all" ? "/" : `/?show=${name}`} />}>
              {label}
            </TabsTab>
          ))}
        </TabsList>
        <TabsPanel value={show}>
          {/* On a narrow screen the table scrolls sideways inside the scroll
              area. Its content part is the table itself, because the stylesheet
              styles a table directly inside vbg-table-wrap. */}
          <ScrollArea>
            <ScrollAreaViewport className="vbg-table-wrap" role="region" aria-label="Boxes">
              <ScrollAreaContent render={<table />}>
                <caption>
                  {shown.length === 1 ? "1 box" : `${shown.length} boxes`}, most recently seen first. The latest
                  release is {latest ?? "unknown"}. Stale means no check-in for {STALE_HOURS} hours; failing means
                  the last update did not go through.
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
                  {shown.map((box) => (
                    <tr key={box.key}>
                      <th scope="row" className="vbg-mono">
                        <Link href={`/box/${box.key}`}>{box.key.slice(0, 8)}</Link>
                      </th>
                      <td>
                        {box.version}
                        {box.behind && <strong> behind</strong>}
                      </td>
                      <td className="vbg-numeric">
                        {box.stale && <strong>stale </strong>}
                        <time dateTime={box.last_seen}>{box.age} h ago</time>
                      </td>
                      <td className="vbg-numeric">{duration(box.uptime_s)}</td>
                      <td>{box.last_result}</td>
                    </tr>
                  ))}
                </tbody>
              </ScrollAreaContent>
            </ScrollAreaViewport>
          </ScrollArea>
        </TabsPanel>
      </Tabs>
    </>
  );
}

export default function Page({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  return (
    <Frame current="/">
      <Suspense
        fallback={
          <Progress value={null}>
            <ProgressLabel>Reading the store…</ProgressLabel>
          </Progress>
        }
      >
        <Boxes searchParams={searchParams} />
      </Suspense>
    </Frame>
  );
}
