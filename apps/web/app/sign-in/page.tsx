import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { currentUserId } from "@/lib/auth/server";
import { getContent } from "../content";
import { SiteFooter } from "../info-page";
import { SECTION_TITLE, TEXT_LINK } from "../ui";
import SignInForm from "./sign-in-form";

export async function generateMetadata(): Promise<Metadata> {
  const { signIn } = await getContent();
  return { title: signIn.title, robots: { index: false, follow: false }, referrer: "no-referrer" };
}

async function SignIn({ searchParams }: PageProps<"/sign-in">) {
  const [id, query, { signIn }] = await Promise.all([currentUserId(), searchParams, getContent()]);
  if (id) redirect(`/${id}`);

  return (
    <div className="mx-auto w-full max-w-lg rounded-3xl border border-emerald-900/15 bg-white p-6 sm:p-10">
      <h1 className={SECTION_TITLE}>{signIn.title}</h1>
      <p className="mt-4 leading-relaxed text-copy">{signIn.body}</p>
      <SignInForm labels={signIn.form} linkError={Boolean(query.error)} />
      <p className="mt-6 text-sm leading-relaxed text-copy">
        {signIn.notice} <Link href="/privacy" className={TEXT_LINK}>{signIn.privacy}</Link>
      </p>
    </div>
  );
}

export default function SignInPage(props: PageProps<"/sign-in">) {
  return (
    <>
      <main id="main" tabIndex={-1} className="flex-1 bg-paper px-6 py-12 text-ink sm:py-20">
        <Suspense fallback={null}><SignIn {...props} /></Suspense>
      </main>
      <SiteFooter />
    </>
  );
}
