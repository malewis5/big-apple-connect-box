import { BlobNotFoundError, head, issueSignedToken } from "@vercel/blob";
import { createNeonDb, type FleetDb } from "@bac/fleet-db";

let cachedDb: FleetDb | null = null;

export function getCiDb(): FleetDb {
  if (!cachedDb) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error("DATABASE_URL is not configured");
    }
    cachedDb = createNeonDb(url);
  }
  return cachedDb;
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
