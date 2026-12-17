"use client";

import { useEffect, useRef, useState } from "react";
import { Link } from "../../../link";
import { TEXT_LINK } from "../../../ui";
import type { Content } from "../../../content";
import { claimAction } from "../actions";

// A GET (including a mail filter's preview) never claims a box. The verified
// session and the short-lived ticket are checked together in the POST action.
export function FinishClaim({ labels }: {
  labels: Pick<Content["claim"], "finish" | "expired" | "failed" | "again" | "dashboard">;
}) {
  const started = useRef(false);
  const [status, setStatus] = useState<"finish" | "expired" | "failed">("finish");
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const data = new FormData();
    data.set("intent", "finish");
    data.set("ticket", window.location.hash.slice(1));
    window.history.replaceState(null, "", "/claim/finish");
    void claimAction(data).then((result) => {
      if (result.status === "claimed") {
        window.location.replace(`/dashboard?claimed=${encodeURIComponent(result.boxId)}`);
      } else setStatus(result.status === "expired" ? "expired" : "failed");
    }).catch(() => setStatus("failed"));
  }, []);
  return (
    <>
      <p role="status" className="text-xl font-semibold">{labels[status]}</p>
      {status !== "finish" && <div className="flex flex-wrap gap-5">
        <Link href="/claim" className={TEXT_LINK}>{labels.again}</Link>
        <Link href="/dashboard" className={TEXT_LINK}>{labels.dashboard}</Link>
      </div>}
    </>
  );
}
