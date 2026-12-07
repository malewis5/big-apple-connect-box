import { put } from "@vercel/blob";
import { getStore } from "../../get-store.ts";
import { upload } from "./upload.ts";

// The store is private and is reached with the deployment's OIDC token, not a
// read-write token: the SDK uses BLOB_STORE_ID and VERCEL_OIDC_TOKEN when it
// is given no token. A random suffix keeps a batch from replacing another.
export const POST = (request: Request) =>
  upload(request, getStore(), async (path, body) => {
    await put(path, Buffer.from(body), { access: "private", addRandomSuffix: true, contentType: "application/gzip" });
  });
