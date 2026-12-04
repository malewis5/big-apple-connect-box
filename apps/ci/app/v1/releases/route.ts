import { handleCiRegisterRelease } from "../../../src/lib/ci-handlers";
import { getCiDb, headPrivateBlob } from "../../../src/lib/runtime";

export async function POST(req: Request): Promise<Response> {
  return handleCiRegisterRelease(req, {
    db: getCiDb(),
    headBlob: headPrivateBlob,
  });
}
