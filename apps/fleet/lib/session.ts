import { io } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { getAuth } from "./auth.ts";

type Session = { user: { id: string; email: string; name?: string | null } } | null;
export type ReadSession = () => Promise<Session>;

// Deduplicate within a render, never across requests. Mutations bypass the signed cookie cache.
const readSession = (query?: { disableCookieCache: true }): ReadSession =>
  cache(async () => {
    const sent = await headers(); // Wait for a request before initializing a production database.
    await io(); // Better Auth checks cookie-cache expiry with Date.now(), which must not run during runtime prerendering.
    return getAuth().api.getSession({ headers: sent, query });
  });
const currentSession = readSession();
export const freshSession = readSession({ disableCookieCache: true });

export async function requireOperator(read: ReadSession = currentSession) {
  const operator = (await read())?.user;
  if (!operator) redirect("/sign-in");
  return operator;
}
