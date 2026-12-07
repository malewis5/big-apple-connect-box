import { ScrollArea, ScrollAreaContent, ScrollAreaViewport } from "@ui-sdk/react/scroll-area";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import Link from "next/link";
import { duration, readFleet, STALE_HOURS } from "./fleet";
import { Frame } from "./frame";
import { Mark } from "./mark";

// The table can show every box or only those with one of the marks. Which one
// is in the address (/?show=stale), so it can be bookmarked and sent.
const SHOW = { all: "All", behind: "Behind", stale: "Stale", failing: "Failing" };
type Show = keyof typeof SHOW;

async function Boxes({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const asked = (await searchParams).show;
  const show: Show = asked && asked in SHOW ? (asked as Show) : "all";
  const { boxes, latest } = await readFleet();
  if (boxes.length === 0) return <Mark of="stale">No boxes</Mark>;
  const shown = show === "all" ? boxes : boxes.filter((box) => box[show]);
  // The fleet's split. A box counts once: a stale one's version is old news.
  const stale = boxes.filter((box) => box.stale).length;
  const behind = boxes.filter((box) => box.behind && !box.stale).length;
  const split = [
    { of: "ok", name: "Up to date", count: boxes.length - behind - stale },
    { of: "behind", name: "Behind", count: behind },
    { of: "stale", name: `Stale ${STALE_HOURS} h+`, count: stale },
  ] as const;
  return (
    <div className="vbg-stack" data-gap="group">
      <div className="vbg-stack" data-gap="tight">
        <p className="vbg-cluster vbg-label">
          <span>{boxes.length === 1 ? "1 box" : `${boxes.length} boxes`}</span>
          {latest && <span>Latest {latest}</span>}
        </p>
        {/* One bar for the whole fleet. Each part is as wide as its share,
            with its count on it and its name under it. */}
        <ul className="vbg-custom-split">
          {split.map(
            ({ of, name, count }) =>
              count > 0 && (
                <li key={of} style={{ flexGrow: count }}>
                  <span data-of={of}>{count}</span>
                  <Mark of={of}>{name}</Mark>
                </li>
              ),
          )}
        </ul>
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
                  {shown.length === 0 && (
                    <tr>
                      <td colSpan={5}>
                        <Mark of="ok">None {show}</Mark>
                      </td>
                    </tr>
                  )}
                  {shown.map((box) => (
                    <tr key={box.key}>
                      <th scope="row" className="vbg-mono">
                        <Link href={`/box/${box.key}`}>{box.key.slice(0, 8)}</Link>
                      </th>
                      <td>
                        {box.version} {box.behind && <Mark of="behind">behind</Mark>}
                      </td>
                      <td className="vbg-numeric">
                        {box.stale && <Mark of="stale">stale </Mark>}
                        <time dateTime={box.last_seen}>{box.age} h ago</time>
                      </td>
                      <td className="vbg-numeric">{duration(box.uptime_s)}</td>
                      <td>{box.failing ? <Mark of="failing">{box.last_result}</Mark> : box.last_result}</td>
                    </tr>
                  ))}
                </tbody>
              </ScrollAreaContent>
            </ScrollAreaViewport>
          </ScrollArea>
        </TabsPanel>
      </Tabs>
    </div>
  );
}

export default function Page({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  return (
    <Frame title="Fleet">
      <Boxes searchParams={searchParams} />
    </Frame>
  );
}
