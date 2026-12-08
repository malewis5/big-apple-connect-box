import { toNextJsHandler } from "better-auth/next-js";
import { getAuth } from "../../../../lib/auth.ts";

// Better Auth's own addresses: sign-in, sign-out, the session. Sign-up is off
// (app/auth.ts). Reached without a session, as sign-in has to be. The boxes do
// not come here; they post to /api/checkin and /api/upload with a signature.
export const GET = (request: Request) => toNextJsHandler(getAuth()).GET(request);
export const POST = (request: Request) => toNextJsHandler(getAuth()).POST(request);
