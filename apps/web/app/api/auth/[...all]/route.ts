import { toNextJsHandler } from "better-auth/next-js";
import { auth } from "@/lib/auth/server";

// Keep the site usable without auth configuration, but never fall back to
// in-memory accounts or a development secret.
const unavailable = async () => new Response(null, { status: 503 });
export const { GET, POST } = toNextJsHandler(auth ?? unavailable);
