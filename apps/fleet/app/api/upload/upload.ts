import { put } from "@vercel/blob";
import { sha256, signedBody } from "../signed.ts";
import type { FleetStore } from "../../model.ts";

// A box's batch of measurements, stripped of anything that names a person or
// a place, gzipped. Only an approved box may send one. It is kept as it came
// (the box strips it; the server only holds it), under the box's name and the
// hash of its bytes. The same bytes sent twice, as when a box that missed the
// answer sends them again, are one file, not two.

// A batch is half a megabyte at the most.
export const MOST_BYTES = 512 * 1024;

// Keeps a batch. In the app this is Vercel Blob, signed in with the
// deployment's OIDC token; the tests give it a list.
type Keep = (path: string, body: Uint8Array) => Promise<void>;

// Answers 204 when the batch is kept. 413 is a body over 512 KB, 401 a
// signature that is missing, old or wrong, 400 anything but a gzip file, 403 a
// box that is not approved and 503 a store that could not take it.
export async function upload(request: Request, store: FleetStore, keep: Keep = keepBatch, now = Date.now()) {
  const signed = await signedBody(request, MOST_BYTES, now);
  if (signed instanceof Response) return signed;
  const { bytes, who } = signed;
  // Gzip files begin with the two bytes 1f 8b.
  const gzip = request.headers.get("content-type") === "application/gzip" && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (!gzip) return new Response(null, { status: 400 });
  try {
    if (!(await store.isApproved(who.key))) return new Response(null, { status: 403 });
    await keep(`batches/${who.key}/${sha256(bytes)}.json.gz`, bytes);
    return new Response(null, { status: 204 });
  } catch {
    return new Response(null, { status: 503 });
  }
}

// Keeps a batch in the private Vercel Blob store connected to the project. The
// SDK is given no token: with BLOB_STORE_ID and the deployment's
// VERCEL_OIDC_TOKEN it signs in as the deployment. (A BLOB_READ_WRITE_TOKEN,
// if one is still in the environment, would win over that, so revoke it.)
//
// The path holds the hash of the file, so a file sent again is written over
// itself, with the same bytes, and nothing is added. No random suffix.
const privateGzip = { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/gzip" } as const;
type Put = (path: string, body: Buffer, options: typeof privateGzip) => Promise<unknown>;

export async function keepBatch(path: string, body: Uint8Array, store: Put = put) {
  await store(path, Buffer.from(body), privateGzip);
}
