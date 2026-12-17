import { currentUserId } from "@/lib/auth/server";
import { getMeasurementsStore } from "@/lib/measurements/postgres-store";
import { parseDaysParam, ValidationError } from "@/lib/measurements/validate";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(
  request: Request,
  { params }: { params: Promise<{ boxId: string }> },
) {
  const userId = await currentUserId();
  if (!userId) return new Response(null, { status: 401, headers });

  const { boxId } = await params;
  try {
    const days = parseDaysParam(new URL(request.url).searchParams.get("days"));
    const store = getMeasurementsStore();
    if (!store) return new Response(null, { status: 503, headers });
    const report = await store.getOwnedBoxReport(userId, boxId, days);
    // Missing and unowned boxes are indistinguishable.
    if (!report) return new Response(null, { status: 404, headers });
    return Response.json(report, { headers });
  } catch (error) {
    return new Response(null, { status: error instanceof ValidationError ? 400 : 503, headers });
  }
}
