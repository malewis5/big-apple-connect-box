import { ArrowRight } from "lucide-react";
import Link from "next/link";
import { formatHour, resultMark } from "@/app/fleet";
import type { BoxEvent } from "@/app/model";
import { isStatus, type Status, StatusShape } from "@/components/status-indicator";
import {
  Timeline,
  TimelineConnector,
  TimelineDescription,
  TimelineItem,
  TimelineMarker,
  TimelineTime,
  TimelineTitle,
} from "@/components/ui/timeline";
import { cn } from "@/lib/utils";

// What each kind of event is called. Anything else is shown as it was stored.
const TITLES: Record<string, string> = {
  "first seen": "First seen",
  version: "Version changed",
  result: "Update result",
  restarted: "Restarted",
};

const titleOf = (type: string) => TITLES[type] ?? type.charAt(0).toUpperCase() + type.slice(1);

// An event's shape is its kind's, but a new update result gets that result's.
const statusOf = ({ type, to }: BoxEvent): Status =>
  type === "result" ? resultMark(to ?? "") : isStatus(type) ? type : "version";

// One side of a change: a version tag in mono, a result as a word, "none"
// when the box had nothing to say.
function Side({ value, mono }: { value: string | undefined; mono: boolean }) {
  return value ? (
    <span className={cn("text-foreground", mono && "font-mono text-[13px]")}>{value}</span>
  ) : (
    <span className="text-muted-foreground">none</span>
  );
}

// "v0.1.8 -> v0.1.9", with an arrow a screen reader reads as "to".
function Transition({ event }: { event: BoxEvent }) {
  const mono = event.type === "version";
  return (
    <span className="inline-flex min-w-0 flex-wrap items-baseline gap-x-1.5">
      <Side value={event.from} mono={mono} />
      <ArrowRight className="size-3 shrink-0 self-center text-muted-foreground" aria-hidden="true" />
      <span className="sr-only">to</span>
      <Side value={event.to} mono={mono} />
    </span>
  );
}

export type EventsTimelineProps = {
  // The timeline's name for screen readers.
  label: string;
  events: BoxEvent[];
  // Shown in place of the timeline when there are no events.
  empty?: React.ReactNode;
  className?: string;
};

// Events as a timeline, in the order given: each one's shape, its kind, what
// changed and the UTC hour. An event from the fleet's list links to its box.
export function EventsTimeline({ label, events, empty = "No events recorded yet.", className }: EventsTimelineProps) {
  if (events.length === 0) return <p className={cn("text-sm text-muted-foreground", className)}>{empty}</p>;
  return (
    <Timeline aria-label={label} className={className}>
      {events.map((event, place) => (
        <TimelineItem key={`${event.at}-${event.box ?? ""}-${event.type}-${place}`}>
          <TimelineMarker>
            <StatusShape status={statusOf(event)} />
          </TimelineMarker>
          <TimelineConnector />
          <TimelineTitle className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="font-medium">{titleOf(event.type)}</span>
            {event.from !== undefined && <Transition event={event} />}
          </TimelineTitle>
          <TimelineTime dateTime={event.at}>{formatHour(event.at)}</TimelineTime>
          {event.box && (
            <TimelineDescription>
              <Link
                href={`/box/${event.box}`}
                className="font-mono text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              >
                {event.box.slice(0, 8)}
              </Link>
            </TimelineDescription>
          )}
        </TimelineItem>
      ))}
    </Timeline>
  );
}
