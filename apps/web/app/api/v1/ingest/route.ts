import { handleIngest } from "@/lib/measurements/handlers";
import { getMeasurementsStore } from "@/lib/measurements/postgres-store";

export async function POST(request: Request) {
  return handleIngest(request, {
    store: getMeasurementsStore(),
  });
}
