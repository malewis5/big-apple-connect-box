import { handleCheckin } from "../../../src/lib/handlers";
import { getRuntimeDeps } from "../../../src/lib/runtime";

export async function POST(req: Request): Promise<Response> {
  return handleCheckin(req, getRuntimeDeps());
}
