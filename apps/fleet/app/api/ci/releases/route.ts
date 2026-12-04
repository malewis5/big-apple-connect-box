import { handleCiRegisterRelease } from "../../../../src/lib/ci-handlers";
import { getFleetDb, headPrivateBlob } from "../../../../src/lib/runtime";

export async function POST(req: Request): Promise<Response> {
  return handleCiRegisterRelease(req, {
    db: getFleetDb(),
    headBlob: headPrivateBlob,
  });
}
