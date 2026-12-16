import { Button } from "@ui-sdk/react/button";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { currentUserId } from "@/lib/auth/server";
import { BoxMark } from "../../box-mark";
import { SITE_NAME } from "../../site";
import { getContent } from "../../content";
import { TEXT_LINK } from "../../ui";
import { MailSkyline } from "./mail-skyline";
import SignInForm from "./sign-in-form";

export async function generateMetadata() {
  const { signIn } = await getContent();
  return { title: signIn.form.title };
}

// Only the redirect and invalid-link notice depend on the request. Never
// replace the email field when the session resolves while someone is typing.
async function LinkNotice({ searchParams }: PageProps<"/sign-in">) {
  const [id, query] = await Promise.all([currentUserId(), searchParams]);
  if (id) redirect("/dashboard");
  if (!query.error) return null;
  const { signIn } = await getContent();
  return <p role="alert" className="mt-4 rounded-xl bg-red-50 px-4 py-3 text-sm leading-relaxed text-red-900">{signIn.expired}</p>;
}

export default async function SignInPage(props: PageProps<"/sign-in">) {
  const { signIn } = await getContent();
  return (
    <main className="flex flex-1 items-center justify-center bg-paper px-4 py-8 text-ink sm:py-12">
      <div className="w-full max-w-[28rem] min-w-0 wrap-anywhere">
        <div className="mb-6 text-center">
          <Button
            render={<Link href="/" />}
            className="inline-flex min-h-11 items-center gap-2.5 rounded-md font-semibold tracking-tight hover:text-emerald-800"
          >
            <BoxMark />
            <span translate="no">{SITE_NAME}</span>
          </Button>
        </div>
        <div className="rounded-3xl bg-white shadow-[0_12px_36px_-16px_rgb(7_63_53/0.18)] ring-1 ring-ink/10">
          <MailSkyline />
          <div className="p-6 sm:p-9">
            <SignInForm labels={signIn.form}>
              <Suspense fallback={null}><LinkNotice {...props} /></Suspense>
            </SignInForm>
          </div>
        </div>
        <p className="mx-auto mt-6 max-w-sm text-center text-sm leading-relaxed text-balance text-copy">
          {signIn.notice}{" "}
          <Button render={<Link href="/privacy" />} className={TEXT_LINK}>{signIn.privacy}</Button>
        </p>
      </div>
    </main>
  );
}
