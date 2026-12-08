import { duration, formatDay, formatHour, formatRelativeAge, resultMark, type FleetBox } from "@/app/fleet";
import { Signal } from "@/components/signal";
import { StatItem, StatStrip } from "@/components/stat-strip";
import { StatusIndicator } from "@/components/status-indicator";

const Hour = ({ at }: { at: string }) => (
  <time dateTime={at} className="font-mono text-xs">
    {formatHour(at)}
  </time>
);

// What the box runs against the target release. Only the release itself is
// marked latest: a box can run a newer one after a release is pulled.
function VersionDetail({ box, latest }: { box: FleetBox; latest: string | null }) {
  if (latest === null) return <span>Target release unknown</span>;
  if (box.version === latest) return <Signal status="ok">Latest release</Signal>;
  if (box.behind)
    return (
      <StatusIndicator status="behind">
        Behind <span className="font-mono text-xs">{latest}</span>
      </StatusIndicator>
    );
  return (
    <span>
      Target <span className="font-mono text-xs">{latest}</span>
    </span>
  );
}

// The box's primary facts on one strip. Every cell keeps a detail line so
// loaded height matches BoxPageSkeleton to the pixel (0.000 CLS).
export function BoxFacts({ box, latest }: { box: FleetBox; latest: string | null }) {
  return (
    <StatStrip columns={5} aria-label="Box facts">
      <StatItem size="md" mono label="Version" value={box.version} detail={<VersionDetail box={box} latest={latest} />} />
      <StatItem
        size="md"
        label="Last seen"
        value={formatRelativeAge(box.age)}
        detail={
          <>
            {box.stale && <StatusIndicator status="stale" />}
            <Hour at={box.last_seen} />
          </>
        }
      />
      <StatItem size="md" label="First seen" value={formatDay(box.first_seen)} detail={<Hour at={box.first_seen} />} />
      <StatItem size="md" label="Uptime" value={duration(box.uptime_s)} detail="As of last check-in" />
      <StatItem
        size="md"
        label="Last update"
        value={
          box.last_result ? (
            <Signal status={resultMark(box.last_result)}>{box.last_result}</Signal>
          ) : (
            <Signal status="stale" muted>
              None yet
            </Signal>
          )
        }
        detail={box.last_result ? (box.failing ? "Needs attention" : "Reported on check-in") : "No update reported yet"}
      />
    </StatStrip>
  );
}
