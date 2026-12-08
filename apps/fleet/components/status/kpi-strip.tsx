import { formatHour, formatRelativeAge, STALE_HOURS, type FleetSummary } from "@/app/fleet";
import { StatItem, StatStrip } from "@/components/stat-strip";
import { percent } from "./format";

// The fleet in four figures, on the same strip as the fleet page. "Boxes with
// issues" counts each box once, however many issues it has, so it agrees
// with the fleet page. Every figure is honest for an empty fleet.
export function KpiStrip({ summary }: { summary: FleetSummary }) {
  const { total, ok, fresh, stale, failing, healthIssues, issueBoxes, latest, lastSeen, lastAge } = summary;
  const issueParts = [failing > 0 && `${failing} failing`, healthIssues > 0 && `${healthIssues} unhealthy`].filter(Boolean);
  return (
    <StatStrip columns={4} aria-label="Fleet status summary">
      <StatItem
        label="Up to date"
        value={latest === null ? "Unknown" : percent(ok, total)}
        detail={
          latest === null ? (
            "Target release unknown"
          ) : (
            <>
              <span>
                {ok} of {total}
              </span>
              <span>
                on <span className="font-mono text-xs">{latest}</span>
              </span>
            </>
          )
        }
      />
      <StatItem
        label={`Reporting (< ${STALE_HOURS}h)`}
        value={percent(fresh, total)}
        detail={`${fresh} of ${total}${stale > 0 ? ` · ${stale} stale` : ""}`}
      />
      <StatItem
        label="Boxes with issues"
        value={issueBoxes}
        href={failing > 0 ? "/?show=failing" : undefined}
        detail={
          total === 0 ? "Nothing to check" : issueParts.length > 0 ? issueParts.join(" · ") : "None failing or unhealthy"
        }
      />
      <StatItem
        label="Last check-in"
        value={lastAge === null ? "No check-ins" : formatRelativeAge(lastAge)}
        detail={
          lastSeen ? (
            <time dateTime={lastSeen} className="font-mono text-xs">
              {formatHour(lastSeen)}
            </time>
          ) : (
            "Boxes check in hourly"
          )
        }
      />
    </StatStrip>
  );
}
