import { put } from "@vercel/blob";
import type { Keep } from "./upload.ts";

// Keeps a batch in the private Vercel Blob store connected to the project. The
// SDK is given no token: with BLOB_STORE_ID and the deployment's
// VERCEL_OIDC_TOKEN it signs in as the deployment. (A BLOB_READ_WRITE_TOKEN,
// if one is still in the environment, would win over that, so revoke it.)
//
// The path holds the hash of the file, so a file sent again is written over
// itself, with the same bytes, and nothing is added. No random suffix.
type Options = { access: "private"; addRandomSuffix: false; allowOverwrite: true; contentType: string };
export type Put = (path: string, body: Buffer, options: Options) => Promise<unknown>;

export const keepBatch =
  (store: Put = put): Keep =>
  async (path, body) => {
    await store(path, Buffer.from(body), {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: "application/gzip",
    });
  };
