import { redirect } from "next/navigation";
import { currentUser } from "@/lib/auth/server";
import { getContent } from "../../content";
import { Link } from "../../link";
import { BUTTON_SECONDARY, CARD, PAGE_SHELL, TEXT_LINK } from "../../ui";
import { AccountHeader } from "../account-header";
import { ClaimForm } from "./claim-form";

export async function generateMetadata() {
  const { claim } = await getContent();
  return { title: claim.title };
}

// Resolve the account before showing a form. No client-side session swap.
export const instant = false;

export default async function ClaimPage() {
  const [user, { claim, dashboard }] = await Promise.all([currentUser(), getContent()]);
  if (!user) redirect("/sign-in?next=/claim");
  return (
    <>
      <AccountHeader>
        <Link href="/dashboard" className={BUTTON_SECONDARY}>{dashboard.title}</Link>
      </AccountHeader>
      <main id="main" className={`${PAGE_SHELL} items-center justify-center border-t border-ink/10 px-4 py-8`}>
        <div className="w-full max-w-md wrap-anywhere">
          <div className={CARD}>
            <ClaimArtwork />
            <div className="p-6 sm:p-8">
              <ClaimForm key={user.id} labels={claim} user={user} />
              <noscript>{claim.noscript}</noscript>
            </div>
          </div>
          <p className="mt-5 text-center text-sm"><Link href="/privacy" className={TEXT_LINK}>{claim.privacy}</Link></p>
        </div>
      </main>
    </>
  );
}

function ClaimArtwork() {
  return (
    <div className="flex h-24 items-center justify-center rounded-t-3xl bg-mint" aria-hidden="true">
      <svg width="144" height="76" viewBox="0 0 144 76" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="106" cy="25" r="18" fill="#ffd583" stroke="none" />
        <path d="M13 62h118M35 30l13-13h48l13 13" fill="white" />
        <rect x="35" y="30" width="74" height="32" rx="8" fill="white" />
        <circle cx="49" cy="46" r="4" fill="#72deb1" />
        <path d="M64 46h6m7 0h6m7 0h6M24 23l-7-6m12-2-2-7m-8 23-9-1" />
      </svg>
    </div>
  );
}
