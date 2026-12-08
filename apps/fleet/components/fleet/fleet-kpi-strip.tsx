import { duration, formatRelativeAge, plural, STALE_HOURS, type FleetBox, type FleetSummary } from "@/app/fleet";
import { StatItem, StatStrip } from "@/components/stat-strip";
import { medianUptime, percent, pings24h } from "./format";

// Where "Attention needed" takes you: the most pressing filter that has
// boxes in it, or nowhere when nothing needs attention.
function triage({ failing, behind, stale }: FleetSummary) {
  if (failing > 0) return "/?show=failing";
  if (behind > 0) return "/?show=behind";
  if (stale > 0) return "/?show=stale";
  return undefined;
}

// Four equal figures about the fleet on one surface. Every figure is a count
// from the store; a zero is shown as zero, with words that say why.
export function FleetKpiStrip({ boxes, summary }: { boxes: FleetBox[]; summary: FleetSummary }) {
  const { total, fresh, stale, ok, behind, failing, healthIssues, attention, latest, reporting, lastAge } = summary;
  const uptime = medianUptime(boxes);

  const adoption =
    total === 0
      ? { value: "0", detail: latest ? `No boxes to run ${latest} yet` : "No boxes yet" }
      : latest === null
        ? { value: "Unknown", detail: "GitHub did not report a release" }
        : { value: percent(ok, total), detail: `${ok} of ${total} on ${latest}` };

  const reasons = [
    failing > 0 && `${failing} failing`,
    healthIssues > 0 && `${healthIssues} unhealthy`,
    behind > 0 && `${behind} behind`,
    stale > 0 && `${stale} stale`,
  ].filter(Boolean);

  return (
    <StatStrip columns={4} aria-label="Fleet summary">
      <StatItem
        label="Total boxes"
        value={total}
        detail={total === 0 ? "None approved yet" : `${fresh} seen in ${STALE_HOURS} h · ${stale} stale`}
      />
      <StatItem label="Release adoption" value={adoption.value} detail={adoption.detail} />
      <StatItem
        label="Attention needed"
        value={attention}
        href={triage(summary)}
        detail={total === 0 ? "Nothing to check" : reasons.length > 0 ? reasons.join(" · ") : "All boxes healthy and current"}
      />
      <StatItem
        label="24h pings and uptime"
        value={pings24h(boxes)}
        detail={
          reporting === 0
            ? total === 0
              ? "No health reports yet"
              : `No health reports · last check-in ${formatRelativeAge(lastAge ?? 0).toLowerCase()}`
            : `${reporting} of ${plural(total, "box", "boxes")} reporting · median uptime ${duration(uptime ?? 0)}`
        }
      />
    </StatStrip>
  );
}
