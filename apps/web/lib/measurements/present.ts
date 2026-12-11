import type { BoxViewData, ReachabilityStretch, ScanRecord } from "./model.ts";

export interface SpeedSummary {
  passedCount: number;
  failedCount: number;
  medianDownload: number | null;
  minDownload: number | null;
  maxDownload: number | null;
  medianUpload: number | null;
  medianLatency: number | null;
}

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
  const latencies: number[] = [];

  for (const s of scans) {
    if (s.passed) {
      passedCount += 1;
      if (s.download_throughput !== null) downloads.push(s.download_throughput);
      if (s.upload_throughput !== null) uploads.push(s.upload_throughput);
      if (s.download_latency !== null) latencies.push(s.download_latency);
    } else {
      failedCount += 1;
    }
  }

  return {
    passedCount,
    failedCount,
    medianDownload: median(downloads),
    minDownload: downloads.length > 0 ? Math.min(...downloads) : null,
    maxDownload: downloads.length > 0 ? Math.max(...downloads) : null,
    medianUpload: median(uploads),
    medianLatency: median(latencies),
  };
}

export function outageStretches(
  stretches: ReachabilityStretch[],
): ReachabilityStretch[] {
  return stretches.filter((s) => s.state !== "online");
}

export function formatDurationSeconds(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const mins = Math.round(s / 60);
  if (mins < 60) return `${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${hrs} hr` : `${hrs} hr ${rem} min`;
}

/**
 * Escapes a CSV cell and neutralizes spreadsheet formula prefixes (=, +, -, @)
 * so downloaded proof files open safely in Excel and Google Sheets.
 */
export function csvCell(value: string | number | boolean | null): string {
  if (value === null) return "";
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\n\r]/.test(s)) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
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
      "error",
    ].join(","),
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
        s.error,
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
        null,
      ]
        .map(csvCell)
        .join(","),
    );
  }

  return `${rows.join("\r\n")}\r\n`;
}
