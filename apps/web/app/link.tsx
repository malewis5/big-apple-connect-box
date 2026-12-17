import { Button } from "@ui-sdk/react/button";
import NextLink from "next/link";
import type { ComponentProps } from "react";

type LinkProps = Omit<ComponentProps<"a">, "href"> & { href: string; prefetch?: boolean };

// A link that becomes a UI SDK button link. Internal paths render Next's Link;
// fragments and external URLs render a native anchor, so fragment navigation
// keeps the next Tab's starting point and off-site links don't route client-side.
export function Link({ href, prefetch, children, ...props }: LinkProps) {
  if (href.includes("#") || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//")) {
    return <Button render={<a href={href} {...props} />}>{children}</Button>;
  }
  return <Button render={<NextLink href={href} prefetch={prefetch} {...props} />}>{children}</Button>;
}
