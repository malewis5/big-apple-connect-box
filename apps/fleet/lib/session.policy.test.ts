import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// How the app reads the session is a rule that a test can check in the source:
// a lookup is made once for a render, by one function, and a page never asks
// the browser for it.
const root = join(import.meta.dirname, "..");
const sources = (dir: string): string[] =>
  readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
const files = [...sources("app"), ...sources("components"), ...sources("lib"), "proxy.ts"];
const read = (path: string) => readFileSync(join(root, path), "utf8");

test("no page or component asks the browser for the session with useSession", () => {
  for (const path of files) assert.doesNotMatch(read(path), /\buseSession\b/, path);
});

test("the full better-auth is used, not the one without Kysely that a pg pool needs", () => {
  for (const path of files) assert.doesNotMatch(read(path), /better-auth\/minimal/, path);
});

test("only lib/session.ts reads the session on the server, and it goes through React's cache", () => {
  for (const path of files.filter((file) => file !== "lib/session.ts")) assert.doesNotMatch(read(path), /\bgetSession\(/, path);
  const session = read("lib/session.ts");
  assert.match(session, /import \{ cache \} from "react"/);
  assert.match(session, /cache\(async/);
  assert.match(session, /const currentSession = readSession\(\)/);
  assert.match(session, /export const freshSession = readSession\(\{ disableCookieCache: true \}\)/);
});

test("every page reads the session through requireOperator before it reads the store", () => {
  const pages = [
    "app/page.tsx",
    "app/pending.tsx",
    "app/status/page.tsx",
    "app/diagnostics/page.tsx",
    "app/box/[hash]/page.tsx",
  ];
  for (const path of pages) {
    const text = read(path);
    assert.match(text, /await requireOperator\(\)/, path);
    // And it is the first thing the part that reads does.
    const reads = /\bread(Boxes|Pending|Fleet|FleetEvents|History|FleetDiagnostics|BoxDiagnostics)\(/;
    assert.ok(text.indexOf("requireOperator()") < text.search(reads), path);
  }
});

test("the buttons that change the fleet read the session from the database, not the cookie cache", () => {
  const actions = read("app/pending-actions.ts");
  assert.match(actions, /read: ReadSession = freshSession/);
  assert.doesNotMatch(actions, /^\s*"use server"/); // The injectable helper is not callable over the network.
  for (const action of ["approve", "dismiss"]) {
    assert.match(actions, new RegExp(`${action}Box\\(form: FormData\\) \\{\\s*"use server";\\s*await decide\\("${action}", form\\)`));
  }
  assert.doesNotMatch(actions, /currentSession/);
});
