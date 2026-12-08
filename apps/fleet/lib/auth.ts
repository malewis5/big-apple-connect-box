import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { nextCookies } from "better-auth/next-js";
import { DSQL_HOST_MISSING, getDsqlPool, hasDatabase } from "../app/dsql.ts";
import { after } from "next/server.js";

// next/server.js also resolves in the plain-Node provisioning CLI. Outside a
// request, Next's after() throws; let the already-started task finish on its own.
export function background(task: Promise<unknown>, schedule: (task: Promise<unknown>) => void = after) {
  try {
    schedule(task);
  } catch {
    void task.catch(() => {});
  }
}

export function createAuth(database: Parameters<typeof betterAuth>[0]["database"]) {
  return betterAuth({
    database,
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: 12 },
    // Pages trust the signed cookie for five minutes; mutations use freshSession.
    session: { cookieCache: { enabled: true, maxAge: 5 * 60 } },
    // Work Better Auth can do after the answer is sent, such as clearing out
    // sessions that have run out, runs after the response.
    advanced: { backgroundTasks: { handler: background } },
    // The last plugin: it lets a server action set the session cookie.
    plugins: [nextCookies()],
  });
}
type Auth = ReturnType<typeof createAuth>;

// What the memory adapter keeps its rows in: a list for each of the tables.
export const emptyTables = () => ({ user: [], session: [], account: [], verification: [] });

// The app's one instance. On Vercel it is kept in DSQL, and a missing setting is
// an error. In local work it is kept in a local PostgreSQL when DATABASE_URL is
// set (scripts/seed-local.ts makes its tables and an operator), or else in
// memory, with an operator from FLEET_DEV_EMAIL and FLEET_DEV_PASSWORD if they
// are set, and forgotten at the end of the process.
const kept = globalThis as { fleetAuth?: Auth; fleetDevOperator?: Promise<unknown> };

export function getAuth(): Auth {
  if (kept.fleetAuth) return kept.fleetAuth;
  if (hasDatabase()) return (kept.fleetAuth = createAuth(getDsqlPool()));
  if (process.env.NODE_ENV === "production") throw new Error(DSQL_HOST_MISSING);
  const auth = (kept.fleetAuth = createAuth(memoryAdapter(emptyTables())));
  const [email, password] = [process.env.FLEET_DEV_EMAIL, process.env.FLEET_DEV_PASSWORD];
  if (email && password) kept.fleetDevOperator = createOperator(auth, { email, name: "Operator", password }).catch(() => {});
  return auth;
}

// The same, once the dev operator, if there is one, has been made: making it
// takes a moment, and a first sign-in must not come before it.
export async function authReady() {
  const auth = getAuth();
  await kept.fleetDevOperator;
  return auth;
}

// Makes an operator who can sign in with an email and a password. Better
// Auth's own sign-up is off, so this goes round it, through the same code that
// would have made the user and its password.
export async function createOperator(auth: Auth, { email, name, password }: { email: string; name: string; password: string }) {
  const context = await auth.$context;
  if (password.length < context.password.config.minPasswordLength)
    throw new Error(`The password must have at least ${context.password.config.minPasswordLength} characters`);
  const address = email.trim().toLowerCase();
  if (await context.internalAdapter.findUserByEmail(address, { includeAccounts: false })) throw new Error(`${address} is an operator already`);
  const user = await context.internalAdapter.createUser({ email: address, name, emailVerified: true }, { method: "email-password" });
  await context.internalAdapter.linkAccount({
    userId: user.id,
    providerId: "credential",
    accountId: user.id,
    password: await context.password.hash(password),
  });
  return user;
}
