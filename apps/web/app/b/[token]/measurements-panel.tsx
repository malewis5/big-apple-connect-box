"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BoxViewData, RoundState } from "@/lib/measurements/model";
import {
  buildProofCsv,
  formatDurationSeconds,
  outageStretches,
  providerOutageSeconds,
  summarizeSpeeds,
  type DurationUnits,
} from "@/lib/measurements/present";
import type { Content } from "../../content";

export interface MeasurementsPanelLabels {
  boxIdLabel: string;
  windowLabel: string;
  windowError: string;
  days7: string;
  days14: string;
  days30: string;
  metrics: Content["boxPage"]["metrics"];
  units: DurationUnits;
  actions: Content["boxPage"]["actions"];
  outages: Content["boxPage"]["outages"];
  scans: Content["boxPage"]["scans"];
}

const WINDOW_OPTIONS = [7, 14, 30] as const;

function formatTimestamp(
  iso: string | null,
  fallback: string,
  locale: string,
): string {
  if (!iso) return fallback;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return fallback;
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
  }).format(d);
}

function formatWhole(n: number | null, fallback: string): string {
  if (n === null || !Number.isFinite(n)) return fallback;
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
      return { title: labels.routerUnreachable, dotClass: "bg-zinc-500" };
    default:
      return { title: labels.pingError, dotClass: "bg-zinc-400" };
  }
}

export default function MeasurementsPanel({
  token,
  locale,
  initial,
  labels,
}: {
  token: string;
  locale: string;
  initial: BoxViewData;
  labels: MeasurementsPanelLabels;
}) {
  const [data, setData] = useState<BoxViewData>(initial);
  const [days, setDays] = useState<number>(initial.window_days);
  const [loadingWindow, setLoadingWindow] = useState(false);
  const [windowError, setWindowError] = useState<string | null>(null);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);
  const daysRef = useRef(days);

  useEffect(() => {
    daysRef.current = days;
  }, [days]);

  const fetchWindow = useCallback(
    async (targetDays: number) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++reqSeqRef.current;

      setLoadingWindow(true);
      setWindowError(null);
      try {
        const res = await fetch(
          `/api/v1/boxes/${encodeURIComponent(token)}?days=${targetDays}`,
          { cache: "no-store", signal: controller.signal },
        );
        if (seq !== reqSeqRef.current) return;
        if (!res.ok) {
          setWindowError(labels.windowError);
          return;
        }
        const next = (await res.json()) as BoxViewData;
        if (seq !== reqSeqRef.current) return;
        setData(next);
        setDays(next.window_days);
      } catch (err) {
        if ((err as Error).name !== "AbortError" && seq === reqSeqRef.current) {
          setWindowError(labels.windowError);
        }
      } finally {
        if (seq === reqSeqRef.current) {
          setLoadingWindow(false);
        }
      }
    },
    [token, labels.windowError],
  );

  // Sync client state whenever the server re-renders `initial` (e.g. Refresh).
  useEffect(() => {
    if (daysRef.current === initial.window_days) {
      setData(initial);
      setWindowError(null);
    } else {
      void fetchWindow(daysRef.current);
    }
  }, [initial, fetchWindow]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  // Automatically expand the speed tests table when printing a proof report.
  useEffect(() => {
    const onBeforePrint = () => {
      if (detailsRef.current) detailsRef.current.open = true;
    };
    window.addEventListener("beforeprint", onBeforePrint);
    return () => window.removeEventListener("beforeprint", onBeforePrint);
  }, []);

  const speedSummary = useMemo(() => summarizeSpeeds(data.scans), [data.scans]);
  const outages = useMemo(
    () => outageStretches(data.reachability.stretches),
    [data.reachability.stretches],
  );
  const ispOutageSecs = useMemo(
    () => providerOutageSeconds(data.reachability.stretches),
    [data.reachability.stretches],
  );

  const handleDownloadCsv = () => {
    const csv = `\uFEFF${buildProofCsv(data)}`;
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `big-apple-connect-${data.box_id}-${data.window_days}d.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const windowButtonLabel = (d: number) =>
    d === 7 ? labels.days7 : d === 14 ? labels.days14 : labels.days30;

  const hasReachability = data.reachability.total_rounds > 0;
  const noData = <span className="text-lg font-medium">{labels.metrics.noDataSpoken}</span>;

  return (
    <div
      aria-busy={loadingWindow}
      className={`space-y-8 transition-opacity ${loadingWindow ? "opacity-60" : ""}`}
    >
      {/* Print-only report context */}
      <p className="hidden text-sm text-zinc-600 print:block">
        {labels.boxIdLabel} {data.box_id} · {windowButtonLabel(data.window_days)}
      </p>

      {/* 3 scannable numbers */}
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-2xl border border-zinc-200 p-4 sm:p-5">
          <p className="text-sm font-medium text-zinc-600">
            {labels.metrics.download}
          </p>
          <p className="mt-2 text-3xl font-semibold tracking-tight tabular-nums">
            {speedSummary.medianDownload !== null ? (
              <>
                {formatWhole(speedSummary.medianDownload, labels.metrics.noData)}{" "}
                <span className="text-sm font-normal text-zinc-600">
                  {labels.metrics.mbps}
                </span>
              </>
            ) : noData}
          </p>
        </div>

        <div className="rounded-2xl border border-zinc-200 p-4 sm:p-5">
          <p className="text-sm font-medium text-zinc-600">
            {labels.metrics.upload}
          </p>
          <p className="mt-2 text-3xl font-semibold tracking-tight tabular-nums">
            {speedSummary.medianUpload !== null ? (
              <>
                {formatWhole(speedSummary.medianUpload, labels.metrics.noData)}{" "}
                <span className="text-sm font-normal text-zinc-600">
                  {labels.metrics.mbps}
                </span>
              </>
            ) : noData}
          </p>
        </div>

        <div className="rounded-2xl border border-zinc-200 p-4 sm:p-5">
          <p className="text-sm font-medium text-zinc-600">
            {labels.metrics.outages}
          </p>
          <p className="mt-2 text-3xl font-semibold tracking-tight tabular-nums">
            {!hasReachability ? (
              noData
            ) : ispOutageSecs === 0 ? (
              labels.metrics.noOutages
            ) : (
              formatDurationSeconds(ispOutageSecs, labels.units)
            )}
          </p>
        </div>
        <p className="text-sm leading-relaxed text-zinc-600 sm:col-span-3">
          {labels.metrics.note}
        </p>
      </section>

      {/* Time range and exports */}
      <div className="space-y-4 print:hidden">
        <div>
          <div
            role="group"
            aria-label={labels.windowLabel}
            className="inline-flex max-w-full flex-wrap rounded-3xl bg-zinc-100 p-1"
          >
            {WINDOW_OPTIONS.map((option) => {
              const active = days === option;
              return (
                <button
                  key={option}
                  type="button"
                  onClick={() => void fetchWindow(option)}
                  aria-pressed={active}
                  className={`min-h-11 rounded-full px-4 text-sm font-medium transition ${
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

          {windowError ? (
            <p role="alert" className="mt-2 text-sm font-medium text-red-700">
              {windowError}
            </p>
          ) : null}
        </div>

        <div className="grid gap-4 text-sm leading-relaxed text-zinc-600 sm:grid-cols-2">
          <div className="flex flex-col items-start justify-between gap-2">
            <p id="csv-contents">{labels.actions.csvContents}</p>
            <button
              type="button"
              aria-describedby="csv-contents"
              onClick={handleDownloadCsv}
              className="inline-flex min-h-11 items-center rounded-full bg-zinc-900 px-4 py-1.5 text-sm font-medium text-white transition hover:bg-zinc-700"
            >
              {labels.actions.downloadCsv}
            </button>
          </div>
          <div className="flex flex-col items-start justify-between gap-2">
            <p id="print-warning">{labels.actions.printWarning}</p>
            <button
              type="button"
              aria-describedby="print-warning"
              onClick={() => window.print()}
              className="inline-flex min-h-11 items-center rounded-full border border-zinc-300 bg-white px-4 py-1.5 text-sm font-medium text-zinc-900 transition hover:bg-zinc-50"
            >
              {labels.actions.print}
            </button>
          </div>
        </div>
      </div>

      {/* Connection check log */}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold tracking-tight">
          {labels.outages.title}
        </h2>
        <p className="text-sm leading-relaxed text-zinc-600">{labels.outages.note}</p>

        {!hasReachability ? (
          <p className="text-sm text-zinc-600">{labels.metrics.noDataSpoken}</p>
        ) : outages.length === 0 ? (
          <p className="text-sm text-zinc-600">{labels.outages.empty}</p>
        ) : (
          <ul className="divide-y divide-zinc-200 rounded-2xl border border-zinc-200">
            {outages.map((st, idx) => {
              const info = outageInfo(st.state, labels.outages);
              return (
                <li
                  key={`${st.boot_id}-${st.started_at ?? idx}-${st.state}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-4 py-3.5"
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
                      {formatDurationSeconds(st.duration_seconds, labels.units)}
                    </span>
                    {" · "}
                    <span className="text-zinc-600">
                      {formatTimestamp(
                        st.started_at,
                        labels.outages.unsyncedTime,
                        locale,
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
        <details ref={detailsRef} className="group rounded-2xl border border-zinc-200">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between px-4 py-3 text-sm font-medium text-zinc-900">
            <span id="speed-tests-title">
              {labels.scans.toggleTemplate.replace(
                "{count}",
                String(data.scans.length),
              )}
            </span>
            <span
              className="text-zinc-600 transition group-open:rotate-180 print:hidden"
              aria-hidden="true"
            >
              ▾
            </span>
          </summary>
          <div
            role="region"
            aria-labelledby="speed-tests-title"
            tabIndex={0}
            className="overflow-x-auto border-t border-zinc-200"
          >
            <table className="w-full text-left text-sm">
              <thead className="bg-zinc-50 text-xs font-medium text-zinc-600">
                <tr>
                  <th scope="col" className="px-4 py-2.5">
                    {labels.scans.when}
                  </th>
                  <th scope="col" className="px-4 py-2.5">
                    {labels.scans.download}
                  </th>
                  <th scope="col" className="px-4 py-2.5">
                    {labels.scans.upload}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 tabular-nums">
                {data.scans.map((scan) => (
                  <tr key={scan.started_at}>
                    <td className="px-4 py-2.5 whitespace-nowrap text-zinc-600">
                      {formatTimestamp(
                        scan.started_at,
                        labels.metrics.noData,
                        locale,
                      )}
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap font-medium text-zinc-900">
                      {scan.passed ? (
                        `${formatWhole(scan.download_throughput, labels.metrics.noData)} ${labels.metrics.mbps}`
                      ) : (
                        <span className="text-red-700">
                          {labels.scans.failed}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap text-zinc-600">
                      {scan.passed
                        ? `${formatWhole(scan.upload_throughput, labels.metrics.noData)} ${labels.metrics.mbps}`
                        : labels.metrics.noData}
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
