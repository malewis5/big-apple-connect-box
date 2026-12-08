import assert from "node:assert/strict";
import { test } from "node:test";
import { approveAs, dismissAs } from "./operator-actions.ts";
import type { FleetStore } from "./fleet-store.ts";
import { MemoryStore } from "./memory-store.ts";
import { newBox } from "./api/signed-request.ts";
import type { ReadSession } from "../lib/operator.ts";

const NOW = new Date("2026-12-07T18:13:44Z");
const form = (key: unknown) => {
  const data = new FormData();
  if (key !== undefined) data.set("key", key as string);
  return data;
};
const operator: ReadSession = async () => ({ user: { id: "u1", email: "owner@example.com" } });
const nobody: ReadSession = async () => null;
const broken: ReadSession = async () => Promise.reject(new Error("database down"));

// A store that writes down what it is asked to do.
function spy() {
  const calls: unknown[][] = [];
  const store = {
    approve: async (...args: unknown[]) => (calls.push(["approve", ...args]), true),
    dismiss: async (...args: unknown[]) => void calls.push(["dismiss", ...args]),
  } as unknown as FleetStore;
  return { store, calls };
}
const HASH = "ab".repeat(32);

test("an operator who is signed in can approve and dismiss", async () => {
  const { store, calls } = spy();
  await approveAs(form(HASH), { read: operator, store, now: () => NOW });
  await dismissAs(form(HASH), { read: operator, store, now: () => NOW });
  assert.deepEqual(calls, [["approve", HASH, NOW], ["dismiss", HASH]]);
});

test("anyone else is refused, and nothing is changed", async () => {
  for (const [read, why] of [[nobody, /Sign in/], [broken, /database down/]] as const) {
    const { store, calls } = spy();
    await assert.rejects(approveAs(form(HASH), { read, store }), why);
    await assert.rejects(dismissAs(form(HASH), { read, store }), why);
    assert.deepEqual(calls, []);
  }
});

test("a key that is not a box's hash changes nothing, even for an operator", async () => {
  const { store, calls } = spy();
  for (const key of [undefined, "", "abc", HASH.toUpperCase(), `${HASH}0`, "../etc", new Blob(["x"])]) {
    await approveAs(form(key), { read: operator, store });
    await dismissAs(form(key), { read: operator, store });
  }
  assert.deepEqual(calls, []);
});

test("only a signed-in operator lets a pending box into the fleet", async () => {
  const [store, box] = [new MemoryStore(() => NOW), newBox()];
  await store.checkin(box, { version: "v0.1.6", uptime_s: 1, last_result: "", health: null }, NOW);
  await assert.rejects(approveAs(form(box.key), { read: nobody, store, now: () => NOW }));
  assert.equal(await store.isApproved(box.key), false);
  await approveAs(form(box.key), { read: operator, store, now: () => NOW });
  assert.equal(await store.isApproved(box.key), true);
  assert.deepEqual(await store.pending(), []);
});
