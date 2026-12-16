"use client";

import { useActionState } from "react";
import { authClient } from "@/lib/auth/client";

export function SignOutButton({ label, error, className }: {
  label: string;
  error: string;
  className: string;
}) {
  const [failed, signOut, pending] = useActionState(async () => {
    try {
      const result = await authClient.signOut();
      if (result.error) return true;
      window.location.replace("/");
      return false;
    } catch {
      return true;
    }
  }, false);

  return (
    <form action={signOut}>
      <button className={className} type="submit" disabled={pending}>{label}</button>
      {failed && <p role="alert" className="text-sm text-red-800">{error}</p>}
    </form>
  );
}
