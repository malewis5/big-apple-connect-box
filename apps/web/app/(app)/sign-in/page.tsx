import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { currentUserId } from "@/lib/auth/server";
import { getContent } from "../../content";
import { TEXT_LINK } from "../../ui";
import SignInForm from "./sign-in-form";

export async function generateMetadata() {
  const { signIn } = await getContent();
  return { title: signIn.title };
}

// Only the redirect and invalid-link notice depend on the request. Never
// replace the email field when the session resolves while someone is typing.
async function LinkNotice({ searchParams }: PageProps<"/sign-in">) {
  const [id, query] = await Promise.all([currentUserId(), searchParams]);
  if (id) redirect("/dashboard");
  if (!query.error) return null;
  const { signIn } = await getContent();
  return <p role="alert" className="text-red-800">{signIn.expired}</p>;
}

export default async function SignInPage(props: PageProps<"/sign-in">) {
  const { signIn } = await getContent();
  return (
    <>
      <h1 className="text-3xl leading-tight font-semibold tracking-tight text-balance sm:text-[2rem]">{signIn.title}</h1>
      <SignInForm labels={signIn.form}>
        <Suspense fallback={null}><LinkNotice {...props} /></Suspense>
      </SignInForm>
      <p className="mt-6 text-sm leading-relaxed text-copy">
        {signIn.notice} <Link href="/privacy" className={TEXT_LINK}>{signIn.privacy}</Link>
      </p>
    </>
  );
}
