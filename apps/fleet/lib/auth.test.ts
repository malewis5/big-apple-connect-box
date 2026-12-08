import assert from "node:assert/strict";
import { test } from "node:test";

// Better Auth reads these when it is made.
process.env.BETTER_AUTH_SECRET = "a-secret-for-the-tests-that-is-long-enough";
process.env.BETTER_AUTH_URL = "http://localhost:3001";

import { memoryAdapter } from "better-auth/adapters/memory";
import { getAuthTables } from "better-auth/db";
import { AUTH_SCHEMA } from "./auth-schema.ts";
import { createAuth, emptyTables } from "./auth.ts";
import { createOperator } from "./operator.ts";

const PASSWORD = "correct horse battery";
const fresh = () => createAuth(memoryAdapter(emptyTables()));
const post = (path: string, body: unknown) =>
  new Request(`http://localhost:3001/api/auth${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost:3001" },
    body: JSON.stringify(body),
  });

test("nobody can make an account from the site, by the server call or by the address", async () => {
  const auth = fresh();
  const body = { name: "Mallory", email: "mallory@example.com", password: "a long enough password" };
  await assert.rejects(auth.api.signUpEmail({ body }));
  const response = await auth.handler(post("/sign-up/email", body));
  assert.equal(response.status, 400);
  assert.equal(await (await auth.$context).internalAdapter.findUserByEmail("mallory@example.com", { includeAccounts: false }), null);
  // And so there is nothing to sign in to.
  await assert.rejects(auth.api.signInEmail({ body: { email: body.email, password: body.password } }));
});

test("an operator made by the script can sign in, and nobody else can", async () => {
  const auth = fresh();
  await createOperator(auth, { email: "Owner@Example.com", name: "Owner", password: PASSWORD });
  const ok = await auth.api.signInEmail({ body: { email: "owner@example.com", password: PASSWORD } });
  assert.equal(ok.user.email, "owner@example.com");
  assert.ok(ok.token);
  // Not with the wrong password, not with an email that is nobody's, and an email in other letters is the same one.
  await assert.rejects(auth.api.signInEmail({ body: { email: "owner@example.com", password: `${PASSWORD}!` } }));
  await assert.rejects(auth.api.signInEmail({ body: { email: "other@example.com", password: PASSWORD } }));
  assert.equal((await auth.api.signInEmail({ body: { email: "OWNER@example.com", password: PASSWORD } })).user.email, "owner@example.com");
});

test("the script refuses a short password and an email that is an operator already", async () => {
  const auth = fresh();
  await assert.rejects(createOperator(auth, { email: "a@example.com", name: "A", password: "short" }), /at least 12/);
  await createOperator(auth, { email: "a@example.com", name: "A", password: PASSWORD });
  await assert.rejects(createOperator(auth, { email: "A@example.com", name: "A", password: PASSWORD }), /already/);
});

test("a session cookie from signing in is a session, and no cookie is none", async () => {
  const auth = fresh();
  await createOperator(auth, { email: "owner@example.com", name: "Owner", password: PASSWORD });
  const { headers } = await auth.api.signInEmail({ body: { email: "owner@example.com", password: PASSWORD }, returnHeaders: true });
  const cookie = (headers.getSetCookie?.() ?? []).map((line) => line.split(";")[0]).join("; ");
  assert.ok(cookie.includes("session_token"), cookie);
  assert.equal((await auth.api.getSession({ headers: new Headers({ cookie }) }))?.user.email, "owner@example.com");
  assert.equal(await auth.api.getSession({ headers: new Headers() }), null);
  assert.equal(await auth.api.getSession({ headers: new Headers({ cookie: "better-auth.session_token=forged.value" }) }), null);
});

test("the tables for DSQL have every column Better Auth uses, and no foreign key", () => {
  const tables = getAuthTables({ emailAndPassword: { enabled: true, disableSignUp: true } });
  const ddl = Object.fromEntries(AUTH_SCHEMA.map((sql) => [sql.match(/EXISTS "?(\w+)"?/)![1], sql]));
  assert.deepEqual(Object.keys(ddl).sort(), Object.keys(tables).sort());
  for (const [name, table] of Object.entries(tables))
    for (const [field, spec] of Object.entries(table.fields)) {
      const column = spec.fieldName ?? field;
      assert.match(ddl[name], new RegExp(`(^|[ (,])"?${column}"? ${spec.type === "date" ? "timestamptz" : spec.type === "boolean" ? "boolean" : "text"}`), `${name}.${column}`);
      if (spec.required !== false) assert.match(ddl[name], new RegExp(`"?${column}"? \\w+ NOT NULL`), `${name}.${column} not null`);
    }
  for (const sql of AUTH_SCHEMA) assert.doesNotMatch(sql, /REFERENCES|FOREIGN KEY|UNIQUE|SERIAL/i);
});
