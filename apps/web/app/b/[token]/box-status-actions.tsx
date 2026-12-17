"use client";

import { Button } from "@ui-sdk/react/button";
import { useRouter } from "next/navigation";
import { useEffect, useTransition } from "react";
import type { BoxStatus } from "@/lib/measurements/model";
import { BUTTON_SECONDARY } from "../../ui";

const POLL_INTERVAL_MS = 10_000;
const MAX_POLL_ATTEMPTS = 60; // 10 minutes max auto-poll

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

  // While waiting for a newly plugged-in box to check in, poll every 10s when
  // the tab is visible and refresh the server route once the box checks in.
  useEffect(() => {
    if (status !== "waiting") return;
    let attempts = 0;
    let stopped = false;
    const controller = new AbortController();

    const timer = setInterval(async () => {
      if (stopped || document.visibilityState === "hidden") return;
      attempts += 1;
      if (attempts > MAX_POLL_ATTEMPTS) {
        stopped = true;
        clearInterval(timer);
        return;
      }
      try {
        const res = await fetch(
          `/api/v1/boxes/${encodeURIComponent(token)}?days=1`,
          { cache: "no-store", signal: controller.signal },
        );
        if (res.status === 404) {
          stopped = true;
          clearInterval(timer);
          startTransition(() => router.refresh());
          return;
        }
        if (!res.ok) return;
        const body = (await res.json()) as { status?: BoxStatus };
        if (body.status && body.status !== "waiting") {
          stopped = true;
          clearInterval(timer);
          startTransition(() => router.refresh());
        }
      } catch {
        // Ignore transient poll errors; next tick will retry.
      }
    }, POLL_INTERVAL_MS);

    return () => {
      stopped = true;
      clearInterval(timer);
      controller.abort();
    };
  }, [status, token, router]);

  return (
    <div className="flex flex-wrap items-center gap-2 print:hidden">
      <Button
        onClick={() => startTransition(() => router.refresh())}
        disabled={isPending}
        focusableWhenDisabled
        className={BUTTON_SECONDARY}
      >
        {isPending ? refreshingLabel : refreshLabel}
      </Button>
    </div>
  );
}
