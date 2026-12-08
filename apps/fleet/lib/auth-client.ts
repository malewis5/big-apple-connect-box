import { createAuthClient } from "better-auth/react";

// The browser's side of Better Auth: the sign-in form and the sign-out button
// call it, and it talks to /api/auth on this site. There is no sign-up in it
// to call: that is off on the server.
export const authClient = createAuthClient();
