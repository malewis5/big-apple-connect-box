import type { Auth } from "./auth.ts";

// Who is signed in. Better Auth's session has more; this is what is used.
export type Session = { user: { id: string; email: string } } | null;
export type ReadSession = () => Promise<Session>;

// The operator who made this request, or null. A failure to find out is not
// caught here: the request fails, which is as shut as null is, and Next.js's
// own signals (that this page waits for a request) get through to it.
export async function operatorOrNull(read: ReadSession) {
  return (await read())?.user ?? null;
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
