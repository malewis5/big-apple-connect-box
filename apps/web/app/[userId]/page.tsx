import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { Suspense } from "react";
import { currentUserId } from "@/lib/auth/server";
import { isUserId } from "@/lib/auth/shared";
import { getContent } from "../content";

export async function generateMetadata(): Promise<Metadata> {
  const { header } = await getContent();
  return { title: header.account, robots: { index: false, follow: false }, referrer: "no-referrer" };
}

async function UserHome({ params }: PageProps<"/[userId]">) {
  const { userId } = await params;
  // Leave other unrecognized top-level paths to the site's normal 404.
  if (!isUserId(userId)) notFound();
  const signedInId = await currentUserId();
  if (!signedInId) redirect("/sign-in");
  if (signedInId !== userId) notFound();
  return <main id="main" tabIndex={-1} className="flex-1" />;
}

export default function Page(props: PageProps<"/[userId]">) {
  return <Suspense fallback={null}><UserHome {...props} /></Suspense>;
}
