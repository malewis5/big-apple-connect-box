import assert from "node:assert/strict";
import { test } from "node:test";

// Better Auth reads these when it is made.
process.env.BETTER_AUTH_SECRET = "a-secret-for-the-tests-that-is-long-enough";
process.env.BETTER_AUTH_URL = "http://localhost:3001";

import { memoryAdapter } from "better-auth/adapters/memory";
import { getAuthTables } from "better-auth/db";
import { AUTH_SCHEMA } from "./auth-schema.ts";
import { authReady, background, createOperator, createAuth, emptyTables } from "./auth.ts";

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

// What the schema makes: its tables by name, and its indexes.
const tables = AUTH_SCHEMA.filter((sql) => sql.startsWith("CREATE TABLE"));
const indexes = AUTH_SCHEMA.filter((sql) => /^CREATE (UNIQUE )?INDEX/.test(sql));

test("the tables for DSQL have every column Better Auth uses, and no foreign key", () => {
  const wanted = getAuthTables({ emailAndPassword: { enabled: true, disableSignUp: true } });
  const ddl = Object.fromEntries(tables.map((sql) => [sql.match(/EXISTS "?(\w+)"?/)![1], sql]));
  assert.deepEqual(Object.keys(ddl).sort(), Object.keys(wanted).sort());
  for (const [name, table] of Object.entries(wanted))
    for (const [field, spec] of Object.entries(table.fields)) {
      const column = spec.fieldName ?? field;
      assert.match(ddl[name], new RegExp(`(^|[ (,])"?${column}"? ${spec.type === "date" ? "timestamptz" : spec.type === "boolean" ? "boolean" : "text"}`), `${name}.${column}`);
      if (spec.required !== false) assert.match(ddl[name], new RegExp(`"?${column}"? \\w+ NOT NULL`), `${name}.${column} not null`);
    }
  for (const sql of tables) assert.doesNotMatch(sql, /REFERENCES|FOREIGN KEY|UNIQUE|SERIAL/i);
  // Everything in the schema is a table or an index.
  assert.equal(tables.length + indexes.length, AUTH_SCHEMA.length);
});

test("the indexes are the ones Better Auth recommends, in the syntax DSQL takes", () => {
  // From DSQL's CREATE INDEX: ASYNC is required, and IF NOT EXISTS needs a name.
  const parsed = indexes.map((sql) => {
    const found = sql.match(/^CREATE (UNIQUE )?INDEX ASYNC IF NOT EXISTS (\w+) ON "?(\w+)"? \(([^)]*)\)$/);
    assert.ok(found, sql);
    return { unique: Boolean(found[1]), name: found[2], table: found[3], columns: found[4].replaceAll('"', "").split(", ") };
  });
  const want = [
    ["user", ["email"], true],
    ["account", ["userId"], false],
    ["session", ["userId"], false],
    ["session", ["token"], true],
    ["verification", ["identifier"], false],
  ] as const;
  assert.deepEqual(
    parsed.map(({ table, columns, unique }) => [table, columns, unique]),
    want.map(([table, columns, unique]) => [table, columns, unique]),
  );
  assert.equal(new Set(parsed.map((index) => index.name)).size, parsed.length, "names are distinct");
  // Each is on a column its table has, and the unique ones are Better Auth's unique fields.
  const wanted = getAuthTables({ emailAndPassword: { enabled: true, disableSignUp: true } });
  for (const { table, columns, unique } of parsed)
    for (const column of columns) {
      const field = Object.entries(wanted[table].fields).find(([name, spec]) => (spec.fieldName ?? name) === column);
      assert.ok(field, `${table}.${column}`);
      assert.equal(Boolean(field[1].unique), unique, `${table}.${column} unique`);
    }
  // DSQL takes an index to a statement, outside a transaction: each is one statement.
  for (const sql of indexes) assert.doesNotMatch(sql, /;|BEGIN/);
});

test("the cookie cache keeps a session for five minutes, and the background work goes through `background`", () => {
  const { options } = fresh();
  assert.deepEqual(options.session?.cookieCache, { enabled: true, maxAge: 300 });
  assert.equal(options.advanced?.backgroundTasks?.handler, background);
  // And it is the full Better Auth, which a direct pg pool needs, not the one without Kysely.
  assert.equal(options.emailAndPassword?.disableSignUp, true);
});

test("a session ended in the database still works from its cookie for pages, and not when the database is asked", async () => {
  const auth = fresh();
  await createOperator(auth, { email: "owner@example.com", name: "Owner", password: PASSWORD });
  const signedIn = await auth.api.signInEmail({ body: { email: "owner@example.com", password: PASSWORD }, returnHeaders: true });
  const cookie = (signedIn.headers.getSetCookie?.() ?? []).map((line) => line.split(";")[0]).join("; ");
  // The cookie carries the cached session as well as the token.
  assert.match(cookie, /session_data=/);
  const headers = () => new Headers({ cookie });
  assert.equal((await auth.api.getSession({ headers: headers() }))?.user.email, "owner@example.com");
  await (await auth.$context).internalAdapter.deleteSession(signedIn.response.token);
  // The cookie is good for what is left of five minutes, which is what the pages go by.
  assert.equal((await auth.api.getSession({ headers: headers() }))?.user.email, "owner@example.com");
  // What changes the fleet reads the database (lib/session.ts), which says the session is over.
  assert.equal(await auth.api.getSession({ headers: headers(), query: { disableCookieCache: true } }), null);
});

test("with no cluster, the dev operator can sign in as soon as the auth is ready", async () => {
  const env = { ...process.env };
  delete process.env.DSQL_CLUSTER_ENDPOINT;
  delete process.env.PGHOST;
  process.env.FLEET_DEV_EMAIL = "dev@example.com";
  process.env.FLEET_DEV_PASSWORD = PASSWORD;
  try {
    const auth = await authReady();
    assert.equal((await auth.api.signInEmail({ body: { email: "dev@example.com", password: PASSWORD } })).user.email, "dev@example.com");
  } finally {
    process.env = env;
    delete (globalThis as { fleetAuth?: unknown }).fleetAuth;
    delete (globalThis as { fleetDevOperator?: unknown }).fleetDevOperator;
  }
});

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
