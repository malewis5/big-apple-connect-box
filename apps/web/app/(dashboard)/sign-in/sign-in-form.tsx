"use client";

import { Button } from "@ui-sdk/react/button";
import { Field, FieldError, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Content } from "../../content";
import { TEXT_LINK } from "../../ui";
import { authClient } from "@/lib/auth/client";

type Result = "sent" | "invalid" | "limited" | "failed";
const TITLE = "text-3xl leading-tight font-semibold tracking-[-0.035em] text-balance";

type Destination = "/dashboard" | "/claim";

async function requestLink(email: string, callbackURL: Destination): Promise<Result> {
  try {
    const { error } = await authClient.signIn.magicLink({
      email,
      callbackURL,
      errorCallbackURL: callbackURL === "/claim" ? "/sign-in?next=/claim" : "/sign-in",
    });
    if (!error) return "sent";
    if (error.status === 429) return "limited";
    if (error.status === 400) return "invalid";
    return "failed";
  } catch {
    return "failed";
  }
}

export default function SignInForm({ labels, children, destination = "/dashboard" }: {
  destination?: Destination;
  labels: Content["signIn"]["form"];
  children: ReactNode;
}) {
  const [state, setState] = useState<Result | "idle" | "sending" | "retry">("idle");
  const [email, setEmail] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const confirmation = useRef<HTMLHeadingElement>(null);
  const pending = state === "sending";

  useEffect(() => {
    if (state === "sent") confirmation.current?.focus();
    if (state === "invalid" || state === "retry") input.current?.focus();
  }, [state]);

  if (state === "sent") {
    return (
      <>
        <h1 ref={confirmation} tabIndex={-1} className={TITLE}>{labels.sent}</h1>
        <p className="mt-3 font-medium wrap-anywhere" data-agent-hidden>{email}</p>
        <p className="mt-2 leading-relaxed text-pretty text-copy">{labels.sentBody}</p>
        <Button className={`${TEXT_LINK} mt-5 min-h-11`} onClick={() => setState("retry")}>
          {labels.retry}
        </Button>
      </>
    );
  }

  return (
    <>
      <h1 className={TITLE}>{labels.title}</h1>
      <p className="mt-2 leading-relaxed text-pretty text-copy">{labels.body}</p>
      {state === "idle" && children}
      <form
        method="post"
        className="mt-6 space-y-4"
        onSubmit={async (event) => {
          event.preventDefault();
          if (pending) return;
          const address = String(new FormData(event.currentTarget).get("email")).trim().toLowerCase();
          setEmail(address);
          setState("sending");
          setState(await requestLink(address, destination));
        }}
      >
        <Field name="email" data-agent-secret invalid={state === "invalid" || undefined}>
          <FieldLabel className="block text-sm font-semibold">{labels.emailLabel}</FieldLabel>
          <Input
            type="email"
            required
            ref={input}
            defaultValue={email}
            readOnly={pending}
            autoComplete="email"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={254}
            onValueChange={() => { if (state === "invalid") setState("retry"); }}
            className="mt-2 min-h-12 w-full rounded-xl border border-emerald-900/60 px-3.5 py-2 text-base hover:border-ink data-invalid:border-red-800"
          />
          <FieldError className="mt-2 block text-sm text-red-800">{labels.invalid}</FieldError>
        </Field>
        {(state === "limited" || state === "failed") && (
          <p role="alert" className="text-sm leading-relaxed text-red-800">{labels[state]}</p>
        )}
        <Button
          type="submit"
          disabled={pending}
          focusableWhenDisabled
          data-agent-confirm={labels.submit}
          className="flex min-h-12 w-full touch-manipulation items-center justify-center gap-2.5 rounded-xl bg-ink px-4 py-3 font-semibold text-white transition-colors hover:bg-emerald-950 data-disabled:cursor-wait"
        >
          <span aria-live="polite">{pending ? labels.sending : labels.submit}</span>
          {pending ? (
            <span aria-hidden="true" className="size-4 rounded-full border-2 border-white border-r-transparent motion-safe:animate-spin" />
          ) : (
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 18 18" fill="none">
              <path d="M3 9h12m-5-5 5 5-5 5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          )}
        </Button>
      </form>
    </>
  );
}
