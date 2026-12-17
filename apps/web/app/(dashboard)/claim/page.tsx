import { getContent } from "../../content";
import { Link } from "../../link";
import { BUTTON_SECONDARY } from "../../ui";
import { AccountHeader } from "../account-header";
import SignInForm from "../sign-in/sign-in-form";
import { ClaimEntry } from "./claim-form";

export async function generateMetadata() {
  const { claim } = await getContent();
  return { title: claim.title };
}

export default async function ClaimPage() {
  const { claim, dashboard, signIn } = await getContent();
  return (
    <>
      <ClaimEntry
        labels={claim}
        header={
          <AccountHeader>
            <Link href="/dashboard" className={BUTTON_SECONDARY}>{dashboard.title}</Link>
          </AccountHeader>
        }
        signIn={
          <SignInForm destination="/claim" labels={{ ...signIn.form, title: claim.signInTitle, body: claim.signInBody }}>
            <p id="expired" role="alert" className="mt-4 hidden text-sm text-red-800 target:block">{signIn.expired}</p>
          </SignInForm>
        }
        artwork={<ClaimArtwork />}
      />
      <noscript>{claim.noscript}</noscript>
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
