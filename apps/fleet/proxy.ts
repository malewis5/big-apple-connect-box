import { getSessionCookie } from "better-auth/cookies";
import { NextResponse, type NextRequest } from "next/server";

// The optimistic check, as Better Auth's guide for Next.js has it: a request
// with no session cookie is sent to sign in, before any page is built. It looks
// only for the cookie, so it cannot tell a real session from a made-up one.
// The real check is in each page and server action (lib/session.ts), which
// ask Better Auth to verify the session before they read or change anything.
export function proxy(request: NextRequest) {
  if (!getSessionCookie(request)) return NextResponse.redirect(new URL("/sign-in", request.url));
  return NextResponse.next();
}

// Pages only. Left alone: Next.js's own addresses, files, /sign-in, and every
// address under /api: Better Auth, signed box requests, and public resident
// status (/api/status/[code]).
export const config = {
  matcher: ["/", "/((?!_next/|api/|sign-in|.*\\..*).*)"],
};
