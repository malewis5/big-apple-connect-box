import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

const STEPS = [
  { title: "Signed check-in", caption: "A new box signs its first check-in with its Ed25519 key." },
  { title: "Operator approval", caption: "It appears in Pending admissions below until an operator approves it." },
  { title: "Active roster", caption: "Once approved, it joins this roster and reports check-ins and diagnostics." },
];

// Calm, minimal empty state when no approved box is in the fleet yet.
export function FleetEmptyState() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>No approved boxes yet</CardTitle>
        <CardDescription>Boxes appear here once their first signed check-in is approved.</CardDescription>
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
