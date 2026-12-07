import assert from "node:assert/strict";
import { test } from "node:test";
import { changes, save } from "./store.ts";

const box = { version: "v0.1.3", uptime_s: 1234, last_result: "up to date" };
const now = new Date("2026-12-06T23:59:59Z");
const at = "2026-12-06T23:00:00Z";
const hour = Date.parse(at) / 1000;

test("a first check-in makes one event: first seen", () => {
  assert.deepEqual(changes(null, box), [{ type: "first seen" }]);
});

test("the same check-in again makes no event, and neither does a longer uptime", () => {
  assert.deepEqual(changes(box, box), []);
  assert.deepEqual(changes(box, { ...box, uptime_s: 4834 }), []);
});

test("a new version, a new result and a lower uptime each make one event", () => {
  assert.deepEqual(changes(box, { ...box, version: "v0.1.4" }), [{ type: "version", from: "v0.1.3", to: "v0.1.4" }]);
  assert.deepEqual(changes(box, { ...box, last_result: "updated" }), [{ type: "result", from: "up to date", to: "updated" }]);
  assert.deepEqual(changes(box, { ...box, uptime_s: 60 }), [{ type: "restarted" }]);
});

// Saves `box` as box "abc" in a stand-in for Redis whose PUT answers `last` (a record, null for a new box, or
// "full") and whose fleet's newest event has the score `newest`. Reports whether it was taken and what was sent.
async function saved(last: object | string | null, newest = 0) {
  const commands: unknown[][] = [];
  const write: object = new Proxy({}, {
    get: (_, name) => (name === "exec" ? async () => [] : (...args: unknown[]) => (commands.push([name, ...args]), write)),
  });
  const client = {
    eval: async (_: string, given: object) => (commands.push(["put", given]), typeof last === "object" && last ? JSON.stringify(last) : last),
    zRangeWithScores: async () => (newest ? [{ score: newest }] : []),
    multi: () => write,
  };
  return { taken: await save(client as never, "test", "abc", box, now), commands };
}

const record = ["put", { keys: ["boxes:test"], arguments: ["abc", JSON.stringify({ ...box, last_seen: at })] }];
const day = [
  ["hIncrBy", "days:test:abc", "2026-12-06", 1],
  ["hExpire", "days:test:abc", "2026-12-06", 2_592_000],
];
const expiry = [
  ["expire", "events:test:abc", 7_776_000],
  ["zRemRangeByScore", "events:test", 0, hour - 7_776_000],
];

test("an unchanged box gets its record and its day's count, by the hour, and no event", async () => {
  assert.deepEqual(await saved({ ...box, last_seen: "2026-12-06T22:00:00Z" }), { taken: true, commands: [record, ...day, ...expiry] });
});

test("a new box also gets its event, in its own list and the fleet's, each cut to the newest 100", async () => {
  const events = [
    ["lPush", "events:test:abc", JSON.stringify({ at, type: "first seen" })],
    ["lTrim", "events:test:abc", 0, 99],
    ["zAdd", "events:test", { score: hour + 1, value: JSON.stringify({ at, box: "abc", type: "first seen" }) }],
    ["zRemRangeByRank", "events:test", 0, -101],
    ["expire", "events:test", 7_776_000],
  ];
  assert.deepEqual(await saved(null), { taken: true, commands: [record, ...day, ...events, ...expiry] });
});

test("an event sorts above the fleet's newest, even one from the same hour", async () => {
  const { commands } = await saved(null, hour + 7);
  assert.equal((commands[5][2] as { score: number }).score, hour + 8);
});

test("a check-in the store calls full is not taken and writes nothing more", async () => {
  assert.deepEqual(await saved("full"), { taken: false, commands: [record] });
});
