"use client";

import { useActionState, useState, type ReactNode } from "react";
import type { Content } from "../../content";
import { TEXT_LINK } from "../../ui";
import { authClient } from "@/lib/auth/client";

type SignInState = "idle" | "sent" | "invalid" | "limited" | "failed";

async function requestLink(_: SignInState, form: FormData): Promise<SignInState> {
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  try {
    const { error } = await authClient.signIn.magicLink({
      email,
      callbackURL: "/dashboard",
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

export default function SignInForm({ labels, children }: {
  labels: Content["signIn"]["form"];
  children: ReactNode;
}) {
  const [state, action, pending] = useActionState(requestLink, "idle");
  const [email, setEmail] = useState("");
  const sent = state === "sent";
  const error = state !== "idle" && !sent ? labels[state] : null;

  return (
    <>
      <div className="group mt-3 grid text-pretty leading-relaxed text-copy">
        <p className="col-start-1 row-start-1 group-has-[[role=alert]]:invisible">{labels.body}</p>
        <div className="col-start-1 row-start-1 self-center">
          {error ? (
            <p id="sign-in-error" role="alert" className="text-red-800">{error}</p>
          ) : state === "idle" ? children : null}
        </div>
      </div>
      {/* One grid cell takes the taller state at any text size. Only the
          visible one is interactive or exposed to assistive technology. */}
      <div className="mt-6 grid">
        <form action={action} inert={sent} className="col-start-1 row-start-1 self-center space-y-3 inert:invisible">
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
          <button disabled={pending} type="submit" className="grid min-h-12 w-full items-center rounded-full bg-ink px-4 py-3 font-semibold text-white hover:bg-emerald-950 disabled:cursor-wait disabled:opacity-80">
            <span className="col-start-1 row-start-1 aria-hidden:invisible" aria-hidden={pending}>{labels.submit}</span>
            {pending && <span className="col-start-1 row-start-1">{labels.sending}</span>}
          </button>
        </form>
        <div role="status" inert={!sent} className="col-start-1 row-start-1 self-center rounded-2xl bg-mint p-3 inert:invisible">
          <h2 className="text-xl font-semibold">{labels.sent}</h2>
          <p className="mt-1 leading-relaxed">{labels.sentBody}</p>
          <button
            className={`${TEXT_LINK} inline-flex min-h-11 items-center`}
            type="button"
            onClick={() => window.location.replace("/sign-in")}
          >
            {labels.retry}
          </button>
        </div>
      </div>
    </>
  );
}
