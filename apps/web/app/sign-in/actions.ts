"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getAuth } from "@/lib/auth/server";
import { allow } from "../signup/rate-limit";

export type SignInState = "idle" | "sent" | "invalid" | "limited" | "failed";

export async function requestLink(_: SignInState, form: FormData): Promise<SignInState> {
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "invalid";

  const requestHeaders = await headers();
  const ip = requestHeaders.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
  if (!allow(`auth-ip:${ip}`, 10, 10 * 60_000) || !allow(`auth-email:${email}`, 5, 10 * 60_000)) {
    return "limited";
  }

  const auth = getAuth();
  if (!auth || !process.env.RESEND_API_KEY) return "failed";
  try {
    await auth.api.signInMagicLink({
      headers: requestHeaders,
      body: { email, callbackURL: "/sign-in", errorCallbackURL: "/sign-in" },
    });
    return "sent";
  } catch {
    // Never log the recipient, link, or provider response.
    console.error("[auth] Could not send a sign-in link");
    return "failed";
  }
}

export async function signOut() {
  await getAuth()?.api.signOut({ headers: await headers() });
  redirect("/");
}
