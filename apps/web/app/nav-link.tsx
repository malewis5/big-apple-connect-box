"use client";

import { usePathname } from "next/navigation";
import type { ComponentProps } from "react";
import { Link } from "./link";

type NavLinkProps = Omit<ComponentProps<"a">, "href"> & { href: string; prefetch?: boolean };

// A link that tells screen readers, and shows sighted visitors, when it
// points at the page they are on.
export function NavLink({ href, prefetch, children, ...props }: NavLinkProps) {
  const current = usePathname() === href;
  return (
    <Link href={href} prefetch={prefetch} aria-current={current ? "page" : undefined} {...props}>
      {children}
    </Link>
  );
}
