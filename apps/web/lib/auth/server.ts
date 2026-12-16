import "server-only";
import { getSessionCookie } from "better-auth/cookies";
import { headers } from "next/headers";
import { Pool } from "pg";
import { cache } from "react";
import { Resend } from "resend";
import { getContent } from "@/app/content";
import { confirmationEmail } from "@/app/signup/email";
import { CONTACT_EMAIL, SITE_NAME, SITE_URL } from "@/app/site";
import { createAuth } from "./create";

let auth: ReturnType<typeof createAuth> | undefined;

// Resolve configuration at request time. Public pages and the independent
// newsletter must still work when account sign-in hasn't been configured.
export function getAuth() {
  if (auth) return auth;
  const { DATABASE_URL, BETTER_AUTH_SECRET, BETTER_AUTH_URL } = process.env;
  if (!DATABASE_URL || !BETTER_AUTH_SECRET) return null;

  const database = new Pool({ connectionString: DATABASE_URL, max: 4, connectionTimeoutMillis: 5000 });
  database.on("error", () => console.error("[auth] Idle database connection failed"));
  auth = createAuth({
    database,
    secret: BETTER_AUTH_SECRET,
    baseURL: BETTER_AUTH_URL || (process.env.NODE_ENV === "development" ? "http://localhost:3000" : SITE_URL),
    async sendMagicLink({ email, url }) {
      const { signInEmail, site } = await getContent();
      const resend = new Resend(process.env.RESEND_API_KEY);
      const result = await resend.emails.send({
        from: process.env.SIGNUP_FROM || `${SITE_NAME} <${CONTACT_EMAIL}>`,
        to: email,
        ...confirmationEmail(signInEmail, site.disclaimer, url),
      });
      if (result.error) throw new Error("Sign-in email delivery failed");
    },
  });
  return auth;
}

export const currentUserId = cache(async () => {
  const requestHeaders = await headers();
  if (!getSessionCookie(requestHeaders)) return null;
  const session = await getAuth()?.api.getSession({ headers: requestHeaders });
  return session?.user.id ?? null;
});
