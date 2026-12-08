import { formatDay } from "@/app/fleet";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

// A box checks in once an hour, so a full day is 24.
const MAX_PER_DAY = 24;

type Day = { date: string; count: number };

function Summary({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="text-[13px] text-muted-foreground">{label}</dt>
      <dd className="text-base font-medium text-foreground tabular-nums">{children}</dd>
    </div>
  );
}

// A day's check-ins in words, for its bar's tooltip.
const tip = ({ date, count }: Day) => `${formatDay(date)}: ${count} check-in${count === 1 ? "" : "s"}`;

// The last 30 days of check-ins: totals, then a square bar per UTC day on a
// 0 to 24 scale with dashed lines at 24 and 12. Each bar is a button whose
// tooltip names its day and count, so touch and keyboard can read it too.
export function CheckinActivity({ days }: { days: Day[] }) {
  const total = days.reduce((sum, { count }) => sum + count, 0);
  const active = days.filter(({ count }) => count > 0).length;
  const average = active === 0 ? 0 : Math.round((total / active) * 10) / 10;
  const first = days[0];
  const middle = days[Math.floor((days.length - 1) / 2)];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{days.length}-day check-in activity</CardTitle>
        <CardDescription>Check-ins per UTC day. A box checks in hourly, so a full day is 24.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <dl className="grid min-w-0 grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4">
          <Summary label={`Check-ins (${days.length}d)`}>{total}</Summary>
          <Summary label="Active days">
            {active} <span className="font-normal text-muted-foreground">of {days.length}</span>
          </Summary>
          <Summary label="Avg / active day">{average}</Summary>
          <Summary label="Max expected">{MAX_PER_DAY}/day</Summary>
        </dl>
        {days.length > 0 && (
          <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2">
            <div className="relative h-40 w-5 text-right text-xs text-muted-foreground tabular-nums" aria-hidden="true">
              <span className="absolute top-0 right-0 -translate-y-1/2 leading-none">24</span>
              <span className="absolute top-1/2 right-0 -translate-y-1/2 leading-none">12</span>
              <span className="absolute right-0 bottom-0 translate-y-1/2 leading-none">0</span>
            </div>
            <div className="relative h-40 min-w-0 border-b border-border">
              <div className="absolute inset-x-0 top-0 border-t border-dashed border-border-strong" aria-hidden="true" />
              <div className="absolute inset-x-0 top-1/2 border-t border-dashed border-border-strong" aria-hidden="true" />
              <div
                role="group"
                aria-label={`Check-ins per day, last ${days.length} days`}
                className="absolute inset-0 flex items-stretch gap-px sm:gap-0.5"
              >
                {days.map((day) => (
                  <Tooltip key={day.date} toggleable type="label">
                    <TooltipTrigger className="group/bar flex min-w-0 flex-1 cursor-default items-end rounded-none outline-offset-1 hover:bg-accent">
                      {day.count === 0 ? (
                        // A quiet 2px stub, so an empty day is still a target to point at.
                        <span className="block h-[2px] w-full rounded-none bg-border-strong group-hover/bar:bg-foreground" />
                      ) : (
                        <span
                          className="block w-full rounded-none bg-chart group-hover/bar:bg-foreground"
                          style={{ height: `${(Math.min(day.count, MAX_PER_DAY) / MAX_PER_DAY) * 100}%` }}
                        />
                      )}
                    </TooltipTrigger>
                    <TooltipContent>{tip(day)}</TooltipContent>
                  </Tooltip>
                ))}
              </div>
            </div>
            <div aria-hidden="true" />
            <div
              className="mt-2 grid min-w-0 grid-cols-3 text-xs text-muted-foreground tabular-nums"
              aria-hidden="true"
            >
              <span className="truncate">{formatDay(first.date)}</span>
              <span className="truncate text-center">{formatDay(middle.date)}</span>
              <span className="truncate text-right">Today</span>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
