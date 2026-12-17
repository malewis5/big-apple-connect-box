import "server-only";
import { APIError } from "better-auth/api";
import { headers } from "next/headers";
import { Pool } from "pg";
import { cache } from "react";
import { Resend } from "resend";
import { getContent } from "@/app/content";
import { confirmationEmail } from "@/app/signup/email";
import { allow } from "@/app/signup/rate-limit";
import { CONTACT_EMAIL, SITE_NAME } from "@/app/site";
import { authBaseURL, createAuth } from "./create";

const { DATABASE_URL, BETTER_AUTH_SECRET } = process.env;
// Preview has no mail provider. Disable sign-in before storing verification data.
const database = process.env.VERCEL_ENV !== "preview" && DATABASE_URL && BETTER_AUTH_SECRET
  ? new Pool({ connectionString: DATABASE_URL, max: 4, connectionTimeoutMillis: 5000 })
  : null;
database?.on("error", () => console.error("[auth] Idle database connection failed"));

export const auth = database && BETTER_AUTH_SECRET ? createAuth({
  database,
  secret: BETTER_AUTH_SECRET,
  baseURL: authBaseURL(process.env),
  async sendMagicLink({ email, url }) {
    if (!process.env.RESEND_API_KEY) throw new APIError("SERVICE_UNAVAILABLE");
    // Better Auth limits requests by IP across instances. Also cap delivery
    // to the same inbox on this instance, separate from newsletter requests.
    if (!allow(`auth-email:${email.toLowerCase()}`, 5, 10 * 60_000)) {
      throw new APIError("TOO_MANY_REQUESTS");
    }
    const { signInEmail, claimEmail, site } = await getContent();
    const callback = new URL(url).searchParams.get("callbackURL");
    const forClaim = callback?.startsWith("/claim/finish#");
    const resend = new Resend(process.env.RESEND_API_KEY);
    const result = await resend.emails.send({
      from: process.env.SIGNUP_FROM || `${SITE_NAME} <${CONTACT_EMAIL}>`,
      to: email,
      ...confirmationEmail(forClaim ? claimEmail : signInEmail, site.disclaimer, url),
    });
    if (result.error) throw new APIError("BAD_GATEWAY");
  },
}) : null;

export const currentAccount = cache(async () => {
  const requestHeaders = await headers();
  const session = await auth?.api.getSession({ headers: requestHeaders });
  if (!session?.user.emailVerified) return null;
  return { id: session.user.id, email: session.user.email };
});

export const currentUserId = async () => (await currentAccount())?.id ?? null;
