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
import type { BoxEvent } from "./store";

// "2026-12-07T05:00:00Z" as "7 Dec 2026, 05:00 UTC". Only the hour is kept.
export const hour = (at: string) =>
  new Date(at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";

// An event in words: "First seen", "Restarted", or what changed.
const words = ({ type, from, to }: BoxEvent) =>
  type === "version"
    ? `Version changed from ${from} to ${to}`
    : type === "result"
      ? `Last result changed from “${from}” to “${to}”`
      : type[0].toUpperCase() + type.slice(1);

// Events as a timeline, in the order given. One from the fleet's list links
// to its box.
export function Events({ label, events }: { label: string; events: BoxEvent[] }) {
  if (events.length === 0) return <p>Nothing has changed yet.</p>;
  return (
    <Timeline aria-label={label}>
      {events.map((event, place) => (
        <TimelineItem key={place}>
          <TimelineMarker />
          <TimelineConnector />
          <TimelineTitle>{words(event)}</TimelineTitle>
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
