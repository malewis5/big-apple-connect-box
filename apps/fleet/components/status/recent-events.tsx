import { plural } from "@/app/fleet";
import type { BoxEvent } from "@/app/model";
import { EventsTimeline } from "@/components/events-timeline";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea, ScrollAreaContent, ScrollAreaScrollbar, ScrollAreaViewport } from "@/components/ui/scroll-area";

// The fleet's newest events, scrolling inside their own area.
export function RecentEvents({ events }: { events: BoxEvent[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Recent fleet events</CardTitle>
        <CardDescription>Newest state changes across approved boxes.</CardDescription>
        {events.length > 0 && (
          <CardAction className="text-[13px] text-muted-foreground tabular-nums">{plural(events.length, "event")}</CardAction>
        )}
      </CardHeader>
      <CardContent>
        {events.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No fleet events yet. Version changes, update results and restarts appear here as boxes check in.
          </p>
        ) : (
          <ScrollArea className="max-h-[28rem]">
            <ScrollAreaViewport role="region" aria-label="Recent fleet events" className="pr-3">
              <ScrollAreaContent>
                <EventsTimeline label="The fleet's newest events" events={events} />
              </ScrollAreaContent>
            </ScrollAreaViewport>
            <ScrollAreaScrollbar />
          </ScrollArea>
        )}
      </CardContent>
    </Card>
  );
}
