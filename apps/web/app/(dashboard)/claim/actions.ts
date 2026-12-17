"use server";

import { headers } from "next/headers";
import { currentUserId } from "@/lib/auth/server";
import { claimBox, type ClaimResult } from "@/lib/claims/claim";
import { getDatabasePool } from "@/lib/measurements/postgres-store";

export async function claimAction(form: FormData): Promise<ClaimResult> {
  try {
    const userId = await currentUserId();
    // Only the verified session grants ownership. The form ID just detects an
    // account change in another tab between displaying consent and submitting.
    if (!userId || !(form instanceof FormData) || form.get("account") !== userId) {
      return { status: "changed" };
    }
    if (form.get("consent") !== "yes") return { status: "consent" };
    const key = form.get("key");
    if (typeof key !== "string") return { status: "invalid" };
    const pool = getDatabasePool();
    const secret = process.env.BETTER_AUTH_SECRET;
    if (!pool || !secret) return { status: "unavailable" };
    const ip = (await headers()).get("x-forwarded-for")?.split(",")[0].trim() || null;
    return await claimBox(pool, secret, userId, ip, key);
  } catch {
    return { status: "failed" };
  }
}
