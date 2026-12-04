import { BlobNotFoundError, head, issueSignedToken, presignUrl } from "@vercel/blob";
import { createVercelAdapter } from "@flags-sdk/vercel";
import { flag } from "flags/next";
import { createNeonDb, type FleetDb } from "@bac/fleet-db";

const IMAGE_DOWNLOAD_TTL_MS = 10 * 60 * 1000;

let cachedDb: FleetDb | null = null;

export function getFleetDb(): FleetDb {
  if (!cachedDb) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error("DATABASE_URL is not configured");
    }
    cachedDb = createNeonDb(url);
  }
  return cachedDb;
}

// Single source of truth: ota-paused lives on big-apple-connect-checkin and is
// read here via Vercel Flags Project Connections (CHECKIN_FLAGS_PROJECT_ID).
export type OtaBannerState = "running" | "paused" | "unknown";

const checkinFlagsProjectId = process.env.CHECKIN_FLAGS_PROJECT_ID;
const otaPausedFlag = checkinFlagsProjectId
  ? flag<boolean>({
      key: "ota-paused",
      adapter: createVercelAdapter({ projectId: checkinFlagsProjectId })(),
    })
  : null;

export async function readOtaPausedBanner(): Promise<OtaBannerState> {
  if (!otaPausedFlag) {
    return "unknown";
  }
  try {
    const val = await otaPausedFlag();
    if (val === true) return "paused";
    if (val === false) return "running";
    return "unknown";
  } catch (err) {
    console.error("Failed to read ota-paused flag from checkin project:", err);
    return "unknown";
  }
}

export async function issueCiUploadToken(params: {
  pathname: string;
  validUntil: number;
  maximumSizeInBytes: number;
}) {
  return issueSignedToken({
    pathname: params.pathname,
    operations: ["put"],
    validUntil: params.validUntil,
    maximumSizeInBytes: params.maximumSizeInBytes,
  });
}

export async function headPrivateBlob(pathname: string): Promise<{ size: number } | null> {
  try {
    const meta = await head(pathname);
    return { size: meta.size };
  } catch (err) {
    if (err instanceof BlobNotFoundError) {
      return null;
    }
    throw err;
  }
}

export async function signImageDownloadUrl(pathname: string): Promise<string> {
  const validUntil = Date.now() + IMAGE_DOWNLOAD_TTL_MS;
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
