"use client";

import { Button } from "@ui-sdk/react/button";
import NextLink from "next/link";
import { usePathname } from "next/navigation";
import type { ComponentProps } from "react";

// A link that tells screen readers, and shows sighted visitors, when it
// points at the page they are on.
export function NavLink({ href, children, ...props }: ComponentProps<typeof NextLink> & { href: string }) {
  const current = usePathname() === href;
  return (
    <Button render={<NextLink href={href} aria-current={current ? "page" : undefined} {...props} />}>
      {children}
    </Button>
  );
}
