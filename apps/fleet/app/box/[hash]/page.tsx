import { ScrollArea, ScrollAreaContent, ScrollAreaViewport } from "@ui-sdk/react/scroll-area";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { notFound } from "next/navigation";
import { Events, hour } from "../../events";
import { duration, readFleet } from "../../fleet";
import { Frame } from "../../frame";
import { isHash, readHistory } from "../../store";

export const metadata = { title: "Box | Big Apple Connect Box" };

// A day's check-ins in words: "3 Dec: 24 check-ins".
const said = ({ date, count }: { date: string; count: number }) =>
  `${new Date(date).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })}: ` +
  `${count} check-in${count === 1 ? "" : "s"}`;

async function Box({ params }: { params: Promise<{ hash: string }> }) {
  const { hash } = await params;
  // Checked before the store is asked. A hash no box has gets the same answer.
  if (!isHash(hash)) notFound();
  const [{ boxes, latest }, history] = await Promise.all([readFleet(), readHistory(hash)]);
  const box = boxes.find((box) => box.key === hash);
  if (!box || !history) notFound();

  // The oldest event that is kept says when the box first checked in, unless
  // 100 newer ones have pushed it out.
  const first = history.events.findLast((event) => event.type === "first seen")?.at;
  const { days } = history;
  return (
    <>
      <section className="vbg-section">
        <div className="vbg-table-wrap">
          <table>
            <tbody>
              <tr>
                <th scope="row">Box</th>
                <td className="vbg-mono">{hash.slice(0, 8)}</td>
              </tr>
              <tr>
                <th scope="row">Version</th>
                <td>
                  {box.version}
                  {box.behind && <strong> behind {latest}</strong>}
                </td>
              </tr>
              <tr>
                <th scope="row">First seen</th>
                <td>{first ? <time dateTime={first}>{hour(first)}</time> : "Not kept"}</td>
              </tr>
              <tr>
                <th scope="row">Last seen</th>
                <td>
                  {box.stale && <strong>stale </strong>}
                  <time dateTime={box.last_seen}>{hour(box.last_seen)}</time>, {box.age} h ago
                </td>
              </tr>
              <tr>
                <th scope="row">Uptime</th>
                <td>{duration(box.uptime_s)}</td>
              </tr>
              <tr>
                <th scope="row">Last result</th>
                <td>{box.last_result}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
      <section className="vbg-section">
        <h2>Check-ins</h2>
        <p>
          {days.reduce((sum, { count }) => sum + count, 0)} in the last 30 days, on{" "}
          {days.filter(({ count }) => count > 0).length} of them. Each bar is a day, today last, and a full bar is 24
          check-ins.
        </p>
        <div className="vbg-custom-days">
          {days.map((day) => (
            // Pressing a bar shows its day too, for a screen with no pointer.
            <Tooltip key={day.date} toggleable>
              <TooltipTrigger aria-label={said(day)}>
                <span style={{ height: `${(Math.min(day.count, 24) / 24) * 100}%` }} />
              </TooltipTrigger>
              <TooltipContent>{said(day)}</TooltipContent>
            </Tooltip>
          ))}
        </div>
      </section>
      <section className="vbg-section">
        <h2>Events</h2>
        {/* A box keeps up to 100 events, so they scroll inside their own area. */}
        <ScrollArea>
          <ScrollAreaViewport className="vbg-custom-events">
            <ScrollAreaContent>
              <Events label="This box's events, newest first" events={history.events} />
            </ScrollAreaContent>
          </ScrollAreaViewport>
        </ScrollArea>
      </section>
    </>
  );
}

export default function Page({ params }: { params: Promise<{ hash: string }> }) {
  return (
    <Frame title="Box">
      <Box params={params} />
    </Frame>
  );
}
