import { toNextJsHandler } from "better-auth/next-js";
import { authReady } from "../../../../lib/auth.ts";

// Better Auth's own addresses: sign-in, sign-out, the session. Sign-up is off
// (lib/auth.ts). Reached without a session, as sign-in has to be. The boxes do
// not come here; they post to /api/checkin and /api/upload with a signature.
export const GET = async (request: Request) => toNextJsHandler(await authReady()).GET(request);
export const POST = async (request: Request) => toNextJsHandler(await authReady()).POST(request);
