import {
  Timeline,
  TimelineConnector,
  TimelineDescription,
  TimelineItem,
  TimelineMarker,
  TimelineTime,
  TimelineTitle,
} from "@ui-sdk/react/timeline";
import Link from "next/link";
import { failed } from "./fleet";
import { type Drawn, Mark } from "./mark";
import type { BoxEvent } from "./store";

// "2026-12-07T05:00:00Z" as "7 Dec 2026, 05:00 UTC". Only the hour is kept.
export const hour = (at: string) =>
  new Date(at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";

// An event's mark is its kind's, but a new result gets a cross or a tick.
const drawn = ({ type, to }: BoxEvent) => (type === "result" ? (failed(to ?? "") ? "failing" : "ok") : type) as Drawn;

// Events as a timeline, in the order given: each one's mark, its kind, what
// changed and the hour. One from the fleet's list links to its box.
export function Events({ label, events }: { label: string; events: BoxEvent[] }) {
  if (events.length === 0)
    return (
      <p>
        <Mark of="stale">No events</Mark>
      </p>
    );
  return (
    <Timeline aria-label={label}>
      {events.map((event, place) => (
        <TimelineItem key={place}>
          <TimelineMarker>
            <Mark of={drawn(event)} />
          </TimelineMarker>
          <TimelineConnector />
          <TimelineTitle>
            {event.type[0].toUpperCase() + event.type.slice(1)}
            {event.from !== undefined && ` ${event.from || "none"} → ${event.to || "none"}`}
          </TimelineTitle>
          <TimelineTime dateTime={event.at}>{hour(event.at)}</TimelineTime>
          {event.box && (
            <TimelineDescription>
              <Link href={`/box/${event.box}`}>{event.box.slice(0, 8)}</Link>
            </TimelineDescription>
          )}
        </TimelineItem>
      ))}
    </Timeline>
  );
}
