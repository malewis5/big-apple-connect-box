import type { Metadata } from "next";
import { cache, Suspense } from "react";
import { hashToken, type BoxMeta } from "@/lib/measurements/model";
import { getMeasurementsStore } from "@/lib/measurements/postgres-store";
import {
  DEFAULT_WINDOW_DAYS,
  isValidViewToken,
} from "@/lib/measurements/validate";
import { getContent, type Content } from "../../content";
import { SiteFooter } from "../../info-page";
import { Link } from "../../link";
import { PAGE_SHELL, PANEL, STATUS_NOTE, SUBPAGE_TITLE, TEXT_LINK } from "../../ui";
import BoxDeletedGate from "./box-deleted-gate";
import BoxStatusActions from "./box-status-actions";
import DeleteBoxControl from "./delete-box-control";
import MeasurementsPanel from "./measurements-panel";

// Where the QR sticker on a box leads: /b/<view_token>. Every box has its own
// unguessable URL, so search engines are asked never to index or follow it.
export async function generateMetadata(): Promise<Metadata> {
  const { boxPage } = await getContent();
  return {
    title: boxPage.title,
    description: boxPage.description,
    openGraph: null,
    twitter: null,
    robots: { index: false, follow: false },
  };
}

function formatShortTime(iso: string | null, locale: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
  }).format(d);
}

function formatIsp(isp: string | null): string | null {
  if (!isp) return null;
  return isp.charAt(0).toUpperCase() + isp.slice(1);
}

const resolveBoxMeta = cache(
  async (
    token: string,
  ): Promise<
    | { kind: "found"; meta: BoxMeta }
    | { kind: "not_found" }
    | { kind: "unavailable" }
  > => {
    const store = getMeasurementsStore();
    if (!store) return { kind: "unavailable" };
    if (!isValidViewToken(token)) return { kind: "not_found" };
    try {
      const meta = await store.getBoxMetaByTokenHash(hashToken(token));
      return meta ? { kind: "found", meta } : { kind: "not_found" };
    } catch {
      return { kind: "unavailable" };
    }
  },
);

export default async function ResidentBoxPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { locale, boxPage } = await getContent();

  return (
    <div className={`${PAGE_SHELL} print:bg-white print:text-black`}>
      <main
        id="main"
        tabIndex={-1}
        className="mx-auto w-full max-w-2xl flex-1 space-y-10 px-6 pt-10 pb-24 outline-none sm:pt-16"
      >
        <noscript>
          <p className="text-lg leading-relaxed text-copy">{boxPage.noscript}</p>
        </noscript>
        <BoxDeletedGate
          deletedHeading={boxPage.states.deleted.heading}
          deletedBody={boxPage.states.deleted.body}
        >
          <Suspense fallback={<BoxHeaderSkeleton label={boxPage.checking} />}>
            <BoxSection params={params} locale={locale} labels={boxPage} />
          </Suspense>

          <footer className="flex flex-wrap items-center justify-between gap-4 border-t border-ink/15 pt-6 text-sm text-copy print:hidden">
            <Suspense fallback={<span className="h-9" />}>
              <BoxFootMeta params={params} labels={boxPage} />
            </Suspense>
            <Link
              href={boxPage.help.href}
              className={`${TEXT_LINK} inline-flex min-h-11 items-center`}
            >
              {boxPage.help.linkLabel}
            </Link>
          </footer>
        </BoxDeletedGate>
      </main>
      <Suspense>
        <SiteFooter />
      </Suspense>
    </div>
  );
}

async function BoxSection({
  params,
  locale,
  labels,
}: {
  params: Promise<{ token: string }>;
  locale: string;
  labels: Content["boxPage"];
}) {
  const { token } = await params;
  const result = await resolveBoxMeta(token);

  if (result.kind === "not_found") {
    return (
      <section className="space-y-3">
        <h1 className={SUBPAGE_TITLE}>
          {labels.states.notFound.heading}
        </h1>
        <p className="text-base text-copy">{labels.states.notFound.body}</p>
      </section>
    );
  }

  if (result.kind === "unavailable") {
    return (
      <section className="space-y-3">
        <h1 className={SUBPAGE_TITLE}>
          {labels.states.unavailable.heading}
        </h1>
        <p className="text-base text-copy">
          {labels.states.unavailable.body}
        </p>
      </section>
    );
  }

  const { meta } = result;
  const dotColor =
    meta.status === "online"
      ? "bg-emerald-500 shadow-[0_0_0_5px_rgb(16_185_129/0.16)]"
      : meta.status === "waiting"
        ? "bg-amber-500 motion-safe:animate-pulse shadow-[0_0_0_5px_rgb(245_158_11/0.2)]"
        : "bg-red-500 shadow-[0_0_0_5px_rgb(239_68_68/0.16)]";

  const heading = labels.states[meta.status].heading;
  const formattedTime = formatShortTime(meta.last_seen_at, locale);
  const subtitleParts = [
    meta.development,
    formatIsp(meta.isp),
    formattedTime ? labels.updated(formattedTime) : null,
  ].filter(Boolean);

  return (
    <div className="space-y-10">
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div aria-live="polite" className="flex items-center gap-3.5">
            <span
              className={`size-3 shrink-0 rounded-full ${dotColor}`}
              aria-hidden="true"
            />
            <h1 className={SUBPAGE_TITLE}>
              {heading}
            </h1>
          </div>

          <BoxStatusActions
            token={token}
            status={meta.status}
            refreshLabel={labels.refresh}
            refreshingLabel={labels.refreshing}
          />
        </div>

        {subtitleParts.length > 0 ? (
          <p className="text-sm text-copy">{subtitleParts.join(" · ")}</p>
        ) : null}

        {meta.status === "offline" ? (
          <p className="text-base text-copy">{labels.states.offline.note}</p>
        ) : null}
        <p className="text-sm leading-relaxed text-copy print:hidden">
          {labels.privateLink}
        </p>
      </section>

      {meta.status === "waiting" ? (
        <section className={`${PANEL} space-y-5 p-5 sm:p-6`}>
          <ol className="space-y-3">
            {labels.setup.steps.map((step, i) => (
              <li
                key={step.key}
                className="flex items-center gap-3.5 text-lg text-ink"
              >
                <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-sun text-sm font-bold text-ink tabular-nums">
                  {i + 1}
                </span>
                <span>{step.text}</span>
              </li>
            ))}
          </ol>
          <p className="text-sm text-copy">{labels.states.waiting.note}</p>
        </section>
      ) : (
        <Suspense fallback={<MeasurementsSkeleton />}>
          <BoxMeasurementsSection
            token={token}
            locale={locale}
            meta={meta}
            labels={labels}
          />
        </Suspense>
      )}
    </div>
  );
}

async function BoxMeasurementsSection({
  token,
  locale,
  meta,
  labels,
}: {
  token: string;
  locale: string;
  meta: BoxMeta;
  labels: Content["boxPage"];
}) {
  const store = getMeasurementsStore();
  if (!store) return null;
  let measurements = null;
  try {
    measurements = await store.getBoxMeasurements(
      meta.box_id,
      DEFAULT_WINDOW_DAYS,
    );
  } catch {
    measurements = null;
  }

  if (!measurements) {
    return (
      <p
        role="status"
        className={STATUS_NOTE}
      >
        {labels.measurementsUnavailable}
      </p>
    );
  }

  return (
    <MeasurementsPanel
      token={token}
      locale={locale}
      initial={{ ...meta, ...measurements }}
      labels={{
        boxIdLabel: labels.boxIdLabel,
        windowLabel: labels.windowLabel,
        windowError: labels.windowError,
        days7: labels.days7,
        days14: labels.days14,
        days30: labels.days30,
        metrics: labels.metrics,
        units: labels.units,
        actions: labels.actions,
        outages: labels.outages,
        scans: labels.scans,
      }}
    />
  );
}

async function BoxFootMeta({
  params,
  labels,
}: {
  params: Promise<{ token: string }>;
  labels: Content["boxPage"];
}) {
  const { token } = await params;
  const result = await resolveBoxMeta(token);
  if (result.kind !== "found") return <span />;

  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
      <span className="font-mono text-xs text-copy">
        {labels.boxIdLabel} {result.meta.box_id}
      </span>
      <DeleteBoxControl token={token} labels={labels.privacy} />
    </div>
  );
}

function BoxHeaderSkeleton({ label }: { label: string }) {
  return (
    <section role="status" aria-label={label} className="space-y-3">
      <div className="h-10 w-56 rounded-xl bg-mint/60 motion-safe:animate-pulse" />
      <div className="h-4 w-64 rounded-lg bg-mint/60 motion-safe:animate-pulse" />
    </section>
  );
}

function MeasurementsSkeleton() {
  return (
    <div className="space-y-8" aria-hidden="true">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <div
            key={i}
            className="h-24 rounded-2xl border border-ink/15 bg-mint/60 motion-safe:animate-pulse"
          />
        ))}
      </div>
      <div className="h-32 rounded-2xl border border-ink/15 bg-mint/60 motion-safe:animate-pulse" />
    </div>
  );
}
