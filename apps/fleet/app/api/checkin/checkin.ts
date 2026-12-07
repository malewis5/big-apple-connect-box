import { readBody, verifyBox } from "../auth.ts";
import { ERRORS, type Checkin, type FleetStore, type Health } from "../../fleet-store.ts";

// A box's check-in, about once an hour: what version it runs, how long it has
// been up, how its last update went, and a few numbers on how it is doing.
// The only headers read are the content type and the three of the signature,
// so the sender's internet address and program name never reach the store or
// a log of ours.

// What a box says about its last update: nothing before the first one, or one
// of its ten phrases. No other words are taken, so none can spell a name, a
// street or an address. "waiting" is a box that has seen a new release and is
// waiting for its turn to install it.
const RESULTS = new Set([
  "",
  "up to date",
  "updated",
  "waiting",
  "check failed",
  "fetch failed",
  "verify failed",
  "selftest failed",
  "install failed",
  "skipped",
  "rolled back",
]);

// Ten years, in seconds.
const LONGEST = 315_360_000;
// A body is two kilobytes at the most.
export const MOST_BYTES = 2048;

const whole = (value: unknown, most: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= most;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// True if the object has these names and no others. Those in `maybe` may be
// missing.
const only = (value: Record<string, unknown>, names: string[], maybe: string[] = []) =>
  Object.keys(value).every((name) => names.includes(name) || maybe.includes(name)) &&
  names.every((name) => name in value);

function health(value: unknown): Health | null | undefined {
  if (value === null) return null;
  const names = ["pings_24h", "last_ping_age_s", "last_scan_age_s", "last_scan_passed", "db_mb", "last_error"];
  if (!isObject(value) || !only(value, names)) return undefined;
  const { pings_24h, last_ping_age_s, last_scan_age_s, last_scan_passed, db_mb, last_error } = value;
  if (!whole(pings_24h, 10_000_000) || !whole(db_mb, 10_000_000)) return undefined;
  // The two ages are a number of seconds, or null before the first success.
  if (last_ping_age_s !== null && !whole(last_ping_age_s, LONGEST)) return undefined;
  if (last_scan_age_s !== null && !whole(last_scan_age_s, LONGEST)) return undefined;
  if (last_scan_passed !== null && typeof last_scan_passed !== "boolean") return undefined;
  if (typeof last_error !== "string" || !(ERRORS as readonly string[]).includes(last_error)) return undefined;
  return { pings_24h, last_ping_age_s, last_scan_age_s, last_scan_passed, db_mb, last_error: last_error as Health["last_error"] };
}

// The body as a check-in, or null unless it is exactly the fields a box
// sends, each of the right type and size. The box's name is not among them: it
// is the hash of the key that signed the request.
export function parse(text: string): Checkin | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(body) || !only(body, ["version", "uptime_s", "last_result"], ["health"])) return null;
  const { version, uptime_s, last_result } = body;
  if (typeof version !== "string" || !/^v\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(version)) return null;
  if (!whole(uptime_s, LONGEST)) return null;
  if (typeof last_result !== "string" || !RESULTS.has(last_result)) return null;
  // A box with no health.json yet leaves the part out or sends null.
  const kept = body.health === undefined ? null : health(body.health);
  if (kept === undefined) return null;
  return { version, uptime_s, last_result, health: kept };
}

// Answers 204 for a box that is approved and 202 for one that waits to be,
// when the check-in is saved. 413 is a body over 2 KB, 401 a signature that
// is missing, old or wrong, 400 any other body or one not sent as JSON, and
// 503 a store that could not take it. A box can try again in an hour.
export async function checkin(request: Request, store: FleetStore, now = Date.now()) {
  const bytes = await readBody(request, MOST_BYTES);
  if (!bytes) return new Response(null, { status: 413 });
  const who = verifyBox(request, bytes, now);
  if (!who) return new Response(null, { status: 401 });
  // A web page can't make its visitors' browsers send this type unasked.
  const body =
    request.headers.get("content-type") === "application/json" ? parse(new TextDecoder().decode(bytes)) : null;
  if (!body) return new Response(null, { status: 400 });
  try {
    const kept = await store.checkin(who, body, new Date(now));
    return new Response(null, { status: kept === "approved" ? 204 : 202 });
  } catch {
    return new Response(null, { status: 503 });
  }
}
