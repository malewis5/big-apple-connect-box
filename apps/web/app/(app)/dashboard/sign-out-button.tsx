"use client";

import { useActionState } from "react";
import { authClient } from "@/lib/auth/client";

export function SignOutButton({ label, error }: {
  label: string;
  error: string;
}) {
  const [failed, signOut, pending] = useActionState(async () => {
    try {
      const result = await authClient.signOut();
      if (result.error) return true;
      window.location.replace("/sign-in");
      return false;
    } catch {
      return true;
    }
  }, false);

  return (
    <form action={signOut}>
      <button className="min-h-11 rounded-sm text-sm font-medium underline underline-offset-4 disabled:opacity-60" type="submit" disabled={pending}>{label}</button>
      {failed && <p role="alert" className="text-sm text-red-800">{error}</p>}
    </form>
  );
}
