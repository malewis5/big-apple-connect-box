import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { Pool } from "pg";
import { createAuth } from "./create.ts";
import { isUserId } from "./shared.ts";

it("reserves only UUID paths for signed-in homes", () => {
  assert.ok(isUserId(randomUUID()));
  for (const path of ["about", "sign-in", "missing", "user@example.com", `${randomUUID()}/more`]) {
    assert.equal(isUserId(path), false);
  }
});

it("creates a verified account once, signs out and signs back into the same home", {
  skip: !process.env.DATABASE_URL,
}, async (t) => {
  const database = new Pool({ connectionString: process.env.DATABASE_URL });
  const email = `${randomUUID()}@example.com`;
  const baseURL = "http://localhost:3000";
  const headers = new Headers({ origin: baseURL });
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
  const send = async () => {
    await auth.api.signInMagicLink({
      headers,
      body: { email, callbackURL: "/sign-in", errorCallbackURL: "/sign-in" },
    });
    const link = new URL(links.pop()!);
    assert.equal(link.origin, baseURL);
    assert.equal(link.pathname, "/api/auth/magic-link/verify");
    return link;
  };
  const verify = async (url: URL) => {
    const response = await auth.handler(new Request(url));
    assert.equal(response.headers.get("location"), `${baseURL}/sign-in`);
    const cookie = response.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const request = { headers: new Headers({ cookie }) };
    const session = await auth.api.getSession(request);
    assert.ok(session?.user.emailVerified);
    assert.equal(session.user.email, email);
    assert.ok(isUserId(session.user.id));
    await auth.api.signOut(request);
    assert.equal(await auth.api.getSession(request), null);
    return session.user.id;
  };
  const first = await send();
  assert.equal((await database.query("SELECT id FROM auth_user WHERE email = $1", [email])).rowCount, 0);
  const user = await verify(first);
  const used = await auth.handler(new Request(first));
  assert.match(used.headers.get("location") ?? "", /sign-in\?error=INVALID_TOKEN/);
  assert.equal(used.headers.has("set-cookie"), false);
  assert.equal(await verify(await send()), user);
});
