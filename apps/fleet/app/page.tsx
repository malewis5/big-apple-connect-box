import { ScrollArea, ScrollAreaContent, ScrollAreaViewport } from "@ui-sdk/react/scroll-area";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/react/tabs";
import Link from "next/link";
import { readFleet, resultMark, STALE_HOURS } from "./fleet";
import { Frame } from "./frame";
import { Mark } from "./mark";
import { Pending } from "./pending";
import { requireOperator } from "../lib/session.ts";

// The table can show every box or only those with one of the marks. Which one
// is in the address (/?show=stale), so it can be bookmarked and sent.
const SHOW = { all: "All", behind: "Behind", stale: "Stale", failing: "Failing" };
type Show = keyof typeof SHOW;

async function Boxes({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  await requireOperator();
  const asked = (await searchParams).show;
  const show: Show = asked && Object.hasOwn(SHOW, asked) ? (asked as Show) : "all";
  const { boxes, latest } = await readFleet();
  if (boxes.length === 0) return <Mark of="stale">No boxes</Mark>;
  const shown = show === "all" ? boxes : boxes.filter((box) => box[show]);
  // How many boxes have a mark. The bar and the tabs show the same numbers.
  const count = (of: "ok" | Show) => (of === "all" ? boxes : boxes.filter((box) => box[of])).length;
  const split = [
    { of: "ok", name: "Up to date" },
    { of: "behind", name: "Behind" },
    { of: "stale", name: `Stale ${STALE_HOURS} h+` },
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
            ({ of, name }) =>
              count(of) > 0 && (
                <li key={of} style={{ flexGrow: count(of) }}>
                  <span data-of={of}>{count(of)}</span>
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
              {label} {count(name as Show)}
            </TabsTab>
          ))}
        </TabsList>
        <TabsPanel value={show}>
          {/* Four columns: the stylesheet tells the reader of a narrow screen
              to scroll a table of five. Uptime is on the box's page. The scroll
              area's content part is the table itself, because the stylesheet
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
                    <th scope="col">Last result</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.length === 0 && (
                    <tr>
                      <td colSpan={4}>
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
                      <td>
                        {box.failing ? (
                          <Mark of={resultMark(box.last_result)}>{box.last_result}</Mark>
                        ) : (
                          box.last_result || "none"
                        )}
                      </td>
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
      <Pending />
      <Boxes searchParams={searchParams} />
    </Frame>
  );
}
