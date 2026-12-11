import {
  handleDeleteBoxView,
  handleGetBoxView,
} from "@/lib/measurements/handlers";
import { getMeasurementsStore } from "@/lib/measurements/postgres-store";

export async function GET(
  request: Request,
  context: { params: Promise<{ viewToken: string }> },
) {
  const { viewToken } = await context.params;
  return handleGetBoxView(request, viewToken, {
    store: getMeasurementsStore(),
  });
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ viewToken: string }> },
) {
  const { viewToken } = await context.params;
  return handleDeleteBoxView(viewToken, {
    store: getMeasurementsStore(),
  });
}
