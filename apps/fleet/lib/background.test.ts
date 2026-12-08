import assert from "node:assert/strict";
import { test } from "node:test";
import { background } from "./background.ts";

test("hands the work to the scheduler", async () => {
  const handed: Promise<unknown>[] = [];
  const task = Promise.resolve("done");
  background(task, (work) => void handed.push(work));
  assert.deepEqual(handed, [task]);
});

test("outside a request, where Next.js's `after` throws, the work runs on its own", async () => {
  let ran = false;
  const task = new Promise<void>((resolve) => setImmediate(() => ((ran = true), resolve())));
  // The real `after`, with no request: it must not throw, and the work must still happen.
  assert.doesNotThrow(() => background(task));
  await task;
  assert.equal(ran, true);
});

test("a scheduler that throws does not stop the work, and failed work is no one's failure", async () => {
  const throwing = () => {
    throw new Error("no request scope");
  };
  let ran = false;
  background(Promise.resolve().then(() => void (ran = true)), throwing);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ran, true);
  // A rejection is caught, so the process is not ended by an unhandled one.
  background(Promise.reject(new Error("cleanup failed")), throwing);
  await new Promise((resolve) => setImmediate(resolve));
});
