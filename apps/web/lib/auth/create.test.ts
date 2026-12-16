import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { magicLinkClient } from "better-auth/client/plugins";
import { toNextJsHandler } from "better-auth/next-js";
import { createAuthClient } from "better-auth/react";
import { Pool } from "pg";
import { authBaseURL, createAuth } from "./create.ts";
import { isUserId } from "./shared.ts";

it("reserves only UUID paths for signed-in homes", () => {
  assert.ok(isUserId(randomUUID()));
  for (const path of ["about", "sign-in", "missing", "user@example.com", `${randomUUID()}/more`]) {
    assert.equal(isUserId(path), false);
  }
});

const baseURL = "http://localhost:3000";

// Exercise the real client and Next adapter without listening on a port.
function testClient(auth: ReturnType<typeof createAuth>, ip: string, origin = baseURL) {
  const { POST } = toNextJsHandler(auth);
  return createAuthClient({
    baseURL: origin,
    plugins: [magicLinkClient()],
    fetchOptions: {
      customFetchImpl: async (url, init) => {
        const req = new Request(url, init);
        req.headers.set("origin", origin);
        req.headers.set("host", new URL(origin).host);
        req.headers.set("sec-fetch-site", "same-origin");
        req.headers.set("x-forwarded-for", ip);
        return POST(req);
      },
    },
  });
}

// Avoid sharing the same limit bucket between test runs.
function testAddress() {
  return `2001:db8:${randomBytes(2).toString("hex")}:${randomBytes(2).toString("hex")}::1`;
}

it("creates a verified account once, signs out and signs back into the same home", {
  skip: !process.env.DATABASE_URL,
}, async (t) => {
  const database = new Pool({ connectionString: process.env.DATABASE_URL });
  const email = `${randomUUID()}@example.com`;
  const ip = testAddress();
  const headers = { "x-forwarded-for": ip };
  const links: string[] = [];
  const auth = createAuth({
    database,
    baseURL,
    secret: randomBytes(32).toString("base64"),
    sendMagicLink: (message) => {
      assert.equal(message.email, email);
      links.push(message.url);
    },
  });
  t.after(async () => {
    await database.query("DELETE FROM auth_user WHERE email = $1", [email]);
    await database.end();
  });
  await database.query(await readFile(new URL("../../db/auth.sql", import.meta.url), "utf8"));
  const client = testClient(auth, ip);
  const { GET } = toNextJsHandler(auth);
  const send = async () => {
    const result = await client.signIn.magicLink({ email, callbackURL: "/sign-in" });
    assert.equal(result.error, null);
    const link = new URL(links.pop()!);
    assert.equal(link.origin, baseURL);
    assert.equal(link.pathname, "/api/auth/magic-link/verify");
    return link;
  };
  const verify = async (url: URL) => {
    const response = await GET(new Request(url, { headers }));
    assert.equal(response.headers.get("location"), `${baseURL}/sign-in`);
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const request = { headers: new Headers({ cookie }) };
    const session = await auth.api.getSession(request);
    assert.ok(session?.user.emailVerified);
    assert.equal(session.user.email, email);
    assert.ok(isUserId(session.user.id));
    const result = await client.signOut({ fetchOptions: { headers: request.headers } });
    assert.equal(result.error, null);
    assert.equal(await auth.api.getSession(request), null);
    return session.user.id;
  };
  const first = await send();
  assert.equal((await database.query("SELECT id FROM auth_user WHERE email = $1", [email])).rowCount, 0);
  const user = await verify(first);
  const used = await GET(new Request(first, { headers }));
  assert.match(used.headers.get("location") ?? "", /sign-in\?error=INVALID_TOKEN/);
  assert.equal(used.headers.has("set-cookie"), false);
  assert.equal(await verify(await send()), user);
});

it("shares magic-link request limits between Better Auth instances", {
  skip: !process.env.DATABASE_URL,
}, async (t) => {
  const database = new Pool({ connectionString: process.env.DATABASE_URL });
  t.after(() => database.end());
  await database.query(await readFile(new URL("../../db/auth.sql", import.meta.url), "utf8"));
  const ip = testAddress();
  const options = {
    database,
    baseURL,
    secret: randomBytes(32).toString("base64"),
    sendMagicLink() { assert.fail("No email should be sent"); },
  };
  const first = testClient(createAuth(options), ip);
  const second = testClient(createAuth(options), ip);
  // Validation errors count as requests, but don't create verification rows.
  for (let i = 0; i < 10; i++) {
    const result = await first.signIn.magicLink({ email: "invalid" });
    assert.equal(result.error?.status, 400);
  }
  const blocked = await second.signIn.magicLink({ email: "test@example.com" });
  assert.equal(blocked.error?.status, 429);
});

const preview = {
  NODE_ENV: "production",
  VERCEL_ENV: "preview",
  VERCEL_URL: "deployment.example.com",
  VERCEL_BRANCH_URL: "branch.example.com",
} as const;

it("only uses Vercel preview hosts for previews without an explicit override", () => {
  assert.equal(authBaseURL({ ...preview, VERCEL_ENV: "production" }), "https://www.bigappleconnect.com");
  assert.equal(authBaseURL({ ...preview, BETTER_AUTH_URL: "https://custom.example.com" }), "https://custom.example.com");
  assert.equal(authBaseURL({ NODE_ENV: "development" }), baseURL);
  assert.deepEqual(authBaseURL(preview), {
    allowedHosts: [preview.VERCEL_URL, preview.VERCEL_BRANCH_URL],
    protocol: "https",
  });
});

it("keeps magic links, redirects and sessions on the initiating preview host", {
  skip: !process.env.DATABASE_URL,
}, async (t) => {
  const database = new Pool({ connectionString: process.env.DATABASE_URL });
  const email = `${randomUUID()}@example.com`;
  const links: string[] = [];
  const auth = createAuth({
    database,
    baseURL: authBaseURL(preview),
    secret: randomBytes(32).toString("base64"),
    sendMagicLink: ({ url }) => { links.push(url); },
  });
  t.after(async () => {
    await database.query("DELETE FROM auth_user WHERE email = $1", [email]);
    await database.end();
  });
  await database.query(await readFile(new URL("../../db/auth.sql", import.meta.url), "utf8"));
  const { GET } = toNextJsHandler(auth);
  for (const host of [preview.VERCEL_URL, preview.VERCEL_BRANCH_URL]) {
    const origin = `https://${host}`;
    const ip = testAddress();
    const client = testClient(auth, ip, origin);
    const result = await client.signIn.magicLink({ email, callbackURL: "/sign-in" });
    assert.equal(result.error, null);
    const link = new URL(links.pop()!);
    assert.equal(link.origin, origin);
    const headers = new Headers({ host, "x-forwarded-for": ip });
    const verified = await GET(new Request(link, { headers }));
    assert.equal(verified.headers.get("location"), `${origin}/sign-in`);
    const cookie = verified.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    headers.set("cookie", cookie);
    const session = await auth.api.getSession({ headers });
    assert.equal(session?.user.email, email);
  }
});
