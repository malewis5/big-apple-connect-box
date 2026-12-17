import { Button } from "@ui-sdk/react/button";
import Link from "next/link";
import { redirect } from "next/navigation";
import { currentUserId } from "@/lib/auth/server";
import { BoxMark } from "../../box-mark";
import { SITE_NAME } from "../../site";
import { getContent } from "../../content";
import { CARD, TEXT_LINK } from "../../ui";
import { MailSkyline } from "./mail-skyline";
import SignInForm from "./sign-in-form";

export async function generateMetadata() {
  const { signIn } = await getContent();
  return { title: signIn.form.title };
}

export const instant = false;

export default async function SignInPage({ searchParams }: PageProps<"/sign-in">) {
  const [id, query, { signIn, claim }] = await Promise.all([currentUserId(), searchParams, getContent()]);
  // Only these two local destinations can receive a sign-in link.
  const destination = query.next === "/claim" ? "/claim" : "/dashboard";
  if (id) redirect(destination);
  const labels = destination === "/claim"
    ? { ...signIn.form, title: claim.signInTitle, body: claim.signInBody }
    : signIn.form;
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
        <div className={CARD}>
          <MailSkyline />
          <div className="p-6 sm:p-9">
            <SignInForm key={destination} labels={labels} destination={destination}>
              {query.error && <p role="alert" className="mt-4 rounded-xl bg-red-50 px-4 py-3 text-sm leading-relaxed text-red-900">{signIn.expired}</p>}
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
