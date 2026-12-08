import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

// The script is run by plain Node, from this folder, as the README says: no
// loader, and not inside Next.js, where "next/server" and the like cannot be
// found by name. It must get as far as its own checks.
const root = new URL("..", import.meta.url).pathname;

function run(...args: string[]) {
  const env = { ...process.env };
  delete env.DSQL_CLUSTER_ENDPOINT;
  delete env.PGHOST;
  delete env.NODE_OPTIONS;
  return spawnSync(process.execPath, ["scripts/create-operator.ts", ...args], { cwd: root, env, encoding: "utf8" });
}

test("with no email it prints the usage and exits 2, under plain Node", () => {
  const { status, stderr } = run();
  assert.doesNotMatch(stderr, /ERR_MODULE_NOT_FOUND|Cannot find module/);
  assert.match(stderr, /Usage: node --env-file=\.env\.local scripts\/create-operator\.ts <email>/);
  assert.equal(status, 2);
});

test("with no cluster it says so and exits 2, and makes nothing", () => {
  const { status, stderr } = run("owner@example.com");
  assert.doesNotMatch(stderr, /ERR_MODULE_NOT_FOUND|Cannot find module/);
  assert.match(stderr, /DSQL_CLUSTER_ENDPOINT \(or PGHOST\) is not set/);
  assert.equal(status, 2);
});
