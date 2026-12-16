"use client";

import Link from "next/link";
import { useSelectedLayoutSegment } from "next/navigation";

export function AccountLink({ hasSessionCookie, signIn, dashboard }: {
  hasSessionCookie: boolean;
  signIn: string;
  dashboard: string;
}) {
  const segment = useSelectedLayoutSegment();
  if (!hasSessionCookie && segment === null) return null;

  return (
    <Link
      href={hasSessionCookie ? "/dashboard" : "/sign-in"}
      prefetch={false}
      className="col-start-1 row-start-1 inline-flex min-h-11 items-center rounded-sm underline-offset-4 hover:text-ink hover:underline"
    >
      {hasSessionCookie ? dashboard : signIn}
    </Link>
  );
}
