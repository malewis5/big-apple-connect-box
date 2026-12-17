import type { ReactNode } from "react";
import { BoxMark } from "./box-mark";
import { getContent } from "./content";
import { Link } from "./link";
import { CITY_PROGRAM_URL, SITE_NAME } from "./site";
import { TrackedLink } from "./tracked-link";
import { CONTAINER, HEADER_CTA } from "./ui";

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

// Public pages and the dashboard share the wordmark, spacing and skip link.
export async function SiteHeader({ children, showNotice = true }: {
  children?: ReactNode;
  showNotice?: boolean;
}) {
  const { header } = await getContent();
  return (
    <>
      {/* The first stop for the Tab key: jump past the header. Hidden until focused. */}
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:max-w-[calc(100%-2rem)] focus:rounded-xl focus:bg-ink focus:px-4 focus:py-3 focus:text-sm focus:font-medium focus:text-white"
      >
        {header.skip}
      </a>
      {showNotice && (
        <aside className="border-b border-ink/10 bg-mint text-sm leading-5 text-ink print:hidden">
          <div className={`${CONTAINER} grid items-center gap-x-5 pt-3 sm:grid-cols-[auto_1fr] md:flex md:pt-0`}>
            <p className="text-pretty md:py-2 lg:py-4">
              <strong className="block font-semibold lg:inline">{header.notice.title}</strong>{" "}
              <span className="hidden sm:inline">{header.notice.body}</span>
            </p>
            <Neighborhood />
            <Link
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
            </Link>
          </div>
        </aside>
      )}
      {/* Keep account actions together. When space is tight, show just the mark but keep its accessible name. */}
      <header className={`${CONTAINER} flex flex-wrap items-center gap-3 py-3 text-emerald-950 wrap-anywhere`}>
        <div className={children ? "@container min-w-0 flex-[1_1_2.75rem]" : "min-w-0 flex-[1_1_8rem]"}>
          <Link href="/" className="inline-flex min-h-11 min-w-11 items-center gap-2.5 rounded-sm text-sm font-semibold tracking-tight hover:text-emerald-800 sm:text-base">
            <BoxMark />
            <span translate="no" className={children ? "@max-[12rem]:sr-only" : undefined}>{SITE_NAME}</span>
          </Link>
        </div>
        {children ?? <MarketingNavigation />}
      </header>
    </>
  );
}

async function MarketingNavigation() {
  const { header } = await getContent();
  return (
    <nav className="ml-auto flex min-w-0 flex-wrap items-center gap-x-6 gap-y-2 print:hidden">
      <TrackedLink
        href="/#partners"
        event="Partner clicked"
        place="header"
        className="hidden min-h-11 items-center rounded-sm text-sm font-medium text-emerald-900 underline-offset-4 hover:text-ink hover:underline sm:flex"
      >
        {header.partners}
      </TrackedLink>
      <TrackedLink
        href="/#updates"
        event="Get updates clicked"
        place="header"
        className={HEADER_CTA}
      >
        {header.notify}
      </TrackedLink>
    </nav>
  );
}
