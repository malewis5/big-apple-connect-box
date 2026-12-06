import { createHash } from "node:crypto";

// A box's check-in: four facts about itself, posted about once an hour. Three
// are kept, under a hash of the box's id. Nothing here reads a header, so the
// sender's internet address and program name never reach the store or a log.

export type Box = { version: string; uptime_s: number; last_result: string };

// The body as a check-in, or null unless it is exactly the four fields the
// box sends, each of the right type and size.
function parse(text: string): ({ id: string } & Box) | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Object.keys(body).length !== 4) return null;
  const { id, version, uptime_s, last_result } = body as Record<string, unknown>;
  if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) return null;
  if (typeof version !== "string" || !/^v\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version)) return null;
  if (typeof uptime_s !== "number" || !Number.isSafeInteger(uptime_s) || uptime_s < 0) return null;
  // One of the box's fixed phrases. Letters and spaces can't spell an
  // internet address, a hardware address or a serial number.
  if (typeof last_result !== "string" || !/^[a-z ]{0,40}$/.test(last_result)) return null;
  return { id, version, uptime_s, last_result };
}

// Answers 204 once the check-in is saved, 400 for any other body or one over
// 1 KB, and 503 when `save` says the store is full. `save` never gets the id.
export async function checkin(request: Request, save: (key: string, box: Box) => Promise<boolean>) {
  const bytes = await request.arrayBuffer();
  const body = bytes.byteLength <= 1024 ? parse(new TextDecoder().decode(bytes)) : null;
  if (!body) return new Response(null, { status: 400 });
  const { id, ...box } = body;
  const saved = await save(createHash("sha256").update(id).digest("hex"), box);
  return new Response(null, { status: saved ? 204 : 503 });
}
