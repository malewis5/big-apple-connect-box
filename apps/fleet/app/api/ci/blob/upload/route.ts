import { handleCiBlobUpload } from "../../../../../src/lib/ci-handlers";
import { issueCiUploadToken } from "../../../../../src/lib/runtime";

export async function POST(req: Request): Promise<Response> {
  return handleCiBlobUpload(req, {
    issueUploadToken: issueCiUploadToken,
  });
}
