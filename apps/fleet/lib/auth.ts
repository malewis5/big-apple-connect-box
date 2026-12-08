import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { nextCookies } from "better-auth/next-js";
import { getDsqlPool } from "../app/dsql-pool.ts";
import { background } from "./background.ts";
import { createOperator } from "./operator.ts";

// Who may see the fleet and approve its boxes: operators, with an email and a
// password. Nobody can make an account from the site, only the owner, from
// scripts/create-operator.ts, so a stranger who finds the address can try a
// password but cannot register.
//
// The one secret is BETTER_AUTH_SECRET, which signs the session cookie. It is
// not a credential for any store. BETTER_AUTH_URL is the address of this app.
//
// `database` is where users and sessions are kept: the same Aurora DSQL pool as
// the fleet's store, and in tests a memory adapter.
const MIN_PASSWORD = 12;
export const COOKIE_CACHE = 5 * 60;

export function createAuth(database: Parameters<typeof betterAuth>[0]["database"]) {
  return betterAuth({
    database,
    emailAndPassword: { enabled: true, disableSignUp: true, minPasswordLength: MIN_PASSWORD },
    // A signed cookie holds the session for five minutes, so a page does not ask
    // the database on every request. What changes the fleet does not trust it:
    // the server actions read the session again from the database
    // (lib/session.ts), so a session that has been ended stops working for them
    // at once and for the pages within five minutes.
    session: { cookieCache: { enabled: true, maxAge: COOKIE_CACHE } },
    // Work Better Auth can do after the answer is sent, such as clearing out
    // sessions that have run out, runs after the response.
    advanced: { backgroundTasks: { handler: background } },
    // The last plugin: it lets a server action set the session cookie.
    plugins: [nextCookies()],
  });
}
export type Auth = ReturnType<typeof createAuth>;

// What the memory adapter keeps its rows in: a list for each of the tables.
export const emptyTables = () => ({ user: [], session: [], account: [], verification: [] });

// The app's one instance. On Vercel it is kept in DSQL, and a missing setting is
// an error. In local work with no cluster it is kept in memory, with an
// operator from FLEET_DEV_EMAIL and FLEET_DEV_PASSWORD if they are set, and
// forgotten at the end of the process.
const kept = globalThis as { fleetAuth?: Auth; fleetDevOperator?: Promise<unknown> };

export function getAuth(): Auth {
  if (kept.fleetAuth) return kept.fleetAuth;
  if (process.env.DSQL_CLUSTER_ENDPOINT) return (kept.fleetAuth = createAuth(getDsqlPool() as never));
  if (process.env.NODE_ENV === "production") throw new Error("DSQL_CLUSTER_ENDPOINT is not set");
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
