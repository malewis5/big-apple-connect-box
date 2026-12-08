import type { BoxEvent } from "@/app/model";
import { EventsTimeline } from "@/components/events-timeline";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea, ScrollAreaContent, ScrollAreaScrollbar, ScrollAreaViewport } from "@/components/ui/scroll-area";

// The box's whole kept history, up to 100 events, scrolling in its own area.
export function BoxEvents({ events }: { events: BoxEvent[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Event history</CardTitle>
        <CardDescription>Version changes, update results and restarts, newest first.</CardDescription>
        <CardAction className="text-[13px] text-muted-foreground tabular-nums">
          {events.length === 1 ? "1 event" : `${events.length} events`}
        </CardAction>
      </CardHeader>
      <CardContent>
        {events.length === 0 ? (
          <p className="text-sm text-muted-foreground">No events recorded for this box yet.</p>
        ) : (
          <ScrollArea className="max-h-[28rem]">
            <ScrollAreaViewport role="region" aria-label="Box event history" className="pr-3">
              <ScrollAreaContent>
                <EventsTimeline label="This box's events, newest first" events={events} />
              </ScrollAreaContent>
            </ScrollAreaViewport>
            <ScrollAreaScrollbar />
          </ScrollArea>
        )}
      </CardContent>
    </Card>
  );
}
