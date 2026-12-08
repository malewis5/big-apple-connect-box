"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { StatusIndicator } from "@/components/status-indicator";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { authClient } from "../../lib/auth-client";

// Signs in with Better Auth's client. Whatever is wrong, the words are the
// same, so the form does not say which emails are operators.
// Defense-in-depth against pre-hydration submit leaks: method="post" prevents
// query-string submission, and reading via refs avoids serializing credentials
// if a native submit ever fires before hydration.
export function SignInForm() {
  const router = useRouter();
  const emailRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);

  async function signIn(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const email = emailRef.current?.value ?? "";
    const password = passwordRef.current?.value ?? "";
    setPending(true);
    const { error } = await authClient.signIn.email({ email, password });
    setPending(false);
    setFailed(error !== null);
    if (!error) {
      router.push("/");
      router.refresh();
    }
  }

  return (
    <form method="post" onSubmit={signIn} className="flex flex-col gap-4">
      <Field>
        <FieldLabel>Email</FieldLabel>
        <Input ref={emailRef} type="email" autoComplete="username" required />
      </Field>
      <Field>
        <FieldLabel>Password</FieldLabel>
        <Input ref={passwordRef} type="password" autoComplete="current-password" required />
      </Field>
      {failed && (
        <p role="alert" className="rounded-md border border-error/30 bg-error-subtle px-3 py-2 text-sm text-error">
          <StatusIndicator status="error">Wrong email or password</StatusIndicator>
        </p>
      )}
      <Button type="submit" disabled={pending} className="mt-1 w-full">
        {pending ? "Signing in…" : "Sign in"}
      </Button>
    </form>
  );
}
