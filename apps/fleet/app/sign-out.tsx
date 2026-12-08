"use client";

import { Button } from "@ui-sdk/react/button";
import { useRouter } from "next/navigation";
import { authClient } from "../lib/auth-client";

// Ends the session, then goes to sign in.
export function SignOut() {
  const router = useRouter();
  return (
    <Button onClick={() => authClient.signOut({ fetchOptions: { onSuccess: () => router.push("/sign-in") } })}>Sign out</Button>
  );
}
