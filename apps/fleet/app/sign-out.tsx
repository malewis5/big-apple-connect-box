"use client";

import { LogOut } from "lucide-react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { authClient } from "../lib/auth-client";

// Ends the session, then goes to sign in. The button stays pending while the
// request runs, so it can't be pressed twice.
export function SignOut({ className }: { className?: string }) {
  const router = useRouter();
  return (
    <Button
      variant="ghost"
      size="sm"
      className={cn("text-muted-foreground hover:text-foreground", className)}
      onClick={() => authClient.signOut({ fetchOptions: { onSuccess: () => router.push("/sign-in") } })}
    >
      <LogOut aria-hidden="true" strokeWidth={1.75} />
      <span>Sign out</span>
    </Button>
  );
}
