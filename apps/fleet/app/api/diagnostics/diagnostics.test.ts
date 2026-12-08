import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryStore } from "../../memory-store.ts";
import type { FleetStore } from "../../model.ts";
import { newBox, signed } from "../../../fixtures/signed-request.ts";
import { diagnostics, scrub } from "./diagnostics.ts";

const NOW = Date.parse("2026-12-08T15:13:44Z");
// The body in the design spec, as apps/box/diag's Payload marshals it.
const entry = {
  code: "db.busy", subsystem: "store", message: "sqlite busy: database is locked", site: "store.go:112",
  http_status: 0, exit_code: 0, count: 3, last_hour: "2026-12-08T15:00:00Z",
};
const valid = { version: "v0.1.7", entries: [entry] };

async function post(store: FleetStore, box: ReturnType<typeof newBox>, body: unknown, type: string | null = "application/json", now = NOW) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const request = signed(box, { path: "/api/diagnostics", body: text, type: type ?? undefined, now });
  return (await diagnostics(request, store, now)).status;
}

async function approved() {
  const [store, box] = [new MemoryStore(() => new Date(NOW)), newBox()];
  await store.checkin(box, { version: "v0.1.7", uptime_s: 1, last_result: "", health: null }, new Date(NOW));
  await store.approve(box.key, new Date(NOW));
  return { store, box };
}

test("saves an approved box's entries with 204, zeros and a missing site as null and empty", async () => {
  const { store, box } = await approved();
  assert.equal(await post(store, box, valid), 204);
  const bare = { code: "net.tls", subsystem: "upload", message: "x509: certificate has expired", count: 1, last_hour: "2026-12-08T14:00:00Z" };
  assert.equal(await post(store, box, { ...valid, entries: [bare, { ...entry, http_status: 503, exit_code: 1 }] }), 204);
  const row = (hour: string) => ({ box: box.key, version: "v0.1.7", first_seen: hour, last_seen: hour });
  assert.deepEqual(await store.boxDiagnostics(box.key), [
    { ...row(entry.last_hour), code: "db.busy", subsystem: "store", message: entry.message, site: entry.site, http_status: 503, exit_code: 1, count: 6 },
    { ...row(bare.last_hour), code: "net.tls", subsystem: "upload", message: bare.message, site: "", http_status: null, exit_code: null, count: 1 },
  ]);
});

test("answers 403 to a box that is not approved, and keeps nothing", async () => {
  const [store, box] = [new MemoryStore(() => new Date(NOW)), newBox()];
  assert.equal(await post(store, box, valid), 403);
  await store.checkin(box, { version: "v0.1.7", uptime_s: 1, last_result: "", health: null }, new Date(NOW));
  assert.equal(await post(store, box, valid), 403);
  await store.approve(box.key, new Date(NOW));
  assert.deepEqual(await store.boxDiagnostics(box.key), []);
});

test("answers 401 to a signature that is missing, wrong, for another path or out of date", async () => {
  const { store, box } = await approved();
  const text = JSON.stringify(valid);
  const good = signed(box, { path: "/api/diagnostics", body: text, type: "application/json", now: NOW });
  const tampered = new Request(good.url, { method: "POST", headers: good.headers, body: text.replace('"count":3', '"count":4') });
  const unsigned = new Request(good.url, { method: "POST", headers: { "content-type": "application/json" }, body: text });
  const checkin = signed(box, { path: "/api/checkin", body: text, type: "application/json", now: NOW });
  const moved = new Request(good.url, { method: "POST", headers: checkin.headers, body: text });
  const old = signed(box, { path: "/api/diagnostics", body: text, type: "application/json", now: NOW - 121_000 });
  for (const request of [tampered, unsigned, moved, old]) assert.equal((await diagnostics(request, store, NOW)).status, 401);
  assert.deepEqual(await store.boxDiagnostics(box.key), []);
});

test("answers 413 to a body over 8 KB and takes 8 KB", async () => {
  const { store, box } = await approved();
  const pad = (n: number) => JSON.stringify(valid).padEnd(n, " ");
  assert.equal(await post(store, box, pad(8193)), 413);
  assert.equal(await post(store, box, pad(8192)), 204);
  const huge = new Request("https://fleet.example.test/api/diagnostics", { method: "POST", body: "x".repeat(9000) });
  assert.equal((await diagnostics(huge, store, NOW)).status, 413);
});

test("takes 16 entries of the longest fields, and every subsystem", async () => {
  const { store, box } = await approved();
  const sites = ["a.go:1", "diag/diag.go:144", "main.go:9,update/run.go:30,store/store.go:112", `${"d/".repeat(57)}x.go:1`];
  const entries = Array.from({ length: 16 }, (_, i) => ({ ...entry, code: `db.e${i}`, message: "m".repeat(200), site: sites[i % sites.length] }));
  assert.equal(await post(store, box, { ...valid, entries }), 204);
  for (const subsystem of ["ping", "scan", "store", "outbox", "upload", "update", "runtime"])
    assert.equal(await post(store, box, { ...valid, entries: [{ ...entry, subsystem }] }), 204, subsystem);
  assert.equal((await store.boxDiagnostics(box.key)).length, 17);
});

test("answers 400 for a body that is not exactly what a box sends", async () => {
  const { store, box } = await approved();
  const bad: [string, unknown][] = [
    ["not json", "{"],
    ["an array", [valid]],
    ["extra field", { ...valid, ip: "10.0.0.1" }],
    ["no entries", { version: "v0.1.7" }],
    ["empty entries", { ...valid, entries: [] }],
    ["17 entries", { ...valid, entries: Array(17).fill(entry) }],
    ["entries an object", { ...valid, entries: entry }],
    ["version not a tag", { ...valid, version: "dev" }],
    ["an entry null", { ...valid, entries: [null] }],
    ["entry extra field", { ...valid, entries: [{ ...entry, host: "box.local" }] }],
    ["entry no count", { ...valid, entries: [{ ...entry, count: undefined }] }],
    ["code without a dot", { ...valid, entries: [{ ...entry, code: "busy" }] }],
    ["code upper case", { ...valid, entries: [{ ...entry, code: "DB.busy" }] }],
    ["code with two dots", { ...valid, entries: [{ ...entry, code: "db.busy.x" }] }],
    ["code too long", { ...valid, entries: [{ ...entry, code: `db.${"x".repeat(62)}` }] }],
    ["subsystem unknown", { ...valid, entries: [{ ...entry, subsystem: "kernel" }] }],
    ["message too long", { ...valid, entries: [{ ...entry, message: "m".repeat(201) }] }],
    ["message two lines", { ...valid, entries: [{ ...entry, message: "a\nb" }] }],
    ["message a tab", { ...valid, entries: [{ ...entry, message: "a\tb" }] }],
    ["message a line separator", { ...valid, entries: [{ ...entry, message: "a\u2028b" }] }],
    ["message a number", { ...valid, entries: [{ ...entry, message: 1 }] }],
    ["site absolute", { ...valid, entries: [{ ...entry, site: "/home/pi/x.go:1" }] }],
    ["site no line", { ...valid, entries: [{ ...entry, site: "store.go" }] }],
    ["site not go", { ...valid, entries: [{ ...entry, site: "secret.txt:1" }] }],
    ["site four frames", { ...valid, entries: [{ ...entry, site: "a.go:1,b.go:2,c.go:3,d.go:4" }] }],
    ["site too long", { ...valid, entries: [{ ...entry, site: `${"d/".repeat(58)}x.go:1` }] }],
    ["http status 99", { ...valid, entries: [{ ...entry, http_status: 99 }] }],
    ["http status 600", { ...valid, entries: [{ ...entry, http_status: 600 }] }],
    ["http status a string", { ...valid, entries: [{ ...entry, http_status: "503" }] }],
    ["exit code 256", { ...valid, entries: [{ ...entry, exit_code: 256 }] }],
    ["exit code negative", { ...valid, entries: [{ ...entry, exit_code: -1 }] }],
    ["count 0", { ...valid, entries: [{ ...entry, count: 0 }] }],
    ["count over 100000", { ...valid, entries: [{ ...entry, count: 100_001 }] }],
    ["count a float", { ...valid, entries: [{ ...entry, count: 1.5 }] }],
    ["hour with minutes", { ...valid, entries: [{ ...entry, last_hour: "2026-12-08T15:13:00Z" }] }],
    ["hour not a date", { ...valid, entries: [{ ...entry, last_hour: "2026-13-08T15:00:00Z" }] }],
    ["hour not a day", { ...valid, entries: [{ ...entry, last_hour: "2026-02-30T15:00:00Z" }] }],
    ["hour with an offset", { ...valid, entries: [{ ...entry, last_hour: "2026-12-08T15:00:00+01:00" }] }],
  ];
  for (const [name, body] of bad) assert.equal(await post(store, box, body), 400, name);
  for (const type of [null, "text/plain", "application/json; charset=utf-8"]) assert.equal(await post(store, box, valid, type), 400, String(type));
  assert.deepEqual(await store.boxDiagnostics(box.key), []);
});

test("scrubs addresses the box missed, and clips the message", async () => {
  const { store, box } = await approved();
  const message = "dial tcp 192.168.1.20:443 via fe80::1%eth0: refused by aa:bb:cc:dd:ee:ff at 12:30:45 [2001:db8::1]:53";
  assert.equal(await post(store, box, { ...valid, entries: [{ ...entry, message }] }), 204);
  const [row] = await store.boxDiagnostics(box.key);
  assert.equal(row.message, "dial tcp [redacted]:443 via [redacted]: refused by [redacted] at 12:30:45 [[redacted]]:53");
  assert.equal(scrub("v0.1.7 10.0.0.1"), "v0.1.7 [redacted]");
  assert.equal(scrub("::ffff:10.0.0.1 down"), "[redacted] down");
  assert.equal(scrub("aa:bb:cc:dd:ee:ff: down"), "[redacted]: down");
  const long = scrub("1.2.3.4 ".repeat(25));
  assert.ok(long.length <= 200 && long.startsWith("[redacted] [redacted]") && !long.endsWith(" "));
  assert.equal(scrub(`${"x".repeat(199)}😀`).length, 199);
});

test("scrubs IPv6 ending in ::, with a mark after it, or with a MAC-shaped tail, before MACs", () => {
  const cases: [string, string][] = [
    ["prefix 2001:db8:: lost", "prefix [redacted] lost"],
    ["link fe80:: up", "link [redacted] up"],
    ["bound :: ok", "bound [redacted] ok"],
    ["route 2001:db8::/64 via eth0", "route [redacted]/64 via eth0"],
    ["dial [2001:db8::]:443: refused", "dial [[redacted]]:443: refused"],
    ["dial [fe80::1%eth0]:80", "dial [[redacted]]:80"],
    ["dial fe80::1: refused", "dial [redacted]: refused"],
    ["via 2001:db8::. done", "via [redacted]. done"],
    ["via 2001:db8:::", "via [redacted]:"],
    ["from 2001:db8::aa:bb:cc:dd:ee:ff now", "from [redacted] now"],
    ["from fe80::12:34:56:78:9a:bc now", "from [redacted] now"],
    ["wlan0 aa:bb:cc:dd:ee:ff up", "wlan0 [redacted] up"],
    ["at 15:04:05 v0.1.7 code db.busy", "at 15:04:05 v0.1.7 code db.busy"],
    ["lookup x on [fe80::1%eth0]:53", "lookup x on [[redacted]]:53"],
    ["zone fe80::1%br-lan up", "zone [redacted] up"],
    ["zone fe80::1%eth0_1 up", "zone [redacted]_1 up"],
    ["mapped ::ffff:192.0.2.1.", "mapped [redacted]."],
    // Full form, with no "::", glued to a label, a port or dots.
    ["addr:2001:db8:1234:5678:9abc:def0:1234:5678", "addr:[redacted]"],
    ["dial 2001:db8:1234:5678:9abc:def0:1234:5678:443", "dial [redacted]:443"],
    ["dial 2001:db8:1234:5678:9abc:def0:1234:5678.443", "dial [redacted].443"],
    ["at 2001:db8:1234:5678:9abc:def0:1234:5678..", "at [redacted].."],
    ["at 2001:db8:1234:5678:9abc:def0:1234:5678...", "at [redacted]..."],
    ["tcp6:fe80::1 down", "tcp[redacted] down"], // "6:fe80::1" is an address too: fail closed
    ["1:2:3:4:5:6:7:8:9", "[redacted]:9"],
    // An address of three groups or more is redacted even glued to a word,
    // but "::" inside a word is no address.
    ["reply from 2001:db8:1234:5678:9abc:def0:1234:5678ms", "reply from [redacted]ms"],
    ["reply from 2001:db8:1234:5678:9abc:def0:1234:5678_eth0", "reply from [redacted]_eth0"],
    ["reply from 2001:db8::1ms", "reply from [redacted]ms"],
    ["addr2001:db8:1234:5678:9abc:def0:1234:5678 down", "addr[redacted] down"],
    ["ip_2001:db8:1234:5678:9abc:def0:1234:5678 down", "ip_[redacted] down"],
    ["addr2001:db8::1 down", "addr[redacted] down"],
    ["std::vector, failed:: retry", "std::vector, failed:: retry"],
    ["std::vector", "std::vector"],
    ["failed::", "failed::"],
  ];
  for (const [input, want] of cases) assert.equal(scrub(input), want, input);
  const once = scrub("10.1.2.3 fe80::2 2001:db8:: [fe80::]:1 aa:bb:cc:dd:ee:ff 1:2:3:4:5:6:7:8:9 fe80::1::");
  assert.equal(scrub(once), once);
});

test("answers 503 when the store fails, and reads no sender address", async () => {
  const broken = { isApproved: async () => Promise.reject(new Error("down")) } as unknown as FleetStore;
  assert.equal(await post(broken, newBox(), valid), 503);
  const failing = { isApproved: async () => true, recordDiagnostics: async () => Promise.reject(new Error("down")) } as unknown as FleetStore;
  assert.equal(await post(failing, newBox(), valid), 503);
  const seen: unknown[] = [];
  const spy = { isApproved: async () => true, recordDiagnostics: async (...args: unknown[]) => void seen.push(args) } as unknown as FleetStore;
  const box = newBox();
  const request = signed(box, { path: "/api/diagnostics", body: JSON.stringify(valid), type: "application/json", now: NOW, headers: { "x-forwarded-for": "203.0.113.9" } });
  assert.equal((await diagnostics(request, spy, NOW)).status, 204);
  assert.ok(!JSON.stringify(seen).includes("203.0.113.9"));
  assert.deepEqual(seen, [[box.key, "v0.1.7", [{ ...entry, http_status: null, exit_code: null }], new Date(NOW)]]);
});
