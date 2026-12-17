"use client";

import { useEffect, useState } from "react";
import { STATUS_NOTE } from "../../ui";

export function ClaimConfirmation({ boxId, message }: { boxId: string; message: string }) {
  const [visible, setVisible] = useState(true);

  useEffect(() => {
    // Keep the selection, but don't replay the confirmation even on an early refresh.
    const url = new URL(window.location.href);
    if (url.searchParams.get("claimed") === boxId) {
      url.searchParams.delete("claimed");
      url.searchParams.set("box", boxId);
      window.history.replaceState(null, "", url.href);
    }

    const timer = setTimeout(() => setVisible(false), 5_000);
    return () => clearTimeout(timer);
  }, [boxId]);

  return visible ? <p role="status" className={`${STATUS_NOTE} print:hidden`}>{message}</p> : null;
}
