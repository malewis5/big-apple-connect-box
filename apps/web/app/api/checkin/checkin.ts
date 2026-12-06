import { createHash } from "node:crypto";

// A box's check-in: five facts about itself, posted about once an hour. Four
// are kept, under a hash of the box's id. Nothing here reads a header, so the
// sender's internet address and program name never reach the store or a log.

export type Box = { version: string; arch: string; uptime_s: number; last_result: string };

// A real body is under 250 bytes.
const MAX_BYTES = 1024;

// The body as a check-in, or null unless it is exactly the five fields the
// box sends, each of the right type and size. Five keys, all five named
// below, leaves no room for an extra one.
function parse(text: string): ({ id: string } & Box) | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null || Object.keys(body).length !== 5) return null;
  const { id, version, arch, uptime_s, last_result } = body as Record<string, unknown>;
  if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) return null;
  if (typeof version !== "string" || !/^v\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version)) return null;
  // The two kinds of processor a release is built for.
  if (arch !== "arm64" && arch !== "amd64") return null;
  if (typeof uptime_s !== "number" || !Number.isSafeInteger(uptime_s) || uptime_s < 0) return null;
  // Counted in characters, not UTF-16 units, the way the box counts them.
  if (typeof last_result !== "string" || [...last_result].length > 100) return null;
  return { id, version, arch, uptime_s, last_result };
}

// Answers 204 once the check-in is saved, and 400 for anything else. `save`
// gets sha256(id), never the id itself.
export async function checkin(request: Request, save: (key: string, box: Box) => Promise<void>) {
  const bytes = await request.arrayBuffer();
  const body = bytes.byteLength <= MAX_BYTES ? parse(new TextDecoder().decode(bytes)) : null;
  if (!body) return new Response(null, { status: 400 });
  const { id, ...box } = body;
  await save(createHash("sha256").update(id).digest("hex"), box);
  return new Response(null, { status: 204 });
}
