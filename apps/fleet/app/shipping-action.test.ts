import assert from "node:assert/strict";
import { test } from "node:test";
import { ship } from "./shipping-action.ts";
import type { ReadSession } from "../lib/session.ts";

const KEY = "ab".repeat(32);
const NOW = new Date("2026-12-07T18:13:44Z");
const operator: ReadSession = async () => ({ user: { id: "operator", email: "operator@example.test" } });
const form = (key: string) => {
  const data = new FormData();
  data.set("key", key);
  return data;
};

test("shipping requires a valid fresh session and approved box hash before changing anything", async () => {
  const unused = () => assert.fail("store accessed");
  await assert.rejects(ship(form(KEY), async () => null, unused), /Sign in/);
  await assert.rejects(ship(form(KEY), async () => { throw new Error("database down"); }, unused), /database down/);
  assert.equal(await ship(form("invalid"), operator, unused), null);
  const calls: unknown[][] = [];
  const store = (found: boolean) => () => ({ markShipped: async (...args: unknown[]) => (calls.push(args), found) });
  assert.equal(await ship(form(KEY), operator, store(false), () => NOW), null);
  assert.equal(await ship(form(KEY), operator, store(true), () => NOW), KEY);
  assert.deepEqual(calls, [[KEY, NOW], [KEY, NOW]]);
});
