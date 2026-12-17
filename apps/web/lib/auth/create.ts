import { betterAuth, type BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { magicLink, type MagicLinkOptions } from "better-auth/plugins/magic-link";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import { SITE_URL } from "../../app/site.ts";
import * as schema from "../../db/schema/auth.ts";
import { LINK_MINUTES } from "./shared.ts";

type AuthBaseURL = NonNullable<BetterAuthOptions["baseURL"]>;

export function authBaseURL(env: NodeJS.ProcessEnv): AuthBaseURL {
  if (env.BETTER_AUTH_URL) return env.BETTER_AUTH_URL;
  // Vercel builds previews with NODE_ENV=production. Trust only the exact
  // hosts for this deployment and keep the link on the requesting host.
  if (env.VERCEL_ENV === "preview" && env.VERCEL_URL) {
    const allowedHosts = [env.VERCEL_URL];
    if (env.VERCEL_BRANCH_URL) allowedHosts.push(env.VERCEL_BRANCH_URL);
    return { allowedHosts, protocol: "https" };
  }
  return env.NODE_ENV === "development" ? "http://localhost:3000" : SITE_URL;
}

export function createAuth(options: {
  database: Pool;
  baseURL: AuthBaseURL;
  secret: string;
  sendMagicLink: MagicLinkOptions["sendMagicLink"];
}) {
  const auth = betterAuth({
    // Drizzle errors include bound parameters, including verification data.
    // Throw past the router's default console.error and keep internal logs generic.
    onAPIError: { throw: true },
    logger: { level: "error", log: () => console.error("[auth] Internal error") },
    database: drizzleAdapter(drizzle(options.database), {
      provider: "pg",
      schema,
      transaction: true,
    }),
    baseURL: options.baseURL,
    secret: options.secret,
    user: { modelName: "auth_user" },
    session: { modelName: "auth_session" },
    account: { modelName: "auth_account" },
    verification: { modelName: "auth_verification" },
    advanced: { database: { generateId: "uuid" } },
    rateLimit: {
      enabled: true,
      storage: "database",
      modelName: "auth_rate_limit",
      customRules: {
        "/sign-in/magic-link": { window: 10 * 60, max: 10 },
      },
    },
    plugins: [
      magicLink({
        expiresIn: LINK_MINUTES * 60,
        storeToken: "hashed",
        sendMagicLink: options.sendMagicLink,
      }),
      nextCookies(),
    ],
  });

  async function handler(request: Request) {
    try {
      return await auth.handler(request);
    } catch {
      console.error("[auth] Request failed");
      return new Response(null, { status: 500, headers: { "Cache-Control": "no-store" } });
    }
  }
  return { ...auth, handler, fetch: handler };
}
