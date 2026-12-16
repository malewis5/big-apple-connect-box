"use client";

import { isUserId } from "@/lib/auth/shared";
import { Analytics } from "@vercel/analytics/next";
import { SpeedInsights } from "@vercel/speed-insights/next";

function isPrivateUrl(rawUrl: string): boolean {
  try {
    const path = new URL(rawUrl, window.location.origin).pathname;
    return path.startsWith("/b/") || path === "/sign-in" || isUserId(path.split("/")[1]);
  } catch {
    return true;
  }
}

export default function Telemetry() {
  return (
    <>
      <Analytics
        beforeSend={(event) => (isPrivateUrl(event.url) ? null : event)}
      />
      <SpeedInsights
        beforeSend={(event) => (isPrivateUrl(event.url) ? null : event)}
      />
    </>
  );
}
