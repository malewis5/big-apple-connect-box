import type { ReactNode } from "react";
import { getContent } from "../content";
import { SiteHeader } from "../site-header";
import { SignOutButton } from "./dashboard/sign-out-button";

export async function AccountHeader({ children }: { children?: ReactNode }) {
  const { dashboard } = await getContent();
  return (
    <SiteHeader showNotice={false}>
      <nav className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2 print:hidden">
        {children}
        <SignOutButton label={dashboard.signOut} error={dashboard.signOutError} />
      </nav>
    </SiteHeader>
  );
}
