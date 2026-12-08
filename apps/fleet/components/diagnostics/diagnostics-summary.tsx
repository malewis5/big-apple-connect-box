import { formatDay, formatHour, hasBoxIssue, hasHealthIssue, plural, type FleetBox } from "@/app/fleet";
import { DIAG_KEPT_DAYS, type DiagnosticGroup } from "@/app/model";
import { Signal } from "@/components/signal";
import { StatItem, StatStrip } from "@/components/stat-strip";

// The strip's labels, shared with its skeleton.
export const SUMMARY_LABELS = ["Boxes with issues", "Fault groups", "Total occurrences", "Last fault"] as const;

// Diagnostics headline figures. Every item always renders a single-line value
// and detail so height matches StatStripSkeleton with 0.000 CLS.
export function DiagnosticsSummary({ groups, boxes }: { groups: DiagnosticGroup[]; boxes: FleetBox[] }) {
  const [issuesLabel, groupsLabel, occurrencesLabel, lastLabel] = SUMMARY_LABELS;
  const failing = boxes.filter((box) => box.failing).length;
  const unhealthy = boxes.filter(hasHealthIssue).length;
  const issueBoxes = boxes.filter(hasBoxIssue).length;
  const issueParts = [failing > 0 && `${failing} failing`, unhealthy > 0 && `${unhealthy} unhealthy`].filter(Boolean);

  const count = groups.reduce((sum, group) => sum + group.count, 0);
  const affected = new Set(groups.flatMap((group) => group.boxes)).size;
  const panics = groups.filter((group) => group.code === "runtime.panic").reduce((sum, group) => sum + group.count, 0);
  const newest = groups.reduce<string | null>((at, group) => (at === null || group.last_seen > at ? group.last_seen : at), null);

  return (
    <StatStrip columns={4} aria-label="Diagnostics summary">
      <StatItem
        label={issuesLabel}
        value={issueBoxes}
        detail={
          boxes.length === 0
            ? "No boxes yet"
            : issueParts.length > 0
              ? issueParts.join(" · ")
              : "No update or health issues"
        }
      />
      <StatItem
        label={groupsLabel}
        value={groups.length}
        detail={affected > 0 ? `${plural(affected, "box", "boxes")} in ${DIAG_KEPT_DAYS} d` : `Last ${DIAG_KEPT_DAYS} days`}
      />
      <StatItem
        label={occurrencesLabel}
        value={count}
        detail={panics > 0 ? <Signal status="error">{plural(panics, "panic")}</Signal> : "No panics"}
      />
      <StatItem
        label={lastLabel}
        value={newest ? formatDay(newest) : "Never"}
        detail={
          newest ? (
            <time dateTime={newest} className="font-mono text-xs">
              {formatHour(newest)}
            </time>
          ) : (
            "Boxes report hourly"
          )
        }
      />
    </StatStrip>
  );
}
