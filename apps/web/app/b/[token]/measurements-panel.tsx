"use client";

import { Button } from "@ui-sdk/react/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@ui-sdk/react/collapsible";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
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
import { BUTTON_PRIMARY_COMPACT, BUTTON_SECONDARY, PANEL } from "../../ui";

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
      return { title: labels.ispOutage, dotClass: "bg-red-600" };
    case "dns_outage":
      return { title: labels.dnsOutage, dotClass: "bg-amber-500" };
    case "link_down":
      return { title: labels.linkDown, dotClass: "bg-copy" };
    case "no_route":
      return { title: labels.noRoute, dotClass: "bg-copy" };
    case "send_unreachable":
      return { title: labels.sendUnreachable, dotClass: "bg-copy" };
    case "router_unreachable":
      return { title: labels.routerUnreachable, dotClass: "bg-copy" };
    default:
      return { title: labels.pingError, dotClass: "bg-copy/60" };
  }
}

export default function MeasurementsPanel({
  token,
  locale,
  initial,
  labels,
}: {
  // Only the private-link report has a token. Dashboard reads require a session.
  token?: string;
  locale: string;
  initial: BoxViewData;
  labels: MeasurementsPanelLabels;
}) {
  const reportUrl = token === undefined
    ? `/api/dashboard/boxes/${encodeURIComponent(initial.box_id)}`
    : `/api/v1/boxes/${encodeURIComponent(token)}`;
  const [data, setData] = useState<BoxViewData>(initial);
  const [pendingDays, setPendingDays] = useState<number | null>(null);
  const [loadingWindow, setLoadingWindow] = useState(false);
  const [windowError, setWindowError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);
  const daysRef = useRef(data.window_days);

  useEffect(() => {
    daysRef.current = data.window_days;
  }, [data.window_days]);

  const days = data.window_days;
  const selected = pendingDays ?? days;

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
          `${reportUrl}?days=${targetDays}`,
          { cache: "no-store", signal: controller.signal },
        );
        if (seq !== reqSeqRef.current) return;
        if (!res.ok) {
          setWindowError(labels.windowError);
          setPendingDays(null);
          return;
        }
        const next = (await res.json()) as BoxViewData;
        if (seq !== reqSeqRef.current) return;
        setData(next);
        setPendingDays(null);
      } catch (err) {
        if ((err as Error).name !== "AbortError" && seq === reqSeqRef.current) {
          setWindowError(labels.windowError);
          setPendingDays(null);
        }
      } finally {
        if (seq === reqSeqRef.current) {
          setLoadingWindow(false);
        }
      }
    },
    [reportUrl, labels.windowError],
  );

  // Sync client state whenever the server re-renders `initial` (e.g. Refresh).
  useEffect(() => {
    if (daysRef.current === initial.window_days) {
      setData(initial);
      setPendingDays(null);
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

  const { total_rounds, measured_rounds, online_rounds, uptime_pct } =
    data.reachability;
  const hasInternetChecks =
    online_rounds + data.reachability.isp_outage_rounds + data.reachability.dns_outage_rounds > 0;
  const hasReachability = total_rounds > 0;
  const noData = <span className="text-lg font-medium">{labels.metrics.noDataSpoken}</span>;

  return (
    <div
      aria-busy={loadingWindow}
      className={`space-y-8 transition-opacity ${loadingWindow ? "opacity-60" : ""}`}
    >
      {/* Print-only report context */}
      <p className="hidden text-sm text-copy print:block">
        {labels.boxIdLabel} {data.box_id} · {windowButtonLabel(data.window_days)}
      </p>

      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className={`${PANEL} p-4 sm:p-5`}>
          <p className="text-sm font-medium text-copy">
            {labels.metrics.download}
          </p>
          <p className="mt-2 text-3xl font-semibold tracking-tight tabular-nums">
            {speedSummary.medianDownload !== null ? (
              <>
                {formatWhole(speedSummary.medianDownload, labels.metrics.noData)}{" "}
                <span className="text-sm font-normal text-copy">
                  {labels.metrics.mbps}
                </span>
              </>
            ) : noData}
          </p>
        </div>

        <div className={`${PANEL} p-4 sm:p-5`}>
          <p className="text-sm font-medium text-copy">
            {labels.metrics.upload}
          </p>
          <p className="mt-2 text-3xl font-semibold tracking-tight tabular-nums">
            {speedSummary.medianUpload !== null ? (
              <>
                {formatWhole(speedSummary.medianUpload, labels.metrics.noData)}{" "}
                <span className="text-sm font-normal text-copy">
                  {labels.metrics.mbps}
                </span>
              </>
            ) : noData}
          </p>
        </div>

        <div className={`${PANEL} p-4 sm:p-5`}>
          <p className="text-sm font-medium text-copy">
            {labels.metrics.outages}
          </p>
          <p className="mt-2 text-3xl font-semibold tracking-tight tabular-nums">
            {!hasInternetChecks ? (
              noData
            ) : ispOutageSecs === 0 ? (
              labels.metrics.noOutages
            ) : (
              formatDurationSeconds(ispOutageSecs, labels.units)
            )}
          </p>
        </div>
        <div className={`${PANEL} p-4 sm:p-5`}>
          <p className="text-sm font-medium text-copy">{labels.metrics.connectivity}</p>
          {uptime_pct === null ? (
            <p className="mt-2 text-lg font-medium">
              {hasReachability ? labels.metrics.unverified : labels.metrics.noDataSpoken}
            </p>
          ) : (
            <>
              <p className="mt-2 text-3xl font-semibold tracking-tight tabular-nums">
                {new Intl.NumberFormat(locale, {
                  style: "percent",
                  maximumFractionDigits: 2,
                }).format(uptime_pct / 100)}
              </p>
              <p className="text-sm text-copy">
                {labels.metrics.checks
                  .replace("{online}", online_rounds.toLocaleString(locale))
                  .replace("{measured}", measured_rounds.toLocaleString(locale))}
              </p>
            </>
          )}
        </div>
        <p className="text-sm leading-relaxed text-copy sm:col-span-2">
          {labels.metrics.note}
        </p>
      </section>

      {/* Time range and exports */}
      <div className="space-y-4 print:hidden">
        <div>
          <SegmentedControl
            aria-label={labels.windowLabel}
            value={String(selected)}
            onValueChange={(value) => {
              if (value) {
                setPendingDays(Number(value));
                void fetchWindow(Number(value));
              }
            }}
            className="relative isolate inline-flex max-w-full flex-wrap rounded-full bg-mint p-1 ring-1 ring-ink/10"
          >
            {WINDOW_OPTIONS.map((option) => (
              <SegmentedControlItem
                key={option}
                value={String(option)}
                className="min-h-11 cursor-pointer rounded-full px-4 text-sm font-semibold text-copy transition-colors hover:text-ink data-checked:bg-ink data-checked:text-white data-checked:hover:text-white"
              >
                {windowButtonLabel(option)}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>

          {windowError ? (
            <p role="alert" className="mt-2 text-sm font-medium text-red-800">
              {windowError}
            </p>
          ) : null}
        </div>

        <div className="grid gap-4 text-sm leading-relaxed text-copy sm:grid-cols-2">
          <div className="flex flex-col items-start justify-between gap-2">
            <p id="csv-contents">{labels.actions.csvContents}</p>
            <Button
              aria-describedby="csv-contents"
              onClick={handleDownloadCsv}
              className={BUTTON_PRIMARY_COMPACT}
            >
              {labels.actions.downloadCsv}
            </Button>
          </div>
          <div className="flex flex-col items-start justify-between gap-2">
            <p id="print-warning">{labels.actions.printWarning}</p>
            <Button
              aria-describedby="print-warning"
              onClick={() => window.print()}
              className={BUTTON_SECONDARY}
            >
              {labels.actions.print}
            </Button>
          </div>
        </div>
      </div>

      {/* Connection check log */}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold tracking-tight">
          {labels.outages.title}
        </h2>
        <p className="text-sm leading-relaxed text-copy">{labels.outages.note}</p>

        {!hasReachability ? (
          <p className="text-sm text-copy">{labels.metrics.noDataSpoken}</p>
        ) : outages.length === 0 ? (
          <p className="text-sm text-copy">{labels.outages.empty}</p>
        ) : (
          <ul className={`${PANEL} divide-y divide-ink/10`}>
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
                    <span className="text-sm font-medium text-ink">
                      {info.title}
                    </span>
                  </div>
                  <div className="text-right text-sm tabular-nums">
                    <span className="font-medium text-ink">
                      {formatDurationSeconds(st.duration_seconds, labels.units)}
                    </span>
                    {" · "}
                    <span className="text-copy">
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
        <Collapsible className={`group ${PANEL} overflow-hidden print:overflow-visible`}>
          <CollapsibleTrigger className="flex min-h-11 w-full cursor-pointer list-none items-center justify-between px-4 py-3 text-sm font-medium text-ink">
            <span id="speed-tests-title">
              {labels.scans.toggleTemplate.replace(
                "{count}",
                String(data.scans.length),
              )}
            </span>
            <span
              className="text-copy transition group-data-open:rotate-180 print:hidden"
              aria-hidden="true"
            >
              ▾
            </span>
          </CollapsibleTrigger>
          <CollapsiblePanel
            hiddenUntilFound
            role="region"
            aria-labelledby="speed-tests-title"
            tabIndex={0}
            className="overflow-x-auto border-t border-ink/15 print:overflow-visible print:block! print:[content-visibility:visible]!"
          >
            <table className="w-full text-left text-sm">
              <thead className="bg-mint/45 text-xs font-medium text-copy">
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
              <tbody className="divide-y divide-ink/10 tabular-nums">
                {data.scans.map((scan) => (
                  <tr key={scan.started_at}>
                    <td className="px-4 py-2.5 whitespace-nowrap text-copy">
                      {formatTimestamp(
                        scan.started_at,
                        labels.metrics.noData,
                        locale,
                      )}
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap font-medium text-ink">
                      {scan.passed ? (
                        `${formatWhole(scan.download_throughput, labels.metrics.noData)} ${labels.metrics.mbps}`
                      ) : (
                        <span className="text-red-800">
                          {labels.scans.failed}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap text-copy">
                      {scan.passed
                        ? `${formatWhole(scan.upload_throughput, labels.metrics.noData)} ${labels.metrics.mbps}`
                        : labels.metrics.noData}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </div>
  );
}
