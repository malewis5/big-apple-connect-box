import { Suspense } from "react";
import { BoxIssuesCard } from "@/components/diagnostics/box-issues-card";
import { DiagnosticsCard } from "@/components/diagnostics/diagnostics-card";
import { DiagnosticsSkeleton } from "@/components/diagnostics/diagnostics-skeleton";
import { DiagnosticsSummary } from "@/components/diagnostics/diagnostics-summary";
import { readFleet } from "../fleet";
import { Frame } from "../frame";
import { requireOperator } from "../../lib/session.ts";
import { readFleetDiagnostics } from "../store";

export const metadata = { title: "Diagnostics | Big Apple Connect Box" };

// Reported faults alongside boxes with active update or health issues.
// Session is verified before any store read.
async function Diagnostics() {
  await requireOperator();
  const [groups, { boxes }] = await Promise.all([readFleetDiagnostics(), readFleet()]);
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <DiagnosticsSummary groups={groups} boxes={boxes} />
      <DiagnosticsCard groups={groups} />
      <BoxIssuesCard boxes={boxes} />
    </div>
  );
}

// The frame, summary labels, card headings, and table headers ship in the
// prerendered shell; dynamic data streams into shape-matched skeletons.
export default function Page() {
  return (
    <Frame
      title="Diagnostics"
      activeNav="diagnostics"
      description="Reported faults, failing updates, and box health errors."
      manageSuspense
    >
      <Suspense fallback={<DiagnosticsSkeleton />}>
        <Diagnostics />
      </Suspense>
    </Frame>
  );
}
