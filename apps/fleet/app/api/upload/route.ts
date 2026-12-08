import { getStore } from "../../get-store.ts";
import { keepBatch } from "./blob.ts";
import { upload } from "./upload.ts";

// A box's batch of measurements, from an approved box only, kept in the
// private Blob store with the deployment's OIDC token. Like the check-in it is
// let in by the box's signature and not by a sign-in.
export const POST = (request: Request) => upload(request, getStore(), keepBatch());
