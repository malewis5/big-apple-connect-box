"use client";

import { track } from "@vercel/analytics";
import type { ComponentProps } from "react";
import { Link } from "./link";

// The custom events the site records, as named in Vercel Web Analytics. They
// show which calls to action people use. Custom events need a Pro or
// Enterprise plan; on Hobby, track() records nothing and nothing breaks.
type TrackedEvent = "Get updates clicked" | "How it works clicked" | "Partner clicked" | "Partner email clicked" | "GitHub clicked";

// A link that records a custom event when pressed. `place` says which copy of
// the link it was (the header, the hero, the partner section and so on).
// Native fragment navigation also moves the starting point for the next Tab.
export function TrackedLink({
  event,
  place,
  href,
  onClick,
  children,
  ...props
}: Omit<ComponentProps<"a">, "href"> & { href: string; event: TrackedEvent; place: string }) {
  const handleClick: ComponentProps<"a">["onClick"] = (e) => {
    track(event, { place });
    onClick?.(e);
  };
  return (
    <Link href={href} onClick={handleClick} {...props}>
      {children}
    </Link>
  );
}
