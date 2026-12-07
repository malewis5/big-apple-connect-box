import { Meter, MeterIndicator, MeterLabel, MeterTrack, MeterValue } from "@ui-sdk/react/meter";
import Link from "next/link";
import { Events, hour } from "../events";
import { readFleet, STALE_HOURS } from "../fleet";
import { Frame } from "../frame";
import { readFleetEvents } from "../store";

export const metadata = { title: "Status | Big Apple Connect Box" };

// A share of the fleet, as a bar and a percentage.
function Share({ label, count, of }: { label: string; count: number; of: number }) {
  return (
    <Meter value={count} max={of}>
      <MeterLabel>
        {label}: {count} of {of}
      </MeterLabel>
      <MeterValue />
      <MeterTrack>
        <MeterIndicator />
      </MeterTrack>
    </Meter>
  );
}

async function Status() {
  const [{ boxes, latest }, events] = await Promise.all([readFleet(), readFleetEvents(20)]);
  if (boxes.length === 0) return <p>No box has checked in yet.</p>;
  const failing = boxes.filter((box) => box.failing);
  // Each version some box runs, newest first.
  const versions = [...new Set(boxes.map((box) => box.version))].sort((a, b) =>
    b.localeCompare(a, "en", { numeric: true }),
  );
  return (
    <>
      <section className="vbg-section">
        <div className="vbg-split" data-ratio="equal">
          {latest && (
            <Share
              label={`On the latest release, ${latest}`}
              count={boxes.filter((box) => !box.behind).length}
              of={boxes.length}
            />
          )}
          <Share
            label={`Seen in the last ${STALE_HOURS} hours`}
            count={boxes.filter((box) => !box.stale).length}
            of={boxes.length}
          />
        </div>
        {/* The boxes come most recently seen first. */}
        <p>
          The last check-in arrived in the hour from <time dateTime={boxes[0].last_seen}>{hour(boxes[0].last_seen)}</time>
          .
        </p>
      </section>
      <section className="vbg-section">
        <h2>Versions</h2>
        <div className="vbg-table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Version</th>
                <th scope="col" className="vbg-numeric">
                  Boxes
                </th>
              </tr>
            </thead>
            <tbody>
              {versions.map((version) => (
                <tr key={version}>
                  <th scope="row">{version}</th>
                  <td className="vbg-numeric">{boxes.filter((box) => box.version === version).length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      <section className="vbg-section">
        <h2>Failing</h2>
        {failing.length === 0 ? (
          <p>Every box&apos;s last update went through.</p>
        ) : (
          <div className="vbg-table-wrap">
            <table>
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
                    <td>{box.last_result}</td>
                    <td className="vbg-numeric">
                      <time dateTime={box.last_seen}>{box.age} h ago</time>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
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
    <Frame current="/status">
      <Status />
    </Frame>
  );
}
