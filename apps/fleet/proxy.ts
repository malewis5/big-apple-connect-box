import { type NextRequest, NextResponse } from "next/server";
import { hasBox } from "./app/store";

// A page's status is fixed before the page can ask the store, so whether a
// box's page exists is settled here, ahead of it: 404 and nothing more for
// anything that isn't the hash of a box that has checked in.
export async function proxy(request: NextRequest) {
  const hash = request.nextUrl.pathname.slice("/box/".length);
  return (await hasBox(hash)) ? NextResponse.next() : new NextResponse(null, { status: 404 });
}

// Not for a link's prefetch, which fetches the frame and never the box.
export const config = {
  matcher: [{ source: "/box/:hash*", missing: [{ type: "header", key: "next-router-prefetch" }] }],
};
