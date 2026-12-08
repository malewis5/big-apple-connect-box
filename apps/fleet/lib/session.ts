import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { getAuth } from "./auth.ts";
import { operatorOrNull, type ReadSession } from "./operator.ts";

// A session lookup for a request: its headers first, because that is what
// makes a page wait for a request and not be built before there is one. Wrapped
// by React's `cache`, so however many parts of a page ask, Better Auth is asked
// once for the render. `memo` is for the tests.
export const readSession = (query?: { disableCookieCache: true }, memo: typeof cache = cache): ReadSession =>
  memo(async () => {
    const sent = await headers();
    return getAuth().api.getSession({ headers: sent, query });
  });

// For pages. It may answer from the signed cookie, which is good for five
// minutes (lib/auth.ts), and so costs no database call on most requests.
export const currentSession = readSession();

// For what changes the fleet: the session as the database has it now.
export const freshSession = readSession({ disableCookieCache: true });

// The operator who is signed in, or off to the sign-in page. Every page asks
// this before it reads the store. `read` is for the tests.
export async function requireOperator(read: ReadSession = currentSession) {
  const operator = await operatorOrNull(read);
  if (!operator) redirect("/sign-in");
  return operator;
}
