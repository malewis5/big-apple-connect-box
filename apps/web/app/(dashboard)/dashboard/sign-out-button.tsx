"use client";

import { Button } from "@ui-sdk/react/button";
import { useState } from "react";
import { authClient } from "@/lib/auth/client";
import { HEADER_CTA } from "../../ui";

export function SignOutButton({ label, error }: {
  label: string;
  error: string;
}) {
  const [failed, setFailed] = useState(false);

  async function signOut() {
    setFailed(false);
    const result = await authClient.signOut().catch(() => null);
    if (!result || result.error) setFailed(true);
    else window.location.replace("/sign-in");
  }

  return (
    <div>
      <Button className={`${HEADER_CTA} data-pending:cursor-wait`} onClick={signOut}>
        {label}
      </Button>
      {failed && <p role="alert" className="text-sm text-red-800">{error}</p>}
    </div>
  );
}
