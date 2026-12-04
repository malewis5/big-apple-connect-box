import { issueSignedToken, presignUrl } from "@vercel/blob";
import { createVercelAdapter, vercelAdapter } from "@flags-sdk/vercel";
import { flag } from "flags/next";
import { createNeonDb, type FleetDb } from "@bac/fleet-db";
import { DEFAULT_CHECKIN_INTERVAL_S } from "@bac/fleet-protocol";
import type { CheckinDeps, CheckinFlags } from "./handlers";

// 2h15m signed GET TTL aligned with the agent's 2-hour download cap (S1/S3).
const BUNDLE_URL_TTL_MS = 135 * 60 * 1000;

let cachedDb: FleetDb | null = null;

function getDb(): FleetDb {
  if (!cachedDb) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error("DATABASE_URL is not configured");
    }
    cachedDb = createNeonDb(url);
  }
  return cachedDb;
}

const flagsAdapter = process.env.FLEET_FLAGS_PROJECT_ID
  ? createVercelAdapter({ projectId: process.env.FLEET_FLAGS_PROJECT_ID })
  : vercelAdapter;

// Omit defaultValue on ota-paused so adapter/OIDC errors throw instead of
// silently failing open to false.
const otaPausedFlag = flag<boolean>({
  key: "ota-paused",
  adapter: flagsAdapter(),
});

const checkinIntervalFlag = flag<number>({
  key: "checkin-interval-s",
  defaultValue: DEFAULT_CHECKIN_INTERVAL_S,
  adapter: flagsAdapter(),
});

async function getFlags(): Promise<CheckinFlags> {
  let otaPaused = true;
  try {
    const evaluated = await otaPausedFlag();
    otaPaused = evaluated !== false;
  } catch (err) {
    console.error("Failed to evaluate ota-paused flag; failing closed (paused)", err);
  }

  let checkinIntervalS = DEFAULT_CHECKIN_INTERVAL_S;
  try {
    checkinIntervalS = await checkinIntervalFlag();
  } catch (err) {
    console.error("Failed to evaluate checkin-interval-s flag; using default", err);
  }

  return { otaPaused, checkinIntervalS };
}

async function signBundleUrl(pathname: string, nowMs: number): Promise<string> {
  const validUntil = nowMs + BUNDLE_URL_TTL_MS;
  const token = await issueSignedToken({
    pathname,
    operations: ["get"],
    validUntil,
  });
  const { presignedUrl } = await presignUrl(token, {
    operation: "get",
    pathname,
    access: "private",
    validUntil,
  });
  return presignedUrl;
}

export function getRuntimeDeps(): CheckinDeps {
  return {
    db: getDb(),
    signBundleUrl,
    getFlags,
  };
}
