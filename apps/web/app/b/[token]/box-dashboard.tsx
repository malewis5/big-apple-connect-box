"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { BoxViewData, RoundState } from "@/lib/measurements/model";
import {
  buildProofCsv,
  formatDurationSeconds,
  outageStretches,
  summarizeSpeeds,
} from "@/lib/measurements/present";
import type { Content } from "../../content";

export type InitialBoxResult =
  | { kind: "found"; data: BoxViewData }
  | { kind: "not_found" }
  | { kind: "unavailable" };

type ViewState = InitialBoxResult | { kind: "deleted" };

const POLL_INTERVAL_MS = 10_000;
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
  }).format(d);
}

function formatNumber(n: number | null, digits = 1): string {
  if (n === null || !Number.isFinite(n)) return "—";
  return n.toFixed(digits);
}

function outageLabel(
  state: RoundState,
  labels: Content["boxPage"]["outages"],
): { title: string; note: string; dotClass: string } {
  switch (state) {
    case "isp_outage":
      return {
        title: labels.ispOutage,
        note: labels.ispOutageNote,
        dotClass: "bg-red-500",
      };
    case "dns_outage":
      return {
        title: labels.dnsOutage,
        note: labels.dnsOutageNote,
        dotClass: "bg-amber-500",
      };
    case "router_unreachable":
      return {
        title: labels.routerUnreachable,
        note: labels.routerUnreachableNote,
        dotClass: "bg-zinc-500",
      };
    default:
      return {
        title: labels.pingError,
        note: labels.pingErrorNote,
        dotClass: "bg-zinc-400",
      };
  }
}

export default function BoxDashboard({
  token,
  initial,
  labels,
}: {
  token: string;
  initial: InitialBoxResult;
  labels: Content["boxPage"];
}) {
  const [view, setView] = useState<ViewState>(initial);
  const [days, setDays] = useState<number>(
    initial.kind === "found" ? initial.data.window_days : 7,
  );
  const [refreshing, setRefreshing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const fetchLatest = useCallback(
    async (windowDays: number, signal?: AbortSignal) => {
      setRefreshing(true);
      try {
        const res = await fetch(
          `/api/v1/boxes/${encodeURIComponent(token)}?days=${windowDays}`,
          { cache: "no-store", signal },
        );
        if (res.status === 404) {
          setView({ kind: "not_found" });
          return;
        }
        if (!res.ok) {
          setView((prev) =>
            prev.kind === "found" ? prev : { kind: "unavailable" },
          );
          return;
        }
        const data = (await res.json()) as BoxViewData;
        setView({ kind: "found", data });
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setView((prev) =>
            prev.kind === "found" ? prev : { kind: "unavailable" },
          );
        }
      } finally {
        setRefreshing(false);
      }
    },
    [token],
  );

  // Auto-poll every 10s while waiting for a newly plugged-in box to check in.
  const isWaiting = view.kind === "found" && view.data.status === "waiting";
  useEffect(() => {
    if (!isWaiting) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      void fetchLatest(days, controller.signal);
    }, POLL_INTERVAL_MS);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [isWaiting, days, fetchLatest]);

  const handleWindowChange = (nextDays: number) => {
    setDays(nextDays);
    void fetchLatest(nextDays);
  };

  const handleDownloadCsv = (data: BoxViewData) => {
    const csv = buildProofCsv(data);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `big-apple-connect-${data.box_id}-${data.window_days}d.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDelete = async () => {
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/v1/boxes/${encodeURIComponent(token)}`, {
        method: "DELETE",
        cache: "no-store",
      });
      if (res.status === 204 || res.status === 404) {
        setView({ kind: "deleted" });
        return;
      }
      setDeleteError(labels.privacy.deleteError);
    } catch {
      setDeleteError(labels.privacy.deleteError);
    } finally {
      setDeleting(false);
    }
  };

  const speedSummary = useMemo(
    () => (view.kind === "found" ? summarizeSpeeds(view.data.scans) : null),
    [view],
  );

  const outages = useMemo(
    () =>
      view.kind === "found"
        ? outageStretches(view.data.reachability.stretches)
        : [],
    [view],
  );

  if (view.kind === "not_found") {
    return (
      <SimpleState
        heading={labels.states.notFound.heading}
        body={labels.states.notFound.body}
        help={labels.help}
      />
    );
  }

  if (view.kind === "unavailable") {
    return (
      <SimpleState
        heading={labels.states.unavailable.heading}
        body={labels.states.unavailable.body}
        help={labels.help}
      />
    );
  }

  if (view.kind === "deleted") {
    return (
      <SimpleState
        heading={labels.states.deleted.heading}
        body={labels.states.deleted.body}
        help={labels.help}
      />
    );
  }

  const { data } = view;
  const statusCopy = labels.states[data.status];
  const dotColor =
    data.status === "online"
      ? "bg-emerald-500 shadow-[0_0_0_4px_rgb(16_185_129/0.15)]"
      : data.status === "waiting"
        ? "bg-amber-500 motion-safe:animate-pulse shadow-[0_0_0_4px_rgb(245_158_11/0.18)]"
        : "bg-red-500 shadow-[0_0_0_4px_rgb(239_68_68/0.15)]";

  const maxDownload = Math.max(
    1,
    ...data.scans.map((s) => s.download_throughput ?? 0),
  );

  const windowButtonLabel = (d: number) =>
    d === 7 ? labels.days7 : d === 14 ? labels.days14 : labels.days30;

  return (
    <div className="space-y-12">
      {/* Status header */}
      <section aria-live="polite">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="inline-flex items-center gap-2.5 rounded-full bg-zinc-100 px-3.5 py-1.5 text-sm font-medium text-zinc-900">
            <span className={`size-2.5 rounded-full ${dotColor}`} aria-hidden="true" />
            <span>{statusCopy.badge}</span>
          </div>

          <div className="flex flex-wrap items-center gap-2 print:hidden">
            <button
              type="button"
              onClick={() => void fetchLatest(days)}
              disabled={refreshing}
              className="inline-flex min-h-10 items-center rounded-full border border-zinc-300 bg-white px-4 py-1.5 text-sm font-medium text-zinc-900 transition hover:bg-zinc-50 disabled:opacity-50"
            >
              {refreshing ? labels.refreshing : labels.refresh}
            </button>
          </div>
        </div>

        <h1 className="mt-5 text-3xl font-semibold tracking-tight text-balance sm:text-5xl">
          {statusCopy.heading}
        </h1>
        <p className="mt-3 max-w-2xl text-base leading-relaxed text-pretty text-zinc-600 sm:text-lg">
          {statusCopy.body}
        </p>

        {/* Box metadata strip */}
        <dl className="mt-6 flex flex-wrap gap-x-8 gap-y-3 border-t border-zinc-200 pt-5 text-sm">
          <div>
            <dt className="text-zinc-500">{labels.boxIdLabel}</dt>
            <dd className="mt-0.5 font-mono font-medium text-zinc-900">
              {data.box_id}
            </dd>
          </div>
          {data.development ? (
            <div>
              <dt className="text-zinc-500">{labels.locationLabel}</dt>
              <dd className="mt-0.5 font-medium text-zinc-900">
                {data.development}
                {data.isp ? ` · ${data.isp}` : ""}
              </dd>
            </div>
          ) : null}
          <div>
            <dt className="text-zinc-500">{labels.lastSeenLabel}</dt>
            <dd className="mt-0.5 font-medium text-zinc-900">
              {formatTimestamp(data.last_seen_at, labels.neverSeen)}
            </dd>
          </div>
        </dl>
      </section>

      {/* Setup guide when waiting or offline */}
      {data.status !== "online" ? (
        <section className="rounded-2xl border border-zinc-200 bg-zinc-50/70 p-6 sm:p-8">
          <h2 className="text-xl font-semibold tracking-tight">
            {labels.setup.title}
          </h2>
          <ol className="mt-5 grid gap-5 sm:grid-cols-3">
            {labels.setup.steps.map((step, i) => (
              <li key={step.key} className="space-y-1.5">
                <p className="text-xs font-semibold tracking-wide text-zinc-500 uppercase">
                  {i + 1}
                </p>
                <p className="font-medium text-zinc-900">{step.title}</p>
                <p className="text-sm leading-relaxed text-zinc-600">
                  {step.body}
                </p>
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {/* Time window controls + export proof buttons */}
      {data.status !== "waiting" || data.scans.length > 0 || data.reachability.total_rounds > 0 ? (
        <>
          <section className="space-y-6 border-t border-zinc-200 pt-10">
            <div className="flex flex-wrap items-center justify-between gap-4 print:hidden">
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
                      onClick={() => handleWindowChange(option)}
                      aria-pressed={active}
                      className={`min-h-9 rounded-full px-4 text-sm font-medium transition ${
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

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleDownloadCsv(data)}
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

            {/* Key summary numbers */}
            <div className="grid gap-4 sm:grid-cols-3">
              <div className="rounded-2xl border border-zinc-200 p-5">
                <p className="text-sm text-zinc-500">{labels.metrics.download}</p>
                {speedSummary && speedSummary.medianDownload !== null ? (
                  <>
                    <p className="mt-2 text-3xl font-semibold tracking-tight tabular-nums">
                      {formatNumber(speedSummary.medianDownload)}{" "}
                      <span className="text-base font-normal text-zinc-500">
                        {labels.metrics.mbps}
                      </span>
                    </p>
                    <p className="mt-1 text-xs text-zinc-500 tabular-nums">
                      {labels.metrics.rangePrefix}{" "}
                      {formatNumber(speedSummary.minDownload)}–
                      {formatNumber(speedSummary.maxDownload)} {labels.metrics.mbps}
                    </p>
                  </>
                ) : (
                  <p className="mt-2 text-base font-medium text-zinc-500">
                    {labels.metrics.noData}
                  </p>
                )}
              </div>

              <div className="rounded-2xl border border-zinc-200 p-5">
                <p className="text-sm text-zinc-500">{labels.metrics.upload}</p>
                {speedSummary && speedSummary.medianUpload !== null ? (
                  <>
                    <p className="mt-2 text-3xl font-semibold tracking-tight tabular-nums">
                      {formatNumber(speedSummary.medianUpload)}{" "}
                      <span className="text-base font-normal text-zinc-500">
                        {labels.metrics.mbps}
                      </span>
                    </p>
                    <p className="mt-1 text-xs text-zinc-500 tabular-nums">
                      {labels.metrics.latencyPrefix}{" "}
                      {formatNumber(speedSummary.medianLatency)} {labels.metrics.ms}
                    </p>
                  </>
                ) : (
                  <p className="mt-2 text-base font-medium text-zinc-500">
                    {labels.metrics.noData}
                  </p>
                )}
              </div>

              <div className="rounded-2xl border border-zinc-200 p-5">
                <p className="text-sm text-zinc-500">{labels.metrics.uptime}</p>
                {data.reachability.uptime_pct !== null ? (
                  <>
                    <p className="mt-2 text-3xl font-semibold tracking-tight tabular-nums">
                      {data.reachability.uptime_pct.toFixed(1)}%
                    </p>
                    <p className="mt-1 text-xs text-zinc-500 tabular-nums">
                      {data.reachability.isp_outage_rounds > 0
                        ? `${data.reachability.isp_outage_rounds} ${labels.metrics.outageMinutes}`
                        : `${data.reachability.total_rounds} ${labels.metrics.roundsSuffix}`}
                    </p>
                  </>
                ) : (
                  <p className="mt-2 text-base font-medium text-zinc-500">
                    {labels.metrics.noData}
                  </p>
                )}
              </div>
            </div>
          </section>

          {/* Outages & reachability stretches */}
          <section className="border-t border-zinc-200 pt-10">
            <h2 className="text-2xl font-semibold tracking-tight">
              {labels.outages.title}
            </h2>
            <p className="mt-2 max-w-2xl text-sm leading-relaxed text-zinc-600">
              {labels.outages.lead}
            </p>

            {outages.length === 0 ? (
              <p className="mt-5 rounded-2xl border border-zinc-200 bg-zinc-50/70 px-5 py-4 text-sm text-zinc-600">
                {labels.outages.empty}
              </p>
            ) : (
              <ul className="mt-5 divide-y divide-zinc-200 rounded-2xl border border-zinc-200">
                {outages.map((st, idx) => {
                  const info = outageLabel(st.state, labels.outages);
                  return (
                    <li
                      key={`${st.boot_id}-${st.started_at ?? idx}-${st.state}`}
                      className="flex flex-col gap-1 px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
                    >
                      <div className="flex items-start gap-3">
                        <span
                          className={`mt-1.5 size-2.5 shrink-0 rounded-full ${info.dotClass}`}
                          aria-hidden="true"
                        />
                        <div>
                          <p className="text-sm font-medium text-zinc-900">
                            {info.title}
                          </p>
                          <p className="text-xs text-zinc-600">{info.note}</p>
                        </div>
                      </div>
                      <div className="pl-5 text-xs text-zinc-600 tabular-nums sm:pl-0 sm:text-right">
                        <p className="font-medium text-zinc-900">
                          {formatDurationSeconds(st.duration_seconds)}
                        </p>
                        <p>
                          {formatTimestamp(
                            st.started_at,
                            labels.outages.unsyncedTime,
                          )}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* Speed test history */}
          <section className="border-t border-zinc-200 pt-10">
            <h2 className="text-2xl font-semibold tracking-tight">
              {labels.scans.title}
            </h2>
            <p className="mt-2 max-w-2xl text-sm leading-relaxed text-zinc-600">
              {labels.scans.lead}
            </p>

            {data.scans.length === 0 ? (
              <p className="mt-5 rounded-2xl border border-zinc-200 bg-zinc-50/70 px-5 py-4 text-sm text-zinc-600">
                {labels.scans.empty}
              </p>
            ) : (
              <div className="mt-5 overflow-x-auto rounded-2xl border border-zinc-200">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-zinc-200 bg-zinc-50 text-xs font-medium text-zinc-500">
                    <tr>
                      <th className="px-4 py-3">{labels.scans.when}</th>
                      <th className="px-4 py-3">{labels.scans.download}</th>
                      <th className="px-4 py-3">{labels.scans.upload}</th>
                      <th className="px-4 py-3">{labels.scans.latency}</th>
                      <th className="px-4 py-3">{labels.scans.status}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-200 tabular-nums">
                    {data.scans.map((scan) => {
                      const pct = scan.download_throughput
                        ? Math.max(
                            4,
                            Math.min(
                              100,
                              Math.round(
                                (scan.download_throughput / maxDownload) * 100,
                              ),
                            ),
                          )
                        : 0;
                      return (
                        <tr key={scan.started_at}>
                          <td className="px-4 py-3 whitespace-nowrap text-zinc-700">
                            {formatTimestamp(scan.started_at, "—")}
                          </td>
                          <td className="px-4 py-3">
                            {scan.download_throughput !== null ? (
                              <div className="flex items-center gap-3">
                                <span className="w-20 font-medium text-zinc-900">
                                  {formatNumber(scan.download_throughput)}{" "}
                                  <span className="text-xs font-normal text-zinc-500">
                                    {labels.metrics.mbps}
                                  </span>
                                </span>
                                <div
                                  className="hidden h-2 w-24 overflow-hidden rounded-full bg-zinc-100 sm:block"
                                  aria-hidden="true"
                                >
                                  <div
                                    className="h-full rounded-full bg-zinc-900"
                                    style={{ width: `${pct}%` }}
                                  />
                                </div>
                              </div>
                            ) : (
                              <span className="text-zinc-400">—</span>
                            )}
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap text-zinc-700">
                            {scan.upload_throughput !== null
                              ? `${formatNumber(scan.upload_throughput)} ${labels.metrics.mbps}`
                              : "—"}
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap text-zinc-700">
                            {scan.download_latency !== null
                              ? `${formatNumber(scan.download_latency)} ${labels.metrics.ms}`
                              : "—"}
                          </td>
                          <td className="px-4 py-3 whitespace-nowrap">
                            {scan.passed ? (
                              <span className="inline-flex items-center rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700">
                                {labels.scans.passed}
                              </span>
                            ) : (
                              <span className="inline-flex items-center rounded-full bg-red-50 px-2.5 py-0.5 text-xs font-medium text-red-700">
                                {labels.scans.failed}
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      ) : null}

      {/* Privacy & opt-out deletion */}
      <section className="border-t border-zinc-200 pt-10 print:hidden">
        <h2 className="text-lg font-semibold tracking-tight">
          {labels.privacy.title}
        </h2>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-zinc-600">
          {labels.privacy.body}
        </p>

        <div className="mt-5">
          {!confirmingDelete ? (
            <button
              type="button"
              onClick={() => setConfirmingDelete(true)}
              className="inline-flex min-h-10 items-center rounded-full border border-red-200 bg-white px-4 py-1.5 text-sm font-medium text-red-700 transition hover:bg-red-50"
            >
              {labels.privacy.deleteButton}
            </button>
          ) : (
            <div className="rounded-2xl border border-red-200 bg-red-50/60 p-4">
              <p className="text-sm text-red-900">
                {labels.privacy.confirmPrompt}
              </p>
              {deleteError ? (
                <p className="mt-2 text-sm font-medium text-red-700">
                  {deleteError}
                </p>
              ) : null}
              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => void handleDelete()}
                  className="inline-flex min-h-10 items-center rounded-full bg-red-600 px-4 py-1.5 text-sm font-medium text-white transition hover:bg-red-700 disabled:opacity-50"
                >
                  {deleting
                    ? labels.privacy.deleting
                    : labels.privacy.confirmButton}
                </button>
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => {
                    setConfirmingDelete(false);
                    setDeleteError(null);
                  }}
                  className="inline-flex min-h-10 items-center rounded-full border border-zinc-300 bg-white px-4 py-1.5 text-sm font-medium text-zinc-900 transition hover:bg-zinc-50"
                >
                  {labels.privacy.cancelButton}
                </button>
              </div>
            </div>
          )}
        </div>

        <p className="mt-8 text-sm text-zinc-500">
          {labels.help.prompt}{" "}
          <a
            href={labels.help.href}
            className="font-medium text-zinc-900 underline underline-offset-4 hover:text-zinc-600"
          >
            {labels.help.linkLabel}
          </a>
        </p>
      </section>
    </div>
  );
}

function SimpleState({
  heading,
  body,
  help,
}: {
  heading: string;
  body: string;
  help: Content["boxPage"]["help"];
}) {
  return (
    <section className="max-w-xl space-y-4">
      <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-4xl">
        {heading}
      </h1>
      <p className="text-base leading-relaxed text-pretty text-zinc-600">
        {body}
      </p>
      <p className="pt-2 text-sm text-zinc-500">
        {help.prompt}{" "}
        <a
          href={help.href}
          className="font-medium text-zinc-900 underline underline-offset-4 hover:text-zinc-600"
        >
          {help.linkLabel}
        </a>
      </p>
    </section>
  );
}
