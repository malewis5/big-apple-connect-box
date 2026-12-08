"use client";

import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { Input } from "@ui-sdk/react/input";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { authClient } from "../../lib/auth-client";
import { Mark } from "../mark";

// Signs in with Better Auth's client. Whatever is wrong, the words are the
// same, so the form does not say which emails are operators.
export function SignInForm() {
  const router = useRouter();
  const [failed, setFailed] = useState(false);
  const [pending, setPending] = useState(false);

  async function signIn(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setPending(true);
    const { error } = await authClient.signIn.email({ email: String(form.get("email")), password: String(form.get("password")) });
    setPending(false);
    setFailed(error !== null);
    if (!error) {
      router.push("/");
      router.refresh();
    }
  }

  return (
    <form onSubmit={signIn} className="vbg-stack" data-gap="group">
      <Field name="email">
        <FieldLabel>Email</FieldLabel>
        <Input type="email" autoComplete="username" required />
      </Field>
      <Field name="password">
        <FieldLabel>Password</FieldLabel>
        <Input type="password" autoComplete="current-password" required />
      </Field>
      {failed && (
        <p role="alert">
          <Mark of="failing">Wrong email or password</Mark>
        </p>
      )}
      <div>
        <Button type="submit" disabled={pending}>
          Sign in
        </Button>
      </div>
    </form>
  );
}
