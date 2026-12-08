import type { NextRequest } from "next/server";
import { fetchBoxStatus } from "../status.ts";

// The browser's way to ask about a box: the /b/[code] page polls this while
// it waits for the box to come online. It passes Fleet's answer through
// unchanged, and never caches it.
const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(_request: NextRequest, ctx: RouteContext<"/api/box-status/[code]">) {
  const { code } = await ctx.params;
  const result = await fetchBoxStatus(code);
  switch (result.kind) {
    case "found":
      return Response.json(result.status, { headers: NO_STORE });
    case "not_found":
      return Response.json({ error: "not_found" }, { status: 404, headers: NO_STORE });
    default:
      return Response.json({ error: "unavailable" }, { status: 503, headers: NO_STORE });
  }
}
