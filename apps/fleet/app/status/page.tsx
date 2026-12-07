import { Meter, MeterIndicator, MeterLabel, MeterTrack, MeterValue } from "@ui-sdk/react/meter";
import Link from "next/link";
import { Events, hour } from "../events";
import { readFleet, STALE_HOURS } from "../fleet";
import { Frame } from "../frame";
import { Mark } from "../mark";
import { readFleetEvents } from "../store";

export const metadata = { title: "Status | Big Apple Connect Box" };

// A share of the fleet, as a bar with the count beside its name.
function Share({ label, count, of }: { label: string; count: number; of: number }) {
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
          {latest && <Share label="Up to date" count={boxes.filter((box) => !box.behind).length} of={boxes.length} />}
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
        {/* A bar for each version, as long as its share of the fleet. The
            latest release's is the dark one. */}
        <ul className="vbg-bar-list">
          {versions.map((version) => {
            const count = boxes.filter((box) => box.version === version).length;
            return (
              <li className="vbg-bar" key={version} data-role={version === latest ? "primary" : undefined}>
                <span className="vbg-bar-label">
                  {version} {version === latest && <Mark of="ok">latest</Mark>}
                </span>
                <span className="vbg-bar-value">{count}</span>
                <span className="vbg-bar-track">
                  <span className="vbg-bar-fill" style={{ inlineSize: `${(count / boxes.length) * 100}%` }} />
                </span>
              </li>
            );
          })}
        </ul>
      </section>
      <section className="vbg-section">
        <h2>Failing</h2>
        {failing.length === 0 ? (
          <p>
            <Mark of="ok">None failing</Mark>
          </p>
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
                    <td>
                      <Mark of="failing">{box.last_result}</Mark>
                    </td>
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
    <Frame title="Status">
      <Status />
    </Frame>
  );
}
