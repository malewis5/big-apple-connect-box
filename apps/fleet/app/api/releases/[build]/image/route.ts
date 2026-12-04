import { eq } from "drizzle-orm";
import { releases } from "@bac/fleet-db";
import { MAX_INT32 } from "@bac/fleet-protocol";
import { getFleetDb, signImageDownloadUrl } from "../../../../../src/lib/runtime";

export async function GET(
  _req: Request,
  context: { params: Promise<{ build: string }> },
): Promise<Response> {
  const { build: rawBuild } = await context.params;
  const build = Number(rawBuild);
  if (!Number.isInteger(build) || build < 1 || build > MAX_INT32) {
    return Response.json({ error: "INVALID_BUILD" }, { status: 400 });
  }

  const db = getFleetDb();
  const [rel] = await db
    .select({ imagePath: releases.imagePath })
    .from(releases)
    .where(eq(releases.build, build))
    .limit(1);

  if (!rel) {
    return Response.json({ error: "NOT_FOUND" }, { status: 404 });
  }

  const signedUrl = await signImageDownloadUrl(rel.imagePath);
  return Response.redirect(signedUrl, 302);
}
