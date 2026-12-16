import { betterAuth } from "better-auth";
import { nextCookies } from "better-auth/next-js";
import { magicLink, type MagicLinkOptions } from "better-auth/plugins/magic-link";
import type { Pool } from "pg";
import { LINK_MINUTES } from "./shared.ts";

export function createAuth(options: {
  database: Pool;
  baseURL: string;
  secret: string;
  sendMagicLink: MagicLinkOptions["sendMagicLink"];
}) {
  return betterAuth({
    database: options.database,
    baseURL: options.baseURL,
    secret: options.secret,
    user: { modelName: "auth_user" },
    session: { modelName: "auth_session" },
    account: { modelName: "auth_account" },
    verification: { modelName: "auth_verification" },
    advanced: { database: { generateId: "uuid" } },
    plugins: [
      magicLink({
        expiresIn: LINK_MINUTES * 60,
        storeToken: "hashed",
        sendMagicLink: options.sendMagicLink,
      }),
      nextCookies(),
    ],
  });
}
