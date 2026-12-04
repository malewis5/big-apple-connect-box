import { NextResponse, type NextRequest } from "next/server";

// Vercel Trusted Sources bypasses Deployment Protection at the project level
// (not per-path). Reject requests carrying x-vercel-trusted-oidc-idp-token
// outside /api/ci/. Verify in the live S5 smoke test that Vercel forwards this
// header to the function; if Vercel strips it, add Sign in with Vercel for
// admin routes.
export function proxy(request: NextRequest) {
  if (request.nextUrl.pathname.startsWith("/api/ci/")) {
    return NextResponse.next();
  }
  if (request.headers.has("x-vercel-trusted-oidc-idp-token")) {
    return NextResponse.json(
      { error: "CI_TOKEN_NOT_ALLOWED_ON_ADMIN_ROUTE" },
      { status: 403 },
    );
  }
  return NextResponse.next();
}
