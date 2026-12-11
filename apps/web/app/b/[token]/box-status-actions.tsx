"use client";

import { useRouter } from "next/navigation";
import { useEffect, useTransition } from "react";
import type { BoxStatus } from "@/lib/measurements/model";

const POLL_INTERVAL_MS = 10_000;

export default function BoxStatusActions({
  token,
  status,
  refreshLabel,
  refreshingLabel,
}: {
  token: string;
  status: BoxStatus;
  refreshLabel: string;
  refreshingLabel: string;
}) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();

  // While waiting for a newly plugged-in box to check in, poll every 10s and
  // refresh the server route as soon as the box comes online.
  useEffect(() => {
    if (status !== "waiting") return;
    const controller = new AbortController();
    const timer = setInterval(async () => {
      try {
        const res = await fetch(
          `/api/v1/boxes/${encodeURIComponent(token)}?days=7`,
          { cache: "no-store", signal: controller.signal },
        );
        if (!res.ok) return;
        const body = (await res.json()) as { status?: BoxStatus };
        if (body.status && body.status !== "waiting") {
          startTransition(() => router.refresh());
        }
      } catch {
        // Ignore transient poll errors; next tick will retry.
      }
    }, POLL_INTERVAL_MS);

    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [status, token, router]);

  return (
    <div className="flex flex-wrap items-center gap-2 print:hidden">
      <button
        type="button"
        onClick={() => startTransition(() => router.refresh())}
        disabled={isPending}
        className="inline-flex min-h-10 items-center rounded-full border border-zinc-300 bg-white px-4 py-1.5 text-sm font-medium text-zinc-900 transition hover:bg-zinc-50 disabled:opacity-50"
      >
        {isPending ? refreshingLabel : refreshLabel}
      </button>
    </div>
  );
}
