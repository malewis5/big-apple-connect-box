import { STALE_HOURS } from "@/app/fleet";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

// How a box comes into the fleet, as the server does it, one line each.
const STEPS = [
  { title: "Signed check-in", caption: "A box signs every hourly check-in with its own Ed25519 key." },
  { title: "Operator approval", caption: "A new key waits in Pending admissions until an operator approves it." },
  { title: "Hourly telemetry", caption: `Approved boxes report version and health; silent ${STALE_HOURS} h means stale.` },
];

// What the overview shows while no approved box has checked in: one
// headline, one sentence, and the three steps in a row. There is nothing to
// press here; boxes add themselves by checking in.
export function FleetEmptyState() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Waiting for boxes to check in</CardTitle>
        <CardDescription>A box appears here once its first signed check-in is approved.</CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="grid divide-y divide-border border-t border-border sm:grid-cols-3 sm:divide-x sm:divide-y-0">
          {STEPS.map((step, place) => (
            <li key={step.title} className="flex min-w-0 flex-col gap-1 py-4 sm:px-5 sm:first:pl-0 sm:last:pr-0">
              <p className="flex items-baseline gap-2 text-sm font-medium text-foreground">
                <span className="text-muted-foreground tabular-nums">{place + 1}</span>
                {step.title}
              </p>
              <p className="text-[13px] leading-5 text-muted-foreground">{step.caption}</p>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}
