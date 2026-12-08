import { formatHour, formatRelativeAge, percent, STALE_HOURS, type FleetSummary } from "@/app/fleet";
import { StatItem, StatStrip } from "@/components/stat-strip";

export const STATUS_SUMMARY_LABELS = [`Checking in (< ${STALE_HOURS}h)`, "On latest release", "Last check-in"] as const;

// Three figures answering the Status page's core questions: are boxes checking
// in on schedule, how many are on the latest release, and when was the last ping.
export function StatusSummary({ summary }: { summary: FleetSummary }) {
  const [checkingIn, onLatest, lastCheckin] = STATUS_SUMMARY_LABELS;
  const { total, ok, fresh, stale, latest, lastSeen, lastAge } = summary;

  return (
    <StatStrip columns={3} aria-label="Fleet status summary">
      <StatItem
        label={checkingIn}
        value={percent(fresh, total)}
        detail={
          total === 0
            ? "No boxes yet"
            : `${fresh} of ${total}${stale > 0 ? ` · ${stale} stale` : ""}`
        }
      />
      <StatItem
        label={onLatest}
        value={latest ? percent(ok, total) : "Unknown"}
        detail={
          total === 0 ? (
            "No boxes yet"
          ) : latest ? (
            <>
              <span>
                {ok} of {total}
              </span>
              <span>
                on <span className="font-mono text-xs">{latest}</span>
              </span>
            </>
          ) : (
            "Target release unknown"
          )
        }
      />
      <StatItem
        label={lastCheckin}
        value={lastAge === null ? "None yet" : formatRelativeAge(lastAge)}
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
