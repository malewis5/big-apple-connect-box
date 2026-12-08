import { ScrollArea, ScrollAreaContent, ScrollAreaViewport } from "@ui-sdk/react/scroll-area";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { notFound } from "next/navigation";
import { Events, hour } from "../../events";
import { duration, readFleet, resultMark, since } from "../../fleet";
import { Frame } from "../../frame";
import { Mark } from "../../mark";
import { requireOperator } from "../../../lib/session.ts";
import { readHistory } from "../../store";

export const metadata = { title: "Box | Big Apple Connect Box" };

// A date or an hour as its day: "3 Dec".
const dayOf = (at: string) =>
  new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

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
  await requireOperator();
  const { hash } = await params;
  const [{ boxes, latest }, history] = await Promise.all([readFleet(), readHistory(hash)]);
  const box = boxes.find((box) => box.key === hash);
  if (!box || !history) notFound();

  const { days } = history;
  const { health } = box;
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
          <Fact label="First seen" detail={<time dateTime={box.first_seen}>{hour(box.first_seen)}</time>}>
            {dayOf(box.first_seen)}
          </Fact>
          <Fact label="Uptime">{duration(box.uptime_s)}</Fact>
          <Fact label="Last result">
            <Mark of={resultMark(box.last_result)}>{box.last_result || "none"}</Mark>
          </Fact>
        </div>
      </section>
      <section className="vbg-section">
        <h2>Health</h2>
        {/* What the box says about itself, as of its last check-in. */}
        {health ? (
          <div className="vbg-stat-strip">
            <Fact label="Pings in 24 h">{health.pings_24h}</Fact>
            <Fact label="Last ping">
              {health.last_ping_age_s === null ? "None yet" : `${since(health.last_ping_age_s)} before`}
            </Fact>
            <Fact
              label="Last scan"
              detail={
                health.last_scan_age_s !== null && (
                  <Mark of={health.last_scan_passed ? "ok" : "failing"}>{health.last_scan_passed ? "passed" : "failed"}</Mark>
                )
              }
            >
              {health.last_scan_age_s === null ? "None yet" : `${since(health.last_scan_age_s)} before`}
            </Fact>
            <Fact label="Database">{health.db_mb} MB</Fact>
            <Fact label="Last error">
              <Mark of={health.last_error === "none" ? "ok" : "failing"}>{health.last_error}</Mark>
            </Fact>
          </div>
        ) : (
          <p>
            <Mark of="stale">No health report yet</Mark>
          </p>
        )}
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
                <TooltipContent>
                  {`${dayOf(day.date)}: ${day.count} check-in${day.count === 1 ? "" : "s"}`}
                </TooltipContent>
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
