import assert from "node:assert/strict";
import { test } from "node:test";
import { operatorOrNull } from "./operator.ts";
import { requireOperator } from "./session.ts";

const signedIn = async () => ({ user: { id: "u1", email: "owner@example.com" } });

test("the operator is whoever the session says, and nobody if there is none; a session that cannot be read is a failure", async () => {
  assert.deepEqual(await operatorOrNull(signedIn), { id: "u1", email: "owner@example.com" });
  assert.equal(await operatorOrNull(async () => null), null);
  await assert.rejects(operatorOrNull(async () => Promise.reject(new Error("down"))), /down/);
});

test("a page gets the operator, or is sent to sign in", async () => {
  assert.equal((await requireOperator(signedIn)).email, "owner@example.com");
  // Next.js's redirect() throws an error whose digest says where.
  await assert.rejects(requireOperator(async () => null), (error: { digest?: string }) => /^NEXT_REDIRECT;.*;\/sign-in;/.test(error.digest ?? ""));
  // A session that cannot be read gets no page, and is not taken for a sign-out.
  await assert.rejects(requireOperator(async () => Promise.reject(new Error("down"))), /down/);
});
