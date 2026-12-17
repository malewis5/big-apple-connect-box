"use client";

import { Button } from "@ui-sdk/react/button";
import { Field, FieldControl, FieldError, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@ui-sdk/react/select";
import { useActionState, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { requestSignup, type SignupState } from "./actions";
import { BUTTON_ON_DARK, FIELD_ERROR_DARK, FIELD_INPUT_DARK } from "../ui";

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

// The role control is the SDK Select after hydration, and a native <select>
// before it, so the form still posts without JavaScript. The two never render
// together, so a single control named "role" is submitted either way.
const subscribe = () => () => {};
const hydrated = () => true;
const prerender = () => false;

const ROLE_TRIGGER =
  "focus-visible:shadow-none focus-visible:outline-offset-4 focus-visible:outline-sun forced-colors:focus-visible:outline-[Highlight] mt-2 inline-flex min-h-12 w-full max-w-full cursor-pointer items-center justify-between gap-2 rounded-xl border-2 border-transparent bg-white px-3.5 py-2.5 text-left text-base text-ink data-placeholder:text-copy";
const ROLE_CONTENT =
  "max-h-[var(--available-height)] min-w-[var(--anchor-width)] overflow-y-auto rounded-xl bg-white p-1.5 shadow-card ring-1 ring-ink/10";
const ROLE_ITEM =
  "cursor-pointer rounded-lg px-3 py-2 text-base text-ink data-highlighted:bg-mint data-selected:font-semibold";

// Without JavaScript it still works: the form posts to the Server Action and
// the page comes back with the result.
export default function SignupForm({ labels }: { labels: SignupLabels }) {
  const [state, action, pending] = useActionState(requestSignup, INITIAL);
  const id = useId();
  const isHydrated = useSyncExternalStore(subscribe, hydrated, prerender);
  // The submission whose email error the user has dismissed; a later
  // submission returns a fresh state object, so its error shows again.
  const [dismissedState, setDismissedState] = useState<SignupState | null>(null);

  const error = state.status === "error" ? state : null;
  const emailError = !pending && error?.field === "email" && dismissedState !== state;

  // The "" value is the "Choose one" placeholder, selectable to clear a role.
  const roleItems = [{ value: "", label: labels.roleChoose }, ...labels.roles];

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
          <Field name="email" data-agent-secret invalid={emailError || undefined}>
            <FieldLabel className="block font-medium text-white">{labels.emailLabel}</FieldLabel>
            <Input
              type="email"
              required
              autoComplete="email"
              inputMode="email"
              spellCheck={false}
              maxLength={254}
              defaultValue={error?.email}
              placeholder={labels.emailPlaceholder}
              onValueChange={() => setDismissedState(state)}
              className={FIELD_INPUT_DARK}
            />
            {emailError && error && (
              <FieldError match className={FIELD_ERROR_DARK}>
                {error.message}
              </FieldError>
            )}
          </Field>

          <Field name="role">
            <FieldLabel className="mt-7 block font-medium text-white">
              {labels.roleLabel} <span className="font-normal text-emerald-100">({labels.optional})</span>
            </FieldLabel>
            {isHydrated ? (
              <Select items={roleItems} defaultValue={error?.role ?? ""}>
                <SelectTrigger className={ROLE_TRIGGER}>
                  <SelectValue />
                  {/* Down chevron; the SDK Select has no native picker arrow. */}
                  <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" className="shrink-0 text-copy">
                    <path d="m4 6 4 4 4-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </SelectTrigger>
                <SelectContent className={ROLE_CONTENT}>
                  {roleItems.map((role) => (
                    <SelectItem key={role.value} value={role.value} className={ROLE_ITEM}>
                      {role.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              // Native fallback: works without JS and keeps the mobile picker.
              <FieldControl
                name="role"
                render={<select />}
                defaultValue={error?.role ?? ""}
                className={`${FIELD_INPUT_DARK} @max-[18rem]:[appearance:base-select] @max-[18rem]:whitespace-normal @max-[18rem]:supports-[appearance:base-select]:flex`}
              >
                <option value="">{labels.roleChoose}</option>
                {labels.roles.map((role) => (
                  <option key={role.value} value={role.value}>
                    {role.label}
                  </option>
                ))}
              </FieldControl>
            )}
          </Field>

          {/* For bots only: hidden from people and screen readers, skipped by Tab. */}
          <div aria-hidden="true" className="absolute -left-[9999px] size-px overflow-hidden">
            <label htmlFor={`${id}-company`}>{labels.honeypot}</label>
            <input id={`${id}-company`} name="company" type="text" tabIndex={-1} autoComplete="off" defaultValue="" />
          </div>

          {error && error.field !== "email" && !pending && (
            <p role="alert" className="mt-5 font-medium text-red-100">
              {error.message}
            </p>
          )}
          <Button
            type="submit"
            disabled={pending}
            data-agent-confirm={labels.submit}
            className={`${BUTTON_ON_DARK} mt-8 w-full sm:w-auto`}
          >
            {pending ? labels.submitting : labels.submit}
          </Button>
          <p className="mt-5 text-sm leading-relaxed text-pretty text-emerald-50">{labels.privacy}</p>
        </form>
      )}
    </>
  );
}
