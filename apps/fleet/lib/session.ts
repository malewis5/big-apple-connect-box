import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { getAuth } from "./auth.ts";
import { operatorOrNull, type ReadSession } from "./operator.ts";

// The session of this request's cookie. `cache` makes it one look in the
// database for each request, however many parts of a page ask.
export const currentSession: ReadSession = cache(async () => {
  // The headers first: that is what makes a page wait for a request, and not
  // be built before there is one.
  const sent = await headers();
  return getAuth().api.getSession({ headers: sent });
});

// The operator who is signed in, or off to the sign-in page. Every page asks
// this before it reads the store. `read` is for the tests.
export async function requireOperator(read: ReadSession = currentSession) {
  const operator = await operatorOrNull(read);
  if (!operator) redirect("/sign-in");
  return operator;
}
