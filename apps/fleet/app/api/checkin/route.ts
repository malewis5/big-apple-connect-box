import { getStore } from "../../get-store.ts";
import { checkin } from "./checkin.ts";

// POST is the only method here; Next.js answers the others with 405.
export const POST = (request: Request) => checkin(request, getStore());
