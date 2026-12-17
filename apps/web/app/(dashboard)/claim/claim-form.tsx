"use client";

import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { useEffect, useRef, useState } from "react";
import type { Content } from "../../content";
import { BUTTON_PRIMARY, STATUS_NOTE, TEXT_LINK } from "../../ui";
import { authClient } from "@/lib/auth/client";
import type { ClaimResult } from "@/lib/claims/claim";
import { claimAction } from "./actions";

type Labels = Content["claim"];
type ErrorKey = Exclude<ClaimResult["status"], "claimed" | "owned" | "available" | "sent">;
const INPUT = "mt-2 min-h-12 w-full rounded-xl border border-ink/60 px-3.5 py-2 text-base hover:border-ink data-invalid:border-red-800";

export function ClaimForm({ labels }: { labels: Labels }) {
  const [step, setStep] = useState<"key" | "account" | "sent">("key");
  const [error, setError] = useState<ErrorKey | "initial" | null>("initial");
  const [email, setEmail] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [address, setAddress] = useState("");
  const key = useRef("");
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (step !== "key") heading.current?.focus(); }, [step]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const data = new FormData(event.currentTarget);
    if (step === "key") key.current = String(data.get("key") ?? "");
    else {
      data.set("key", key.current);
      if (email) data.set("email", email);
      else setAddress(String(data.get("email") ?? "").trim());
    }
    data.set("intent", step === "key" ? "check" : email ? "confirm" : "email");
    setPending(true);
    setError(null);
    try {
      const result = await claimAction(data);
      if (result.status === "owned" || result.status === "claimed") {
        const param = result.status === "claimed" ? "claimed" : "box";
        window.location.replace(`/dashboard?${param}=${encodeURIComponent(result.boxId)}`);
      } else if (result.status === "available") {
        setEmail(result.accountEmail);
        setStep("account");
      } else if (result.status === "sent") setStep("sent");
      else setError(result.status);
    } catch {
      setError("failed");
    } finally {
      setPending(false);
    }
  }

  const submitText = step === "key" ? labels.next : email ? labels.confirm : labels.send;
  return (
    <>
      <h1 ref={heading} tabIndex={-1} className="text-3xl font-semibold tracking-tight text-balance">
        {step === "key" ? labels.title : step === "sent" ? labels.sentTitle : labels.linkTitle}
      </h1>
      {step === "sent" ? (
        <>
          <p data-agent-hidden className="mt-3 font-semibold">{address}</p>
          <p className="mt-2 leading-relaxed text-copy">{labels.sentBody}</p>
          <Button className={`mt-5 ${TEXT_LINK}`} onClick={() => setStep("account")}>{labels.retry}</Button>
        </>
      ) : (
        <form key={step} method="post" onSubmit={submit} className="mt-4 space-y-5">
          {step === "key" ? (
            <>
              <p className="text-copy">{labels.intro}</p>
              <Field name="key" data-agent-secret invalid={error === "invalid" || undefined}>
                <FieldLabel className="block text-sm font-semibold">{labels.key}</FieldLabel>
                <Input required readOnly={pending} maxLength={64} autoComplete="off"
                  spellCheck={false} autoCapitalize="characters" placeholder={labels.example} aria-describedby="claim-hint"
                  className={`${INPUT} text-center [font-family:ui-monospace,monospace] tracking-widest uppercase`} />
              </Field>
              <p className="text-sm text-balance text-copy" id="claim-hint">{labels.hint}</p>
            </>
          ) : (
            <>
              {email ? (
                <div>
                  <p>{labels.signedIn} <strong data-agent-hidden>{email}</strong></p>
                  <Button type="button" disabled={pending} className={`${TEXT_LINK} mt-2 text-sm`} onClick={async () => {
                    const out = await authClient.signOut().catch(() => null);
                    if (out && !out.error) window.location.replace("/claim");
                    else setError("failed");
                  }}>{labels.switchAccount}</Button>
                </div>
              ) : (
                <>
                  <p className="text-copy">{labels.linkBody}</p>
                  <Field name="email" data-agent-secret invalid={error === "email" || undefined}>
                    <FieldLabel className="block text-sm font-semibold">{labels.emailLabel}</FieldLabel>
                    <Input type="email" required defaultValue={address} autoComplete="email" maxLength={254}
                      readOnly={pending} className={INPUT} />
                  </Field>
                </>
              )}
              <div className={`${STATUS_NOTE} space-y-2`}>
                <h2 className="font-semibold text-ink">{labels.consentTitle}</h2>
                <p>{labels.consentBody}</p>
                <p>{labels.disclosure}</p>
              </div>
              <label className="flex items-start gap-3 text-sm leading-relaxed font-semibold">
                <input type="checkbox" required name="consent" value="yes" className="mt-1 size-5 shrink-0 accent-emerald-900" />
                {labels.agree}
              </label>
            </>
          )}
          {/* The error redirect targets this notice without a request-time page render. */}
          {error === "initial" ? (
            <p id="expired" role="alert" className="hidden text-sm font-medium text-red-800 target:block">{labels.expired}</p>
          ) : error && (
            <p role="alert" className="text-sm font-medium text-red-800">{labels[error]}</p>
          )}
          <Button type="submit" className={`${BUTTON_PRIMARY} w-full`} disabled={pending} focusableWhenDisabled
            data-agent-confirm={step === "account" ? submitText : undefined}>
            <span aria-live="polite">{pending ? (step === "key" ? labels.checking : labels.busy) : submitText}</span>
          </Button>
          {step === "account" && <Button type="button" className={TEXT_LINK} disabled={pending} onClick={() => {
            key.current = "";
            setError(null);
            setStep("key");
          }}>{labels.back}</Button>}
        </form>
      )}
    </>
  );
}
