import { Meter, MeterIndicator, MeterLabel, MeterTrack, MeterValue } from "@ui-sdk/react/meter";
import { ScrollArea, ScrollAreaContent, ScrollAreaViewport } from "@ui-sdk/react/scroll-area";
import Link from "next/link";
import { Events, hour } from "../events";
import { readFleet, resultMark, STALE_HOURS } from "../fleet";
import { Frame } from "../frame";
import { Mark } from "../mark";
import { requireOperator } from "../../lib/session.ts";
import { readFleetEvents } from "../store";

export const metadata = { title: "Status | Big Apple Connect Box" };

// A share of the fleet, as a bar with the count beside its name.
function Share({ label, count, of }: { label: React.ReactNode; count: number; of: number }) {
  return (
    <Meter value={count} max={of}>
      <MeterLabel>{label}</MeterLabel>
      <MeterValue>
        {count} of {of}
      </MeterValue>
      <MeterTrack>
        <MeterIndicator />
      </MeterTrack>
    </Meter>
  );
}

async function Status() {
  await requireOperator();
  const [{ boxes, latest }, events] = await Promise.all([readFleet(), readFleetEvents(20)]);
  if (boxes.length === 0) return <Mark of="stale">No boxes</Mark>;
  const failing = boxes.filter((box) => box.failing);
  // Each version some box runs, newest first.
  const versions = [...new Set(boxes.map((box) => box.version))].sort((a, b) =>
    b.localeCompare(a, "en", { numeric: true }),
  );
  return (
    <>
      <section className="vbg-section">
        <div className="vbg-split" data-ratio="equal">
          {latest && <Share label="Up to date" count={boxes.filter((box) => box.ok).length} of={boxes.length} />}
          <Share
            label={`Seen in ${STALE_HOURS} h`}
            count={boxes.filter((box) => !box.stale).length}
            of={boxes.length}
          />
        </div>
        {/* The boxes come most recently seen first. */}
        <div className="vbg-stat-strip">
          <div className="vbg-stat">
            <p className="vbg-stat-label">Last check-in</p>
            <p className="vbg-stat-value">{boxes[0].age} h ago</p>
            <p className="vbg-stat-detail">
              <time dateTime={boxes[0].last_seen}>{hour(boxes[0].last_seen)}</time>
            </p>
          </div>
        </div>
      </section>
      <section className="vbg-section">
        <h2>Versions</h2>
        {/* A meter for each version, as long as its share of the fleet. */}
        <div className="vbg-stack">
          {versions.map((version) => (
            <Share
              key={version}
              label={
                <>
                  {version} {version === latest && <Mark of="ok">latest</Mark>}
                </>
              }
              count={boxes.filter((box) => box.version === version).length}
              of={boxes.length}
            />
          ))}
        </div>
      </section>
      <section className="vbg-section">
        <h2>Failing</h2>
        {failing.length === 0 ? (
          <p>
            <Mark of="ok">None failing</Mark>
          </p>
        ) : (
          <ScrollArea>
            <ScrollAreaViewport className="vbg-table-wrap" role="region" aria-label="Failing boxes">
              <ScrollAreaContent render={<table />}>
                <thead>
                  <tr>
                    <th scope="col">Box</th>
                    <th scope="col">Last result</th>
                    <th scope="col" className="vbg-numeric">
                      Last seen
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {failing.map((box) => (
                    <tr key={box.key}>
                      <th scope="row" className="vbg-mono">
                        <Link href={`/box/${box.key}`}>{box.key.slice(0, 8)}</Link>
                      </th>
                      <td>
                        <Mark of={resultMark(box.last_result)}>{box.last_result}</Mark>
                      </td>
                      <td className="vbg-numeric">
                        <time dateTime={box.last_seen}>{box.age} h ago</time>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </ScrollAreaContent>
            </ScrollAreaViewport>
          </ScrollArea>
        )}
      </section>
      <section className="vbg-section">
        <h2>Events</h2>
        <Events label="The fleet's newest events" events={events} />
      </section>
    </>
  );
}

export default function Page() {
  return (
    <Frame title="Status">
      <Status />
    </Frame>
  );
}
