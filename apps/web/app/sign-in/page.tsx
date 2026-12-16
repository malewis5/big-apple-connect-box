import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { currentUserId } from "@/lib/auth/server";
import { getContent } from "../content";
import { SiteFooter } from "../info-page";
import { TEXT_LINK } from "../ui";
import SignInForm from "./sign-in-form";

export async function generateMetadata(): Promise<Metadata> {
  const { signIn } = await getContent();
  return { title: signIn.title, robots: { index: false, follow: false }, referrer: "no-referrer" };
}

// Only the redirect and invalid-link notice depend on the request. Never
// replace the email field when the session resolves while someone is typing.
async function LinkNotice({ searchParams }: PageProps<"/sign-in">) {
  const [id, query] = await Promise.all([currentUserId(), searchParams]);
  if (id) redirect(`/${id}`);
  if (!query.error) return null;
  const { signIn } = await getContent();
  return <p role="alert" className="text-red-800">{signIn.expired}</p>;
}

export default async function SignInPage(props: PageProps<"/sign-in">) {
  const { signIn } = await getContent();
  return (
    <>
      <main id="main" tabIndex={-1} className="flex-1 border-t border-ink/10 bg-white px-6 pt-10 pb-16 text-ink sm:pt-20 sm:pb-28">
        <div className="mx-auto max-w-md">
          <h1 className="text-3xl leading-tight font-semibold tracking-tight text-balance sm:text-[2rem]">{signIn.title}</h1>
          <SignInForm labels={signIn.form}>
            <Suspense fallback={null}><LinkNotice {...props} /></Suspense>
          </SignInForm>
          <p className="mt-6 text-sm leading-relaxed text-copy">
            {signIn.notice} <Link href="/privacy" className={TEXT_LINK}>{signIn.privacy}</Link>
          </p>
        </div>
      </main>
      <SiteFooter />
    </>
  );
}
