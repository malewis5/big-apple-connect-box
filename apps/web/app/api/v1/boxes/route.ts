import { handleProvisionBox } from "@/lib/measurements/handlers";
import { getMeasurementsStore } from "@/lib/measurements/postgres-store";

export async function POST(request: Request) {
  return handleProvisionBox(request, {
    store: getMeasurementsStore(),
    provisionApiKey: process.env.PROVISION_API_KEY,
  });
}
