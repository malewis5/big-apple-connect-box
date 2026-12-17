import {
  constantTimeEquals,
  extractBearerToken,
  hashToken,
} from "./model.ts";
import { ConflictError, type MeasurementsStore } from "./store.ts";
import {
  isValidViewToken,
  MAX_BODY_BYTES,
  parseDaysParam,
  parseIngestBatch,
  parseProvisionBox,
  ValidationError,
} from "./validate.ts";

export interface HandlerContext {
  store: MeasurementsStore | null;
  provisionApiKey?: string;
  now?: () => Date;
}

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds maximum size of ${MAX_BODY_BYTES} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

class UnsupportedMediaTypeError extends Error {
  constructor() {
    super("Content-Type must be application/json");
    this.name = "UnsupportedMediaTypeError";
  }
}

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
};

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(body, {
    status,
    headers: { ...NO_STORE_HEADERS, ...extraHeaders },
  });
}

function errorResponse(
  message: string,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse({ error: message }, status, extraHeaders);
}

function unauthorizedResponse(): Response {
  return errorResponse("Unauthorized", 401, { "WWW-Authenticate": "Bearer" });
}

function isJsonMediaType(header: string | null): boolean {
  if (!header) return false;
  const mediaType = header.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

async function readJsonBody(request: Request): Promise<unknown> {
  if (!isJsonMediaType(request.headers.get("content-type"))) {
    throw new UnsupportedMediaTypeError();
  }

  const contentLength = request.headers.get("content-length");
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
  }

  if (!request.body) {
    throw new ValidationError("Request body is required");
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new PayloadTooLargeError();
    }
    chunks.push(value);
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(combined);
  } catch {
    throw new ValidationError("Request body must be valid UTF-8");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError("Request body must be valid JSON");
  }
}

export async function handleProvisionBox(
  request: Request,
  ctx: HandlerContext,
): Promise<Response> {
  if (!ctx.provisionApiKey) {
    return errorResponse("Provisioning API is not configured", 503);
  }

  const bearer = extractBearerToken(request.headers.get("authorization"));
  if (!bearer || !constantTimeEquals(bearer, ctx.provisionApiKey)) {
    return unauthorizedResponse();
  }

  if (!ctx.store) {
    return errorResponse("Measurements database is not configured", 503);
  }

  try {
    const body = await readJsonBody(request);
    const input = parseProvisionBox(body);
    const box = await ctx.store.provisionBox(input, ctx.now?.());
    return jsonResponse(
      {
        box_id: box.box_id,
        development: box.development,
        isp: box.isp,
        created_at: box.created_at,
      },
      201,
    );
  } catch (err) {
    if (err instanceof UnsupportedMediaTypeError) {
      return errorResponse(err.message, 415);
    }
    if (err instanceof PayloadTooLargeError) {
      return errorResponse(err.message, 413);
    }
    if (err instanceof ValidationError) {
      return errorResponse(err.message, 400);
    }
    if (err instanceof ConflictError) {
      return errorResponse(err.message, 409);
    }
    console.error("handleProvisionBox error");
    return errorResponse("Internal server error", 500);
  }
}

// The Pi polls without sending measurements or updating the check-in time.
export async function handleUploadPolicy(request: Request, ctx: HandlerContext) {
  const bearer = extractBearerToken(request.headers.get("authorization"));
  if (!bearer) return unauthorizedResponse();
  if (!ctx.store) return errorResponse("Upload policy unavailable", 503);
  try {
    const permission = await ctx.store.uploadPolicy(hashToken(bearer));
    return permission === null ? unauthorizedResponse() : jsonResponse(permission, 200);
  } catch {
    return errorResponse("Upload policy unavailable", 503);
  }
}

export async function handleIngest(
  request: Request,
  ctx: HandlerContext,
): Promise<Response> {
  if (!ctx.store) {
    return errorResponse("Measurements database is not configured", 503);
  }

  const bearer = extractBearerToken(request.headers.get("authorization"));
  if (!bearer) {
    return unauthorizedResponse();
  }

  // Authenticate before reading or validating up to 512 KiB of request body.
  const tokenHash = hashToken(bearer);
  try {
    const permission = await ctx.store.uploadPolicy(tokenHash);
    if (permission === null) return unauthorizedResponse();
    if (permission.upload_since === null) return errorResponse("Uploads disabled", 403);
  } catch {
    console.error("handleIngest auth lookup error");
    return errorResponse("Internal server error", 500);
  }

  let batch;
  try {
    const body = await readJsonBody(request);
    batch = parseIngestBatch(body);
  } catch (err) {
    if (err instanceof UnsupportedMediaTypeError) {
      return errorResponse(err.message, 415);
    }
    if (err instanceof PayloadTooLargeError) {
      return errorResponse(err.message, 413);
    }
    if (err instanceof ValidationError) {
      return errorResponse(err.message, 400);
    }
    console.error("handleIngest parse error");
    return errorResponse("Internal server error", 500);
  }

  try {
    const result = await ctx.store.ingestByTokenHash(
      tokenHash,
      batch,
      ctx.now?.(),
    );
    if (!result) return errorResponse("Outside upload window", 403);
    return jsonResponse(result, 200);
  } catch {
    console.error("handleIngest write error");
    return errorResponse("Internal server error", 500);
  }
}

export async function handleGetBoxView(
  request: Request,
  viewToken: string,
  ctx: HandlerContext,
): Promise<Response> {
  if (!ctx.store) {
    return errorResponse("Measurements database is not configured", 503);
  }

  if (!isValidViewToken(viewToken)) {
    return errorResponse("Box not found", 404);
  }

  let days: number;
  try {
    const url = new URL(request.url);
    days = parseDaysParam(url.searchParams.get("days"));
  } catch (err) {
    if (err instanceof ValidationError) {
      return errorResponse(err.message, 400);
    }
    console.error("handleGetBoxView parse error:", err);
    return errorResponse("Internal server error", 500);
  }

  try {
    const data = await ctx.store.getBoxViewByTokenHash(
      hashToken(viewToken),
      days,
      ctx.now?.(),
    );
    if (!data) {
      return errorResponse("Box not found", 404);
    }
    return jsonResponse(data, 200);
  } catch {
    console.error("handleGetBoxView error");
    return errorResponse("Internal server error", 500);
  }
}

export async function handleDeleteBoxView(
  viewToken: string,
  ctx: HandlerContext,
): Promise<Response> {
  if (!ctx.store) {
    return errorResponse("Measurements database is not configured", 503);
  }

  if (!isValidViewToken(viewToken)) {
    return errorResponse("Box not found", 404);
  }

  try {
    const deleted = await ctx.store.deleteBoxByViewTokenHash(
      hashToken(viewToken),
    );
    if (!deleted) {
      return errorResponse("Box not found", 404);
    }
    return new Response(null, { status: 204, headers: NO_STORE_HEADERS });
  } catch {
    console.error("handleDeleteBoxView error");
    return errorResponse("Internal server error", 500);
  }
}
