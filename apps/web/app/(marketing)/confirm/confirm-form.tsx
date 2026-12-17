"use client";

import { Button } from "@ui-sdk/react/button";
import { useActionState, useSyncExternalStore } from "react";
import { confirmSignup, type ConfirmState } from "../../signup/actions";
import { Link } from "../../link";
import { BUTTON_PRIMARY, TEXT_LINK } from "../../ui";

type ConfirmLabels = {
  body: string;
  button: string;
  confirming: string;
  successTitle: string;
  successBody: string;
  missing: string;
  back: string;
};

// The code from the confirmation link, which comes after the # so the server
// never sees it in a page request. Read straight from the address bar; on the
// server (and in the prerendered page) there is none yet.
function subscribe(onChange: () => void) {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}
const readCode = () => decodeURIComponent(window.location.hash.slice(1));
const noCode = () => null;

const INITIAL: ConfirmState = { status: "idle" };

const BACK = `${TEXT_LINK} inline-flex min-h-11 max-w-full items-center`;

export default function ConfirmForm({ labels }: { labels: ConfirmLabels }) {
  const code = useSyncExternalStore(subscribe, readCode, noCode);
  const [state, action, pending] = useActionState(confirmSignup, INITIAL);

  if (state.status === "done") {
    return (
      <div role="status">
        <p className="flex items-center gap-3 text-2xl font-semibold">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-mint text-ink">
            <svg viewBox="0 0 20 20" className="size-5" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
              <path d="m5 10.5 3.5 3.5L15 7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          {labels.successTitle}
        </p>
        <p className="mt-4 text-lg leading-relaxed text-copy">{labels.successBody}</p>
        <Link href="/" className={`${BACK} mt-6`}>
          {labels.back}
        </Link>
      </div>
    );
  }

  // Still loading in the browser: show nothing rather than a false "missing".
  if (code === null) return <div className="min-h-12" />;

  if (!code) {
    return (
      <div>
        <p className="text-lg leading-relaxed text-copy">{labels.missing}</p>
        <Link href="/#updates" className={`${BACK} mt-4`}>
          {labels.back}
        </Link>
      </div>
    );
  }

  return (
    <form action={action}>
      <p className="text-lg leading-relaxed text-copy">{labels.body}</p>
      <input type="hidden" name="token" value={code} />
      <Button
        type="submit"
        disabled={pending}
        data-agent-confirm={labels.button}
        className={`${BUTTON_PRIMARY} mt-6`}
      >
        {pending ? labels.confirming : labels.button}
      </Button>
      {state.status === "error" && (
        <div role="alert" className="mt-6">
          <p className="text-lg leading-relaxed text-red-800">{state.message}</p>
          <Link href="/#updates" className={`${BACK} mt-2`}>
            {labels.back}
          </Link>
        </div>
      )}
    </form>
  );
}
