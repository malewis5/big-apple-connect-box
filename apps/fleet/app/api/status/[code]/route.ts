import { getStore } from "../../../store.ts";
import { boxStatus } from "./status.ts";

export async function GET(_request: Request, { params }: RouteContext<"/api/status/[code]">) {
  const { code } = await params;
  return boxStatus(code, (normalized) => getStore().boxBySetupCode(normalized));
}
