import { createHash } from "node:crypto";

// A box's check-in: four facts about itself, posted about once an hour. Three
// are kept, under a hash of the box's id. The only header read here is the
// content type, so the sender's internet address and program name never reach
// the store or a log of ours.

export type Box = { version: string; uptime_s: number; last_result: string };

// What a box says about its last update: nothing before the first one, or one
// of its nine phrases. No other words are taken, so none can spell a name, a
// street or an address.
const RESULTS = new Set([
  "",
  "up to date",
  "updated",
  "check failed",
  "fetch failed",
  "verify failed",
  "selftest failed",
  "install failed",
  "skipped",
  "rolled back",
]);

// Ten years, in seconds.
const LONGEST_UPTIME = 315_360_000;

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
  if (typeof uptime_s !== "number" || !Number.isInteger(uptime_s) || uptime_s < 0 || uptime_s > LONGEST_UPTIME)
    return null;
  if (typeof last_result !== "string" || !RESULTS.has(last_result)) return null;
  // Whole hours only. To the second, two looks at the store an hour apart
  // would give each box's exact time between check-ins, and the host's own
  // list of requests has the same for each sender's address.
  return { id, version, uptime_s: uptime_s - (uptime_s % 3600), last_result };
}

// Answers 204 once the check-in is saved, 400 for any other body, one over
// 1 KB or one not sent as JSON, and 503 when `save` says the store is full. `save` never gets the id.
export async function checkin(request: Request, save: (key: string, box: Box) => Promise<boolean>) {
  // A web page can't make its visitors' browsers send this type unasked.
  const json = request.headers.get("content-type") === "application/json";
  const bytes = await request.arrayBuffer();
  const body = json && bytes.byteLength <= 1024 ? parse(new TextDecoder().decode(bytes)) : null;
  if (!body) return new Response(null, { status: 400 });
  const { id, ...box } = body;
  const saved = await save(createHash("sha256").update(id).digest("hex"), box);
  return new Response(null, { status: saved ? 204 : 503 });
}
