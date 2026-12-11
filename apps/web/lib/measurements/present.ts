import type { BoxViewData, ReachabilityStretch, ScanRecord } from "./model.ts";

export interface SpeedSummary {
  passedCount: number;
  failedCount: number;
  medianDownload: number | null;
  medianUpload: number | null;
}

export interface DurationUnits {
  sec: string;
  min: string;
  hr: string;
}

const DEFAULT_UNITS: DurationUnits = { sec: "s", min: "min", hr: "hr" };

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarizeSpeeds(scans: ScanRecord[]): SpeedSummary {
  let passedCount = 0;
  let failedCount = 0;
  const downloads: number[] = [];
  const uploads: number[] = [];

  for (const s of scans) {
    if (s.passed) {
      passedCount += 1;
      if (s.download_throughput !== null) downloads.push(s.download_throughput);
      if (s.upload_throughput !== null) uploads.push(s.upload_throughput);
    } else {
      failedCount += 1;
    }
  }

  return {
    passedCount,
    failedCount,
    medianDownload: median(downloads),
    medianUpload: median(uploads),
  };
}

export function outageStretches(
  stretches: ReachabilityStretch[],
): ReachabilityStretch[] {
  return stretches.filter((s) => s.state !== "online");
}

/** Provider-side outage stretches (ISP or DNS, excluding local cable/skipped checks). */
export function providerOutageSeconds(
  stretches: ReachabilityStretch[],
): number {
  return stretches.reduce(
    (sum, s) =>
      s.state === "isp_outage" || s.state === "dns_outage"
        ? sum + s.duration_seconds
        : sum,
    0,
  );
}

export function formatDurationSeconds(
  seconds: number,
  units: DurationUnits = DEFAULT_UNITS,
): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}${units.sec}`;
  const mins = Math.round(s / 60);
  if (mins < 60) return `${mins} ${units.min}`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hrs} ${units.hr}` : `${hrs} ${units.hr} ${rem} ${units.min}`;
}

/**
 * Quotes every CSV cell and neutralizes spreadsheet formula prefixes on strings
 * (=, +, -, @, tab, CR) so downloaded proof files open safely across all Excel
 * and Google Sheets locales (including semicolon-delimited locales).
 */
export function csvCell(value: string | number | boolean | null): string {
  if (value === null) return '""';
  let s = String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  return `"${s.replaceAll('"', '""')}"`;
}

export function buildProofCsv(data: BoxViewData): string {
  const rows: string[] = [];

  rows.push(
    [
      "record_type",
      "box_id",
      "development",
      "isp",
      "started_at",
      "ended_at",
      "status_or_state",
      "download_mbps",
      "upload_mbps",
      "latency_ms",
      "retransmission_pct",
      "duration_seconds",
      "rounds",
      "link_type",
      "link_speed_mbps",
    ]
      .map(csvCell)
      .join(","),
  );

  for (const s of data.scans) {
    rows.push(
      [
        "speed_test",
        data.box_id,
        data.development,
        data.isp,
        s.started_at,
        s.completed_at,
        s.passed ? "passed" : "failed",
        s.download_throughput !== null ? s.download_throughput.toFixed(2) : null,
        s.upload_throughput !== null ? s.upload_throughput.toFixed(2) : null,
        s.download_latency !== null ? s.download_latency.toFixed(2) : null,
        s.download_retransmission !== null
          ? s.download_retransmission.toFixed(2)
          : null,
        null,
        null,
        s.link_type,
        s.link_speed_mbps,
      ]
        .map(csvCell)
        .join(","),
    );
  }

  for (const st of outageStretches(data.reachability.stretches)) {
    rows.push(
      [
        "outage",
        data.box_id,
        data.development,
        data.isp,
        st.started_at,
        st.ended_at,
        st.state,
        null,
        null,
        null,
        null,
        st.duration_seconds,
        st.rounds,
        null,
        null,
      ]
        .map(csvCell)
        .join(","),
    );
  }

  return `${rows.join("\r\n")}\r\n`;
}
