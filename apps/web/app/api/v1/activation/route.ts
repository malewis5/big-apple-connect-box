import { handleActivation } from "@/lib/measurements/handlers";
import { getMeasurementsStore } from "@/lib/measurements/postgres-store";

export async function POST(request: Request) {
  return handleActivation(request, { store: getMeasurementsStore() });
}
