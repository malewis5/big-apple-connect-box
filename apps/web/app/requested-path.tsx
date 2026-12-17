"use client";

import { usePathname } from "next/navigation";
import { useSyncExternalStore } from "react";

// The address the visitor asked for, shown on the 404 page's test result.
// A direct missing route is served from the prebuilt /_not-found page, whose
// server pathname differs from the path the visitor actually requested. Render
// the same empty string on the first pass, then the real pathname once the
// client takes over, so the first render matches on the server and client.
const subscribe = () => () => {};
const serverSnapshot = () => "";

export function RequestedPath() {
  const pathname = usePathname();
  const shown = useSyncExternalStore(subscribe, () => pathname, serverSnapshot);
  return <>{shown}</>;
}
