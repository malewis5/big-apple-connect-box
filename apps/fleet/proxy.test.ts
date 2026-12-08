import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { config, proxy } from "./proxy.ts";

const at = (path: string, cookie?: string) => new NextRequest(`https://fleet.example.test${path}`, { headers: cookie ? { cookie } : {} });
// Which paths the proxy runs on: a matcher is a path pattern with a regular expression inside.
const runsOn = (path: string) => config.matcher.some((pattern) => new RegExp(`^${pattern}$`).test(path));

test("sends a request with no session cookie to sign in", () => {
  for (const path of ["/", "/status", "/diagnostics", `/box/${"a".repeat(64)}`]) {
    const response = proxy(at(path));
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), "https://fleet.example.test/sign-in");
  }
});

test("lets a request through that has a session cookie, for the page to check", () => {
  for (const cookie of ["better-auth.session_token=abc.def", "__Secure-better-auth.session_token=abc.def"]) {
    const response = proxy(at("/status", cookie));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-middleware-next"), "1");
  }
});

test("runs on every page, and not on sign-in, Better Auth's address, the boxes' addresses, public resident status, or files", () => {
  for (const path of ["/", "/status", "/diagnostics", "/box/abc", "/anything"]) assert.equal(runsOn(path), true, path);
  for (const path of ["/sign-in", "/api/auth/sign-in/email", "/api/auth/get-session", "/api/checkin", "/api/upload", "/api/status/2345-6789", "/_next/static/a.js", "/favicon.ico"])
    assert.equal(runsOn(path), false, path);
});
