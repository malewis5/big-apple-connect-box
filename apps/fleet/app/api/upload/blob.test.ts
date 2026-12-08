import assert from "node:assert/strict";
import { test } from "node:test";
import { keepBatch } from "./blob.ts";

test("writes a batch to a private store, over a file of the same name, with no random suffix and no token", async () => {
  const calls: unknown[][] = [];
  await keepBatch(async (...args) => void calls.push(args))("batches/a/b.json.gz", new Uint8Array([0x1f, 0x8b, 1]));
  assert.equal(calls.length, 1);
  const [path, body, options] = calls[0] as [string, Buffer, Record<string, unknown>];
  assert.equal(path, "batches/a/b.json.gz");
  assert.deepEqual([...body], [0x1f, 0x8b, 1]);
  assert.deepEqual(options, { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/gzip" });
  // It is never given a token: the SDK signs in with OIDC.
  assert.ok(!("token" in options));
});
