"use client";

import { useActionState, useState } from "react";
import type { Content } from "../content";
import { TEXT_LINK } from "../ui";
import { authClient } from "@/lib/auth/client";

type SignInState = "idle" | "sent" | "invalid" | "limited" | "failed";

async function requestLink(_: SignInState, form: FormData): Promise<SignInState> {
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  try {
    const { error } = await authClient.signIn.magicLink({
      email,
      callbackURL: "/sign-in",
      errorCallbackURL: "/sign-in",
    });
    if (!error) return "sent";
    if (error.status === 429) return "limited";
    if (error.status === 400) return "invalid";
    return "failed";
  } catch {
    return "failed";
  }
}

export default function SignInForm({ labels, linkError }: {
  labels: Content["signIn"]["form"];
  linkError: boolean;
}) {
  const [state, action, pending] = useActionState(requestLink, "idle");
  const [email, setEmail] = useState("");
  if (state === "sent") {
    return (
      <div className="mt-6 rounded-2xl bg-mint p-5" role="status">
        <h2 className="text-xl font-semibold">{labels.sent}</h2>
        <p className="mt-2 leading-relaxed">{labels.sentBody}</p>
        <button
          className={`${TEXT_LINK} mt-2 inline-flex min-h-11 items-center`}
          type="button"
          onClick={() => window.location.replace("/sign-in")}
        >
          {labels.retry}
        </button>
      </div>
    );
  }
  const error = state === "idle" ? (linkError && labels.expired) : labels[state];
  return (
    <form action={action} className="mt-6 space-y-3">
      {error && <p id="sign-in-error" role="alert" className="font-medium text-red-800">{error}</p>}
      <label htmlFor="sign-in-email" className="block font-semibold">{labels.emailLabel}</label>
      <input
        id="sign-in-email"
        name="email"
        type="email"
        required
        autoComplete="email"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={254}
        value={email}
        onChange={(event) => setEmail(event.target.value)}
        aria-invalid={state === "invalid" || undefined}
        aria-describedby={error ? "sign-in-error" : undefined}
        className="min-h-12 w-full rounded-xl border border-emerald-900/60 px-3 py-2"
      />
      <button disabled={pending} type="submit" className="min-h-12 w-full rounded-full bg-ink px-4 py-3 font-semibold text-white hover:bg-emerald-950 disabled:cursor-wait disabled:opacity-80">
        {pending ? labels.sending : labels.submit}
      </button>
    </form>
  );
}
