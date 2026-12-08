import { getStore } from "../../store.ts";
import { diagnostics } from "./diagnostics.ts";

// POST is the only method here; Next.js answers the others with 405.
export const POST = (request: Request) => diagnostics(request, getStore());
