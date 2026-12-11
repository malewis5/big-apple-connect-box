"use client";

import { Analytics } from "@vercel/analytics/next";
import { SpeedInsights } from "@vercel/speed-insights/next";

function isPrivateBoxUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).pathname.startsWith("/b/");
  } catch {
    return rawUrl.includes("/b/");
  }
}

export default function Telemetry() {
  return (
    <>
      <Analytics
        beforeSend={(event) => (isPrivateBoxUrl(event.url) ? null : event)}
      />
      <SpeedInsights
        beforeSend={(event) => (isPrivateBoxUrl(event.url) ? null : event)}
      />
    </>
  );
}
