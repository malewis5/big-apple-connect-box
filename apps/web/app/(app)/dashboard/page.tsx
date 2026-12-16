import { redirect } from "next/navigation";
import { Suspense } from "react";
import { currentUserId } from "@/lib/auth/server";
import { getContent } from "../../content";
import { SignOutButton } from "./sign-out-button";

export async function generateMetadata() {
  const { dashboard } = await getContent();
  return { title: dashboard.title };
}

async function Dashboard() {
  if (!(await currentUserId())) redirect("/sign-in");
  const { dashboard } = await getContent();
  return (
    <div className="flex flex-wrap items-center justify-between gap-4">
      <h1 className="text-3xl font-semibold tracking-tight">{dashboard.title}</h1>
      <SignOutButton label={dashboard.signOut} error={dashboard.signOutError} />
    </div>
  );
}

export default function DashboardPage() {
  return <Suspense fallback={null}><Dashboard /></Suspense>;
}
