import { isIPv6 } from "node:net";
import { signedBody } from "../signed.ts";
import { DIAG_SUBSYSTEMS, MOST_DIAG_UPLOAD, hourOf, type DiagnosticInput, type FleetStore } from "../../model.ts";

// A box's faults since it last sent them, about once an hour: a few counted,
// scrubbed entries (apps/box/diag). Only an approved box may send them, and
// only the content type and the signature's headers are read.

// A body is eight kilobytes at the most.
const MOST_BYTES = 8192;
const MOST_MESSAGE = 200;
const MOST_SITE = 120;

const VERSION = /^v\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const CODE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
// A module-relative "file.go:line", or up to three of them for a panic.
const FRAME = String.raw`[A-Za-z0-9_][\w./-]*\.go:\d{1,6}`;
const SITE = new RegExp(`^${FRAME}(?:,${FRAME}){0,2}$`);
const HOUR = /^\d{4}-\d{2}-\d{2}T\d{2}:00:00Z$/;
const BREAK = /[\p{Cc}\u2028\u2029]/u;

// The box scrubs each message; the same pass again here, so an address that
// slipped past an old box is still never kept.
const MAC = /\b[0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}\b/gi;
const IPV6 = /[0-9a-f.]*:[0-9a-f.]*:[0-9a-f:.]*(?:%[0-9a-z-]+)?/gi;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const REDACTED = "[redacted]";
// The longest IPv6 address with a zone, as text.
const MOST_ADDRESS = 64;

// The IPv6 addresses in each run of hex digits, colons and dots IPV6 finds,
// redacted leftmost longest first, so a port, label or dots around one stay:
// "addr:[redacted]:443".
function scrubIPv6(s: string) {
  let out = "";
  let last = 0;
  for (const { 0: run, index: start } of s.matchAll(IPV6)) {
    for (let i = start; i < start + run.length; i++) {
      const j = addressEnd(s, i, start + run.length);
      if (!j) continue;
      out += s.slice(last, i) + REDACTED;
      last = j;
      i = j - 1;
    }
  }
  return out + s.slice(last);
}

const word = (c = "") => /^\w$/.test(c);
// Three groups or more, not counting the zone: plainly an address, not a word's "d::".
const plain = (address: string) => address.split("%")[0].split(/[:.]/).filter(Boolean).length >= 3;

// Where an IPv6 address that starts at i, in a run that ends at end, stops
// being redacted, or 0 when none starts there. Only an address with three
// groups or more may touch a word ("addr2001:db8::1ms"), so "std::vector" and
// "failed::" stay. One with "::" takes the rest of the run but one ending mark
// ("fe80::1: refused"), as only IPv6 writes "::", even an overlong
// "2001:db8::aa:bb:cc:dd:ee:ff".
function addressEnd(s: string, i: number, end: number) {
  const glued = word(s[i - 1]);
  for (let j = Math.min(end, i + MOST_ADDRESS); j > i + 1; j--) {
    const address = s.slice(i, j);
    if (!isIPv6(address) || ((glued || word(s[j])) && !plain(address))) continue;
    if (!address.includes("::")) return j;
    return end > j && /[:.]/.test(s[end - 1]) ? end - 1 : end;
  }
  return 0;
}

export function scrub(message: string) {
  const text = scrubIPv6(message)
    // IPv6 goes first, so a MAC-shaped tail can't leave its prefix behind.
    .replace(MAC, REDACTED)
    .replace(IPV4, REDACTED);
  return text.length <= MOST_MESSAGE ? text : text.slice(0, MOST_MESSAGE).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
}

const whole = (value: unknown, least: number, most: number): value is number =>
  Number.isInteger(value) && (value as number) >= least && (value as number) <= most;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const only = (value: Record<string, unknown>, names: string[], maybe: string[] = []) =>
  Object.keys(value).every((name) => names.includes(name) || maybe.includes(name)) &&
  names.every((name) => name in value);

// A number the box may leave out: null when missing or 0 (Go omits zeros),
// undefined when it is not a whole number in range.
const optional = (value: unknown, least: number, most: number) =>
  value === undefined || value === 0 ? null : whole(value, least, most) ? value : undefined;

function entry(value: unknown): DiagnosticInput | null {
  if (!isObject(value) || !only(value, ["code", "subsystem", "message", "count", "last_hour"], ["site", "http_status", "exit_code"])) return null;
  const { code, subsystem, message, site = "", count, last_hour } = value;
  const [http_status, exit_code] = [optional(value.http_status, 100, 599), optional(value.exit_code, 0, 255)];
  if (typeof code !== "string" || code.length > 64 || !CODE.test(code)) return null;
  if (!DIAG_SUBSYSTEMS.some((name) => name === subsystem)) return null;
  if (typeof message !== "string" || message.length > MOST_MESSAGE || BREAK.test(message)) return null;
  if (typeof site !== "string" || site.length > MOST_SITE || (site && !SITE.test(site))) return null;
  if (http_status === undefined || exit_code === undefined || !whole(count, 1, 100_000)) return null;
  if (typeof last_hour !== "string" || !HOUR.test(last_hour) || !(Date.parse(last_hour) >= 0) || hourOf(new Date(last_hour)) !== last_hour) return null;
  return { code, subsystem: subsystem as DiagnosticInput["subsystem"], message: scrub(message), site, http_status, exit_code, count, last_hour };
}

// The body as a version and 1 to 16 entries, or null unless it is exactly the
// fields a box sends, each of the right type and size.
function parse(text: string) {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(body) || !only(body, ["version", "entries"])) return null;
  const { version, entries } = body;
  if (typeof version !== "string" || !VERSION.test(version)) return null;
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > MOST_DIAG_UPLOAD) return null;
  const kept = entries.map(entry);
  return kept.every((e): e is DiagnosticInput => e !== null) ? { version, entries: kept } : null;
}

// Answers 204 when the entries are saved. 413 is a body over 8 KB, 401 a
// signature that is missing, old or wrong, 400 any other body or one not sent
// as JSON, 403 a box that is not approved and 503 a store that could not take
// it. The box keeps its entries until it gets a 204.
export async function diagnostics(request: Request, store: FleetStore, now = Date.now()) {
  const signed = await signedBody(request, MOST_BYTES, now);
  if (signed instanceof Response) return signed;
  const { bytes, who } = signed;
  const body =
    request.headers.get("content-type") === "application/json" ? parse(new TextDecoder().decode(bytes)) : null;
  if (!body) return new Response(null, { status: 400 });
  try {
    if (!(await store.isApproved(who.key))) return new Response(null, { status: 403 });
    await store.recordDiagnostics(who.key, body.version, body.entries, new Date(now));
    return new Response(null, { status: 204 });
  } catch {
    return new Response(null, { status: 503 });
  }
}
