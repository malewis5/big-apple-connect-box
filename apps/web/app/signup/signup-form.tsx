"use client";

import { useActionState, useId, type ReactNode } from "react";
import { requestSignup, type SignupState } from "./actions";

// The words the form shows, resolved on the server from messages/en.json
// (Home.signup). Messages after sending come back from the action.
type SignupLabels = {
  emailLabel: string;
  emailPlaceholder: string;
  roleLabel: string;
  optional: string;
  roleChoose: string;
  roles: { value: string; label: string }[];
  honeypot: string;
  submit: string;
  submitting: string;
  successTitle: string;
  privacy: ReactNode;
};

const INITIAL: SignupState = { status: "idle" };

// Leave a dark gap between the light controls and their focus outline.
const FOCUS = "focus-visible:shadow-none focus-visible:outline-offset-4 focus-visible:outline-sun forced-colors:focus-visible:outline-[Highlight]";
const FIELD = `${FOCUS} mt-2 block min-h-12 w-full min-w-0 rounded-xl border-2 border-transparent bg-white px-3 py-2.5 text-base text-ink`;

// Without JavaScript it still works: the form posts to the Server Action and
// the page comes back with the result.
export default function SignupForm({ labels }: { labels: SignupLabels }) {
  const [state, action, pending] = useActionState(requestSignup, INITIAL);
  const id = useId();

  const error = state.status === "error" ? state : null;
  const emailError = !pending && error?.field === "email";

  // Keep the live region mounted across submissions without moving focus.
  const status = (
    <div role="status" className="wrap-anywhere">
      {pending && <span className="sr-only">{labels.submitting}</span>}
      {state.status === "sent" && (
        <>
          <h3 className="flex items-center gap-3 text-xl font-semibold text-white">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-emerald-200 text-emerald-950">
              <svg viewBox="0 0 20 20" className="size-4" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
                <path d="m5 10.5 3.5 3.5L15 7" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
            {labels.successTitle}
          </h3>
          <p className="mt-3 text-lg leading-relaxed text-emerald-50">{state.message}</p>
        </>
      )}
    </div>
  );

  return (
    <>
      {status}
      {state.status !== "sent" && (
        <form action={action} className="@container relative min-w-0 wrap-anywhere">
          <label htmlFor={`${id}-email`} className="block font-medium text-white">
            {labels.emailLabel}
          </label>
          <input
            id={`${id}-email`}
            name="email"
            type="email"
            required
            autoComplete="email"
            inputMode="email"
            spellCheck={false}
            maxLength={254}
            defaultValue={error?.email}
            placeholder={labels.emailPlaceholder}
            aria-invalid={emailError || undefined}
            aria-describedby={emailError ? `${id}-error` : undefined}
            className={`${FIELD} placeholder:text-zinc-600 aria-[invalid=true]:border-red-700`}
          />
          {emailError && (
            <p id={`${id}-error`} role="alert" className="mt-2 font-medium text-red-100">
              {error.message}
            </p>
          )}

          <label htmlFor={`${id}-role`} className="mt-5 block font-medium text-white">
            {labels.roleLabel} <span className="font-normal text-emerald-100">({labels.optional})</span>
          </label>
          {/* Let the closed control wrap long choices where supported; keep the native picker. */}
          <select
            id={`${id}-role`}
            name="role"
            defaultValue={error?.role ?? ""}
            className={`${FIELD} @max-[18rem]:[appearance:base-select] @max-[18rem]:whitespace-normal @max-[18rem]:supports-[appearance:base-select]:flex`}
          >
            <option value="">{labels.roleChoose}</option>
            {labels.roles.map((role) => (
              <option key={role.value} value={role.value}>
                {role.label}
              </option>
            ))}
          </select>

          {/* For bots only: hidden from people and screen readers, skipped by Tab. */}
          <div aria-hidden="true" className="absolute -left-[9999px] size-px overflow-hidden">
            <label htmlFor={`${id}-company`}>{labels.honeypot}</label>
            <input id={`${id}-company`} name="company" type="text" tabIndex={-1} autoComplete="off" defaultValue="" />
          </div>

          {error && !emailError && !pending && (
            <p role="alert" className="mt-5 font-medium text-red-100">
              {error.message}
            </p>
          )}
          <button
            type="submit"
            disabled={pending}
            className={`${FOCUS} mt-6 min-h-12 w-full max-w-full cursor-pointer rounded-full bg-mint px-4 py-3 text-base font-semibold text-ink transition-colors hover:bg-white disabled:cursor-wait sm:w-auto sm:px-6`}
          >
            {pending ? labels.submitting : labels.submit}
          </button>
          <p className="mt-4 text-sm leading-relaxed text-emerald-50">{labels.privacy}</p>
        </form>
      )}
    </>
  );
}
