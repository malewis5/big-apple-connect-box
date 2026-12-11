"use client";

import { useMemo, useState } from "react";
import type { BoxViewData, RoundState } from "@/lib/measurements/model";
import {
  buildProofCsv,
  formatDurationSeconds,
  outageStretches,
  summarizeSpeeds,
} from "@/lib/measurements/present";
import type { Content } from "../../content";

const WINDOW_OPTIONS = [7, 14, 30] as const;

function formatTimestamp(iso: string | null, fallback: string): string {
  if (!iso) return fallback;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return fallback;
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
  }).format(d);
}

function formatWhole(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "—";
  return String(Math.round(n));
}

function outageInfo(
  state: RoundState,
  labels: Content["boxPage"]["outages"],
): { title: string; dotClass: string } {
  switch (state) {
    case "isp_outage":
      return { title: labels.ispOutage, dotClass: "bg-red-500" };
    case "dns_outage":
      return { title: labels.dnsOutage, dotClass: "bg-amber-500" };
    case "router_unreachable":
      return { title: labels.routerUnreachable, dotClass: "bg-zinc-400" };
    default:
      return { title: labels.pingError, dotClass: "bg-zinc-300" };
  }
}

export default function MeasurementsPanel({
  token,
  initial,
  labels,
}: {
  token: string;
  initial: BoxViewData;
  labels: Content["boxPage"];
}) {
  const [data, setData] = useState<BoxViewData>(initial);
  const [days, setDays] = useState<number>(initial.window_days);
  const [loadingWindow, setLoadingWindow] = useState(false);

  const speedSummary = useMemo(() => summarizeSpeeds(data.scans), [data.scans]);
  const outages = useMemo(
    () => outageStretches(data.reachability.stretches),
    [data.reachability.stretches],
  );
  const totalOutageSeconds = useMemo(
    () => outages.reduce((sum, st) => sum + st.duration_seconds, 0),
    [outages],
  );

  const handleWindowChange = async (nextDays: number) => {
    setDays(nextDays);
    setLoadingWindow(true);
    try {
      const res = await fetch(
        `/api/v1/boxes/${encodeURIComponent(token)}?days=${nextDays}`,
        { cache: "no-store" },
      );
      if (res.ok) {
        setData((await res.json()) as BoxViewData);
      }
    } finally {
      setLoadingWindow(false);
    }
  };

  const handleDownloadCsv = () => {
    const csv = buildProofCsv(data);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `big-apple-connect-${data.box_id}-${data.window_days}d.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const windowButtonLabel = (d: number) =>
    d === 7 ? labels.days7 : d === 14 ? labels.days14 : labels.days30;

  return (
    <div
      className={`space-y-8 transition-opacity ${loadingWindow ? "opacity-60" : ""}`}
    >
      {/* 3 scannable numbers */}
      <section className="grid grid-cols-3 gap-3">
        <div className="rounded-2xl border border-zinc-200 p-4 sm:p-5">
          <p className="text-xs font-medium text-zinc-500 sm:text-sm">
            {labels.metrics.download}
          </p>
          <p className="mt-2 text-2xl font-semibold tracking-tight tabular-nums sm:text-3xl">
            {speedSummary.medianDownload !== null ? (
              <>
                {formatWhole(speedSummary.medianDownload)}{" "}
                <span className="text-sm font-normal text-zinc-500">
                  {labels.metrics.mbps}
                </span>
              </>
            ) : (
              labels.metrics.noData
            )}
          </p>
        </div>

        <div className="rounded-2xl border border-zinc-200 p-4 sm:p-5">
          <p className="text-xs font-medium text-zinc-500 sm:text-sm">
            {labels.metrics.upload}
          </p>
          <p className="mt-2 text-2xl font-semibold tracking-tight tabular-nums sm:text-3xl">
            {speedSummary.medianUpload !== null ? (
              <>
                {formatWhole(speedSummary.medianUpload)}{" "}
                <span className="text-sm font-normal text-zinc-500">
                  {labels.metrics.mbps}
                </span>
              </>
            ) : (
              labels.metrics.noData
            )}
          </p>
        </div>

        <div className="rounded-2xl border border-zinc-200 p-4 sm:p-5">
          <p className="text-xs font-medium text-zinc-500 sm:text-sm">
            {labels.metrics.outages}
          </p>
          <p className="mt-2 text-2xl font-semibold tracking-tight tabular-nums sm:text-3xl">
            {outages.length === 0
              ? labels.metrics.noOutages
              : formatDurationSeconds(totalOutageSeconds)}
          </p>
        </div>
      </section>

      {/* Time range + save proof */}
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <div
          role="group"
          aria-label={labels.windowLabel}
          className="inline-flex rounded-full bg-zinc-100 p-1"
        >
          {WINDOW_OPTIONS.map((option) => {
            const active = days === option;
            return (
              <button
                key={option}
                type="button"
                onClick={() => void handleWindowChange(option)}
                aria-pressed={active}
                className={`min-h-9 rounded-full px-3.5 text-sm font-medium transition ${
                  active
                    ? "bg-zinc-900 text-white"
                    : "text-zinc-600 hover:text-zinc-900"
                }`}
              >
                {windowButtonLabel(option)}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleDownloadCsv}
            className="inline-flex min-h-10 items-center rounded-full bg-zinc-900 px-4 py-1.5 text-sm font-medium text-white transition hover:bg-zinc-700"
          >
            {labels.actions.downloadCsv}
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex min-h-10 items-center rounded-full border border-zinc-300 bg-white px-4 py-1.5 text-sm font-medium text-zinc-900 transition hover:bg-zinc-50"
          >
            {labels.actions.print}
          </button>
        </div>
      </div>

      {/* Outages */}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold tracking-tight">
          {labels.outages.title}
        </h2>

        {outages.length === 0 ? (
          <p className="text-sm text-zinc-500">{labels.outages.empty}</p>
        ) : (
          <ul className="divide-y divide-zinc-200 rounded-2xl border border-zinc-200">
            {outages.map((st, idx) => {
              const info = outageInfo(st.state, labels.outages);
              return (
                <li
                  key={`${st.boot_id}-${st.started_at ?? idx}-${st.state}`}
                  className="flex items-center justify-between gap-4 px-4 py-3.5"
                >
                  <div className="flex items-center gap-3">
                    <span
                      className={`size-2 shrink-0 rounded-full ${info.dotClass}`}
                      aria-hidden="true"
                    />
                    <span className="text-sm font-medium text-zinc-900">
                      {info.title}
                    </span>
                  </div>
                  <div className="text-right text-sm tabular-nums">
                    <span className="font-medium text-zinc-900">
                      {formatDurationSeconds(st.duration_seconds)}
                    </span>
                    <span className="ml-2 text-zinc-500">
                      {formatTimestamp(
                        st.started_at,
                        labels.outages.unsyncedTime,
                      )}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Collapsible speed test list */}
      {data.scans.length > 0 ? (
        <details className="group rounded-2xl border border-zinc-200">
          <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3.5 text-sm font-medium text-zinc-900">
            <span>
              {labels.scans.toggle} ({data.scans.length})
            </span>
            <span
              className="text-zinc-400 transition group-open:rotate-180"
              aria-hidden="true"
            >
              ▾
            </span>
          </summary>
          <div className="overflow-x-auto border-t border-zinc-200">
            <table className="w-full text-left text-sm">
              <thead className="bg-zinc-50 text-xs font-medium text-zinc-500">
                <tr>
                  <th className="px-4 py-2.5">{labels.scans.when}</th>
                  <th className="px-4 py-2.5">{labels.scans.download}</th>
                  <th className="px-4 py-2.5">{labels.scans.upload}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 tabular-nums">
                {data.scans.map((scan) => (
                  <tr key={scan.started_at}>
                    <td className="px-4 py-2.5 whitespace-nowrap text-zinc-600">
                      {formatTimestamp(scan.started_at, "—")}
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap font-medium text-zinc-900">
                      {scan.passed ? (
                        `${formatWhole(scan.download_throughput)} ${labels.metrics.mbps}`
                      ) : (
                        <span className="text-red-600">
                          {labels.scans.failed}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap text-zinc-600">
                      {scan.passed
                        ? `${formatWhole(scan.upload_throughput)} ${labels.metrics.mbps}`
                        : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
    </div>
  );
}
