import { ScrollArea, ScrollAreaContent, ScrollAreaViewport } from "@ui-sdk/react/scroll-area";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { notFound } from "next/navigation";
import { Events, hour } from "../../events";
import { duration, readFleet, resultMark } from "../../fleet";
import { Frame } from "../../frame";
import { Mark } from "../../mark";
import { isHash, readHistory } from "../../store";

export const metadata = { title: "Box | Big Apple Connect Box" };

// A date or an hour as its day: "3 Dec".
const dayOf = (at: string) =>
  new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

// A day's check-ins in words: "3 Dec: 24 check-ins".
const said = ({ date, count }: { date: string; count: number }) =>
  `${dayOf(date)}: ${count} check-in${count === 1 ? "" : "s"}`;

// One fact about the box as a tile: its name, its value and, under the value,
// a mark or the exact hour.
function Fact({ label, detail, children }: { label: string; detail?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="vbg-stat" role="group" aria-label={label}>
      <p className="vbg-stat-label">{label}</p>
      <p className="vbg-stat-value">{children}</p>
      {detail && <p className="vbg-stat-detail">{detail}</p>}
    </div>
  );
}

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
        <div className="vbg-stat-strip">
          <Fact label="Box">
            <span className="vbg-mono">{hash.slice(0, 8)}</span>
          </Fact>
          <Fact
            label="Version"
            // Only the latest release itself is marked latest: a box can run
            // a newer one after a release is pulled.
            detail={
              box.behind ? (
                <Mark of="behind">behind {latest}</Mark>
              ) : (
                box.version === latest && <Mark of="ok">latest</Mark>
              )
            }
          >
            {box.version}
          </Fact>
          <Fact
            label="Last seen"
            detail={
              <>
                {box.stale && <Mark of="stale">stale </Mark>}
                <time dateTime={box.last_seen}>{hour(box.last_seen)}</time>
              </>
            }
          >
            {box.age} h ago
          </Fact>
          <Fact label="First seen" detail={first && <time dateTime={first}>{hour(first)}</time>}>
            {first ? dayOf(first) : "Not kept"}
          </Fact>
          <Fact label="Uptime">{duration(box.uptime_s)}</Fact>
          <Fact label="Last result">
            <Mark of={resultMark(box.last_result)}>{box.last_result || "none"}</Mark>
          </Fact>
        </div>
      </section>
      <section className="vbg-section">
        <h2>Check-ins</h2>
        <div className="vbg-stat-strip">
          <Fact label="In 30 days">{days.reduce((sum, { count }) => sum + count, 0)}</Fact>
          <Fact label="Days seen">{days.filter(({ count }) => count > 0).length} of 30</Fact>
        </div>
        {/* A bar a day. The scale beside them says a full bar is 24, and the
            one under them which days the first and last bars are. */}
        <div className="vbg-custom-chart">
          <div className="vbg-custom-scale" aria-hidden="true">
            <span>24</span>
            <span>0</span>
          </div>
          <div className="vbg-custom-days">
            {days.map((day) => (
              // Pressing a bar shows its day too, for a screen with no pointer.
              // The tooltip is the bar's name, so a screen reader says it once.
              <Tooltip key={day.date} toggleable type="label">
                <TooltipTrigger>
                  <span style={{ height: `${(Math.min(day.count, 24) / 24) * 100}%` }} />
                </TooltipTrigger>
                <TooltipContent>{said(day)}</TooltipContent>
              </Tooltip>
            ))}
          </div>
          <div className="vbg-custom-scale" aria-hidden="true">
            <span>{dayOf(days[0].date)}</span>
            <span>Today</span>
          </div>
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
