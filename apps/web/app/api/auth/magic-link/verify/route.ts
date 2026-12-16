import { getAuth } from "@/lib/auth/server";

// Only the emailed verification link needs a public Better Auth handler.
// Requests for new links and sign-out use Server Actions.
export async function GET(request: Request) {
  const auth = getAuth();
  if (!auth) return new Response(null, { status: 503 });
  return auth.handler(request);
}
