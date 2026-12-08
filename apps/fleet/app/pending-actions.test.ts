import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "./pending-actions.ts";
import { MemoryStore } from "./memory-store.ts";
import { newBox } from "../fixtures/signed-request.ts";
import type { ReadSession } from "../lib/session.ts";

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
  };
  return { store, calls };
}
const HASH = "ab".repeat(32);

test("an operator who is signed in can approve and dismiss", async () => {
  const { store, calls } = spy();
  await decide("approve", form(HASH), operator, () => store, () => NOW);
  await decide("dismiss", form(HASH), operator, () => store, () => NOW);
  assert.deepEqual(calls, [["approve", HASH, NOW], ["dismiss", HASH]]);
});

test("anyone else is refused, and nothing is changed", async () => {
  for (const [read, why] of [[nobody, /Sign in/], [broken, /database down/]] as const) {
    const { store, calls } = spy();
    await assert.rejects(decide("approve", form(HASH), read, () => store), why);
    await assert.rejects(decide("dismiss", form(HASH), read, () => store), why);
    assert.deepEqual(calls, []);
  }
});

test("a key that is not a box's hash changes nothing, even for an operator", async () => {
  const { store, calls } = spy();
  for (const key of [undefined, "", "abc", HASH.toUpperCase(), `${HASH}0`, "../etc", new Blob(["x"])]) {
    await decide("approve", form(key), operator, () => store);
    await decide("dismiss", form(key), operator, () => store);
  }
  assert.deepEqual(calls, []);
});

test("only a signed-in operator lets a pending box into the fleet", async () => {
  const [store, box] = [new MemoryStore(() => NOW), newBox()];
  await store.checkin(box, { version: "v0.1.6", uptime_s: 1, last_result: "", health: null }, NOW);
  await assert.rejects(decide("approve", form(box.key), nobody, () => store, () => NOW));
  assert.equal(await store.isApproved(box.key), false);
  await decide("approve", form(box.key), operator, () => store, () => NOW);
  assert.equal(await store.isApproved(box.key), true);
  assert.deepEqual(await store.pending(), []);
});
