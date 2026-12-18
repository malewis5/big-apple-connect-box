"use client";

import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { useState } from "react";
import type { ClaimResult } from "@/lib/claims/claim";
import { formatClaimKeyInput } from "@/lib/claims/format";
import type { Content } from "../../content";
import { BUTTON_PRIMARY, STATUS_NOTE } from "../../ui";
import { claimAction } from "./actions";

type Labels = Content["claim"];

export function ClaimForm({ labels, user }: { labels: Labels; user: { id: string; email: string } }) {
  const [error, setError] = useState<Exclude<ClaimResult["status"], "claimed" | "owned"> | null>(null);
  const [pending, setPending] = useState(false);
  const [key, setKey] = useState("");

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    form.set("account", user.id);
    form.set("key", key);
    setPending(true);
    setError(null);
    try {
      const result = await claimAction(form);
      if (result.status === "owned" || result.status === "claimed") {
        const param = result.status === "claimed" ? "claimed" : "box";
        window.location.replace(`/dashboard?${param}=${encodeURIComponent(result.boxId)}`);
        return;
      }
      setError(result.status);
    } catch {
      setError("failed");
    }
    setPending(false);
  }

  return (
    <>
      <h1 className="text-3xl font-semibold tracking-tight text-balance">{labels.title}</h1>
      <p className="mt-2 text-sm text-copy">{labels.signedIn} <strong data-agent-hidden>{user.email}</strong></p>
      <form method="post" onSubmit={submit} className="mt-5 space-y-5">
        <Field name="key" data-agent-secret invalid={error === "invalid" || undefined}>
          <FieldLabel className="block text-sm font-semibold">{labels.key}</FieldLabel>
          <Input required readOnly={pending} maxLength={64} autoComplete="off" spellCheck={false}
            autoCapitalize="characters" placeholder={labels.example} aria-describedby="claim-hint"
            value={key} onChange={(event) => setKey(formatClaimKeyInput(event.target.value))}
            className="mt-2 min-h-12 w-full rounded-xl border border-ink/60 px-3.5 py-2 text-center [font-family:ui-monospace,monospace] text-base tracking-widest uppercase hover:border-ink data-invalid:border-red-800" />
          <p className="mt-2 text-sm text-balance text-copy" id="claim-hint">{labels.hint}</p>
        </Field>
        <div className={`${STATUS_NOTE} space-y-2`}>
          <h2 className="font-semibold text-ink">{labels.consentTitle}</h2>
          <p>{labels.consentBody}</p>
          <p>{labels.disclosure}</p>
        </div>
        <label className="flex items-start gap-3 text-sm leading-relaxed font-semibold">
          <input type="checkbox" required name="consent" value="yes" disabled={pending} className="mt-1 size-5 shrink-0 accent-emerald-900" />
          {labels.agree}
        </label>
        {error && <p role="alert" className="text-sm font-medium text-red-800">{labels[error]}</p>}
        <Button type="submit" className={`${BUTTON_PRIMARY} w-full`} disabled={pending} focusableWhenDisabled
          data-agent-confirm={labels.confirm}>
          <span aria-live="polite">{pending ? labels.busy : labels.confirm}</span>
        </Button>
      </form>
    </>
  );
}
