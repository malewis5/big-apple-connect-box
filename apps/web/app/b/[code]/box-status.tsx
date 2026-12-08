"use client";

import { useEffect, useState, type ReactNode } from "react";

// What the page shows: one of Fleet's three states, a code Fleet doesn't know,
// or (before the first answer) no state yet because Fleet couldn't be reached.
export type BoxView = "online" | "waiting" | "offline" | "not_found" | "unavailable";

type Item = { key: string; title: string; body: string };

export type BoxStatusLabels = {
  codeLabel: string;
  checking: string;
  unavailable: string;
  online: { title: string; body: string };
  waiting: { title: string; body: string; stepsTitle: string; steps: Item[] };
  offline: { title: string; body: string; checksTitle: string; checks: { key: string; text: string }[] };
  lights: { title: string; items: { key: string; label: string; body: string }[] };
  notFound: { title: string; body: string };
  help: string;
  helpHref: string;
};

// Every 10 seconds until the box shows up. Once it's online there's little
// left to learn, so it slows to once a minute in case the resident keeps the
// page open while moving cables around.
const FAST_POLL_MS = 10_000;
const SLOW_POLL_MS = 60_000;

const LINK =
  "inline-flex min-h-11 items-center font-medium text-emerald-800 underline underline-offset-4 hover:text-emerald-900";

// The light on the box, drawn as it looks. Keys match messages/en.json.
const LIGHT_DOT: Record<string, string> = {
  green: "bg-emerald-500",
  blinking: "bg-emerald-500 motion-safe:animate-pulse",
  red: "bg-red-600",
};

export default function BoxStatus({
  code,
  initial,
  labels,
}: {
  code: string | null;
  initial: BoxView;
  labels: BoxStatusLabels;
}) {
  const [view, setView] = useState<BoxView>(initial);
  // Set when the latest check failed; the last known state stays on screen.
  const [stale, setStale] = useState(initial === "unavailable");

  const delay = view === "online" ? SLOW_POLL_MS : FAST_POLL_MS;
  const polling = code !== null && view !== "not_found";

  useEffect(() => {
    if (!polling || !code) return;
    let controller: AbortController | null = null;

    const check = async () => {
      // A phone in a pocket doesn't need to keep asking.
      if (document.hidden) return;
      controller?.abort();
      controller = new AbortController();
      try {
        const response = await fetch(`/api/box-status/${encodeURIComponent(code)}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (response.status === 404) {
          setView("not_found");
          setStale(false);
          return;
        }
        if (!response.ok) throw new Error(String(response.status));
        const body = (await response.json()) as { status?: unknown };
        if (body.status === "online" || body.status === "waiting" || body.status === "offline") {
          setView(body.status);
          setStale(false);
        } else {
          setStale(true);
        }
      } catch (error) {
        if ((error as Error).name !== "AbortError") setStale(true);
      }
    };

    const timer = window.setInterval(check, delay);
    const onVisible = () => {
      if (!document.hidden) void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      controller?.abort();
    };
  }, [code, delay, polling]);

  return (
    <div>
      {code && (
        <p className="text-sm text-zinc-500">
          {labels.codeLabel} <span className="font-mono font-medium tracking-wider text-zinc-900">{code}</span>
        </p>
      )}

      <div role="status" aria-live="polite" className="mt-4">
        {view === "online" && (
          <Headline icon={<OnlineIcon />} title={labels.online.title} body={labels.online.body} />
        )}
        {view === "waiting" && (
          <Headline icon={<WaitingIcon />} title={labels.waiting.title} body={labels.waiting.body} />
        )}
        {view === "offline" && (
          <Headline icon={<OfflineIcon />} title={labels.offline.title} body={labels.offline.body} />
        )}
        {view === "not_found" && (
          <Headline icon={<NotFoundIcon />} title={labels.notFound.title} body={labels.notFound.body} />
        )}
        {view === "unavailable" && (
          <Headline icon={<CheckingIcon />} title={labels.checking} body={labels.unavailable} />
        )}
        {stale && view !== "not_found" && view !== "unavailable" && (
          <p className="mt-4 rounded-2xl bg-zinc-50 px-4 py-3 text-base text-zinc-600 ring-1 ring-zinc-900/5">
            {labels.unavailable}
          </p>
        )}
      </div>

      {view === "waiting" && (
        <section className="mt-10 border-t border-zinc-200 pt-8">
          <h2 className="text-xl font-semibold tracking-tight">{labels.waiting.stepsTitle}</h2>
          <ol className="mt-5 space-y-5">
            {labels.waiting.steps.map((step, i) => (
              <li key={step.key} className="flex gap-4">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-zinc-900 text-sm font-semibold text-white tabular-nums">
                  {i + 1}
                </span>
                <div>
                  <p className="font-semibold">{step.title}</p>
                  <p className="mt-1 leading-relaxed text-zinc-600">{step.body}</p>
                </div>
              </li>
            ))}
          </ol>
        </section>
      )}

      {view === "offline" && (
        <section className="mt-10 border-t border-zinc-200 pt-8">
          <h2 className="text-xl font-semibold tracking-tight">{labels.offline.checksTitle}</h2>
          <ul className="mt-5 space-y-3">
            {labels.offline.checks.map((check) => (
              <li key={check.key} className="flex gap-3 leading-relaxed text-zinc-700">
                <span className="mt-2.5 size-1.5 shrink-0 rounded-full bg-amber-500" aria-hidden="true" />
                {check.text}
              </li>
            ))}
          </ul>
        </section>
      )}

      {(view === "waiting" || view === "offline") && (
        <section className="mt-10 border-t border-zinc-200 pt-8">
          <h2 className="text-xl font-semibold tracking-tight">{labels.lights.title}</h2>
          <dl className="mt-5 space-y-4">
            {labels.lights.items.map((light) => (
              <div key={light.key} className="flex gap-4">
                <dt className="flex w-36 shrink-0 items-center gap-2.5 font-medium">
                  <span className={`size-3 shrink-0 rounded-full ${LIGHT_DOT[light.key] ?? "bg-zinc-400"}`} aria-hidden="true" />
                  {light.label}
                </dt>
                <dd className="leading-relaxed text-zinc-600">{light.body}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}

      {view !== "online" && (
        <a href={labels.helpHref} className={`mt-10 ${LINK}`}>
          {labels.help}
        </a>
      )}
    </div>
  );
}

function Headline({ icon, title, body }: { icon: ReactNode; title: string; body: string }) {
  return (
    <>
      <div className="flex items-start gap-4">
        {icon}
        <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-5xl">{title}</h1>
      </div>
      <p className="mt-5 text-lg leading-relaxed text-pretty text-zinc-600 sm:text-xl">{body}</p>
    </>
  );
}

const ICON = "flex size-11 shrink-0 items-center justify-center rounded-full sm:size-14";

function OnlineIcon() {
  return (
    <span className={`${ICON} bg-emerald-50 text-emerald-700`}>
      <svg viewBox="0 0 20 20" className="size-6 sm:size-7" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
        <path d="m5 10.5 3.5 3.5L15 7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

function WaitingIcon() {
  return (
    <span className={`${ICON} relative bg-emerald-50`} aria-hidden="true">
      <span className="absolute size-4 rounded-full bg-emerald-400/60 motion-safe:animate-ping [animation-duration:2s]" />
      <span className="relative size-3 rounded-full bg-emerald-500" />
    </span>
  );
}

function CheckingIcon() {
  return (
    <span className={`${ICON} bg-zinc-100`} aria-hidden="true">
      <span className="size-3 rounded-full bg-zinc-400 motion-safe:animate-pulse" />
    </span>
  );
}

function OfflineIcon() {
  return (
    <span className={`${ICON} bg-amber-50 text-amber-700`}>
      <svg viewBox="0 0 20 20" className="size-6 sm:size-7" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <path d="M10 3.5 2.5 16.5h15L10 3.5Z" strokeLinejoin="round" />
        <path d="M10 8.5v3.5" strokeLinecap="round" />
        <circle cx="10" cy="14.25" r="0.6" fill="currentColor" stroke="none" />
      </svg>
    </span>
  );
}

function NotFoundIcon() {
  return (
    <span className={`${ICON} bg-zinc-100 text-zinc-600`}>
      <svg viewBox="0 0 20 20" className="size-6 sm:size-7" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <path d="M7.5 7.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5v.7" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="10" cy="14.75" r="0.6" fill="currentColor" stroke="none" />
      </svg>
    </span>
  );
}
