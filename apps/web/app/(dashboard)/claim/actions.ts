"use server";

import { headers } from "next/headers";
import { auth, currentAccount } from "@/lib/auth/server";
import { claimService, type ClaimResult } from "@/lib/claims/claim";
import { getDatabasePool } from "@/lib/measurements/postgres-store";

// Server Actions are public POST endpoints. Recheck the session, key, and
// consent at submission; a previous check is not an authorization grant.
export async function claimAction(form: FormData): Promise<ClaimResult> {
  const pool = getDatabasePool();
  const secret = process.env.BETTER_AUTH_SECRET;
  const provider = auth;
  if (!pool || !secret || !provider) return { status: "unavailable" };
  if (!(form instanceof FormData)) return { status: "failed" };
  const service = claimService(pool, secret);
  try {
    const [account, requestHeaders] = await Promise.all([currentAccount(), headers()]);
    const intent = form.get("intent");
    if (intent === "finish") {
      return await service.finish(String(form.get("ticket") ?? ""), account);
    }
    const key = String(form.get("key") ?? "");
    const ip = requestHeaders.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
    await service.prune();
    if (intent === "check") return await service.inspect(key, ip, account);
    if (intent !== "confirm" && intent !== "email") return { status: "invalid" };
    return await service.submit({
      key,
      signedIn: intent === "confirm",
      email: String(form.get("email") ?? ""),
      consent: form.get("consent") === "yes",
    }, ip, account, async (body) => {
      await provider.api.signInMagicLink({ body, headers: requestHeaders });
    });
  } catch {
    // Never log form values, email links or Drizzle parameters.
    return { status: "failed" };
  }
}
