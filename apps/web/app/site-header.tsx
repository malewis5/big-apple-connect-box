import Link from "next/link";
import { Suspense } from "react";
import { currentUserId } from "@/lib/auth/server";
import { SignOutButton } from "./sign-in/sign-out-button";
import { BoxMark } from "./box-mark";
import { getContent } from "./content";
import { CITY_PROGRAM_URL, SITE_NAME } from "./site";
import { TrackedLink } from "./tracked-link";
import { CONTAINER } from "./ui";

function Neighborhood() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 96 48"
      width="96"
      height="48"
      className="order-first row-span-2 hidden shrink-0 self-end sm:block"
    >
      <circle cx="69" cy="18" r="12" fill="#fcd582" />
      <path fill="#a7e4ce" d="M3 48V34h9V21h12v27m27 0V24h5v-5h7v29m13 0V28h7v-5h7v25" />
      <g stroke="#065f46" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round">
        {/* Rooftop water tower and a pair of birds. */}
        <path d="M35 21v-6m9 6v-6m-9 1 9 5m-9 0 9-5M9 11q3 0 4 3 1-3 4-3m2-5q2 0 3 2 1-2 3-2" fill="none" />
        <path d="M33 7h13v9H33z" fill="#6edbb3" />
        <path d="m31 7 8.5-5L48 7z" fill="#065f46" />
        <path d="M25 48V21h29v27" fill="#f0fdf4" />
        <path d="M53 48V31h25v17M7 48V33h20v15" fill="#6edbb3" />
        <path d="M23 21h33m-5 10h29M5 33h24" />
        <path strokeWidth="3" d="M33 27v2m7-2v2m7-2v2m-14 6v2m7-2v2m7-2v2m-14 6v2m14-2v2m-34-6v2m8-2v2m38-4v2m7-2v2m7-2v2" />
      </g>
    </svg>
  );
}

const ACCOUNT_ROW = "col-start-1 row-start-1 flex flex-wrap items-center justify-end gap-x-3 text-sm font-medium min-[30rem]:gap-x-6";
const ACCOUNT_LINK = "inline-flex min-h-11 items-center rounded-sm text-sm font-medium text-emerald-900 underline-offset-4 hover:text-ink hover:underline";

async function AccountLinks() {
  const [{ header }, id] = await Promise.all([getContent(), currentUserId()]);
  if (!id) return <Link href="/sign-in" className={ACCOUNT_LINK}>{header.signIn}</Link>;
  return (
    <>
      <Link href={`/${id}`} className={ACCOUNT_LINK}>{header.account}</Link>
      <SignOutButton label={header.signOut} error={header.signOutError} className={ACCOUNT_LINK} />
    </>
  );
}

// Shared by every page. The City help link comes before the project navigation.
export async function SiteHeader() {
  const { header } = await getContent();
  return (
    <>
      {/* The first stop for the Tab key: jump past the header. Hidden until focused. */}
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:max-w-[calc(100%-2rem)] focus:rounded-xl focus:bg-emerald-950 focus:px-4 focus:py-3 focus:text-sm focus:font-medium focus:text-white"
      >
        {header.skip}
      </a>
      <aside className="border-b border-emerald-900/10 bg-emerald-50 text-sm leading-5 text-emerald-950">
        <div className={`${CONTAINER} grid items-center gap-x-5 pt-3 sm:grid-cols-[auto_1fr] md:flex md:pt-0`}>
          <p className="text-pretty md:py-2 lg:py-4">
            <strong className="block font-semibold lg:inline">{header.notice.title}</strong>{" "}
            <span className="hidden sm:inline">{header.notice.body}</span>
          </p>
          <Neighborhood />
          <a
            href={CITY_PROGRAM_URL}
            rel="noreferrer"
            className="group inline-flex min-h-11 items-center gap-1.5 justify-self-start rounded-sm font-semibold text-pretty text-emerald-800 underline decoration-emerald-700/40 underline-offset-4 hover:text-emerald-950 hover:decoration-current md:ml-auto"
          >
            {header.notice.link}
            <svg
              aria-hidden="true"
              viewBox="0 0 16 16"
              width="16"
              height="16"
              className="shrink-0 motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5 motion-safe:group-hover:-translate-y-0.5"
            >
              <path d="M3.5 12.5 12.5 3.5m-8 0h8v8" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </a>
        </div>
      </aside>
      {/* Let the name wrap first, then move navigation below it at large text sizes. */}
      <header className={`${CONTAINER} flex flex-wrap items-center gap-3 py-3 text-emerald-950 wrap-anywhere`}>
        <div className="min-w-0 flex-[1_1_8rem]">
          <Link href="/" className="inline-flex min-h-11 items-center gap-2.5 rounded-sm text-sm font-semibold tracking-tight hover:text-emerald-800 sm:text-base">
            <BoxMark />
            {SITE_NAME}
          </Link>
        </div>
        <nav className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 max-[30rem]:w-full min-[30rem]:gap-x-6">
          {/* Size the slot from the longer signed-in row before the session streams in. */}
          <div className="grid min-w-0">
            <div aria-hidden="true" className={`${ACCOUNT_ROW} invisible`}>
              <span className="inline-flex min-h-11 items-center">{header.account}</span>
              <span className="inline-flex min-h-11 items-center">{header.signOut}</span>
            </div>
            <div className={`${ACCOUNT_ROW} max-[30rem]:justify-start`}>
              <Suspense fallback={null}>
                <AccountLinks />
              </Suspense>
            </div>
          </div>
          <TrackedLink
            href="/#partners"
            event="Partner clicked"
            place="header"
            className="hidden min-h-11 items-center rounded-sm text-sm font-medium text-emerald-900 underline-offset-4 hover:text-emerald-950 hover:underline sm:flex"
          >
            {header.partners}
          </TrackedLink>
          <TrackedLink
            href="/#updates"
            event="Get updates clicked"
            place="header"
            className="flex min-h-11 items-center rounded-full bg-ink px-4 py-2 text-center text-sm font-semibold text-white transition-colors hover:bg-emerald-950"
          >
            {header.notify}
          </TrackedLink>
        </nav>
      </header>
    </>
  );
}
