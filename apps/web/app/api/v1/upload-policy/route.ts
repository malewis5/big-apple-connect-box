import { handleUploadPolicy } from "@/lib/measurements/handlers";
import { getMeasurementsStore } from "@/lib/measurements/postgres-store";

export async function POST(request: Request) {
  return handleUploadPolicy(request, { store: getMeasurementsStore() });
}
