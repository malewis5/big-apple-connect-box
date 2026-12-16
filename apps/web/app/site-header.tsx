import Link from "next/link";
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
      className="hidden shrink-0 self-end min-[370px]:block max-sm:h-auto max-sm:w-16 sm:order-first sm:row-span-2"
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

// The top of every page. It is drawn once, in layout.tsx, so it stays put
// when you move from one page to another. It holds the site's two doors:
// "Notify me" for residents (the main one, so it's the only button) and
// "For partners" for the city, advocates, funders and researchers.
export async function SiteHeader() {
  const { header } = await getContent();
  return (
    <>
      {/* The first stop for the Tab key: jump past the header. Hidden until focused. */}
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:rounded-full focus:bg-zinc-900 focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white"
      >
        {header.skip}
      </a>
      <aside className="border-b border-emerald-900/10 bg-emerald-50 text-sm leading-5 text-emerald-950">
        <div className={`${CONTAINER} grid items-center gap-x-2 pt-3 min-[370px]:grid-cols-[1fr_auto] sm:grid-cols-[auto_1fr] sm:gap-x-5 md:flex md:pt-0`}>
          <p className="text-pretty md:py-2 lg:py-4">
            <strong className="block font-semibold lg:inline">{header.notice.title}</strong>{" "}
            {header.notice.body}
          </p>
          <Neighborhood />
          <a
            href={CITY_PROGRAM_URL}
            rel="noreferrer"
            className="group col-span-full inline-flex min-h-11 items-center gap-1.5 justify-self-start rounded-sm font-semibold text-pretty text-emerald-800 underline decoration-emerald-700/40 underline-offset-4 hover:text-emerald-950 hover:decoration-current sm:col-span-1 md:ml-auto"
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
      {/* One row at every width. On a phone there's only room for the name and
          the button; partners find their section by scrolling or in the footer. */}
      <header className="mx-auto flex w-full max-w-6xl items-center justify-between gap-3 px-6 py-3 text-zinc-900">
        <Link href="/" className="flex min-h-11 min-w-0 items-center gap-2.5 text-sm font-semibold tracking-tight">
          <span className="size-2.5 shrink-0 rounded-full bg-emerald-500 shadow-[0_0_0_4px_rgb(16_185_129/0.15)]" />
          {SITE_NAME}
        </Link>
        <nav className="flex shrink-0 items-center gap-2 sm:gap-6">
          <TrackedLink
            href="/#partners"
            event="Partner clicked"
            place="header"
            className="hidden min-h-11 items-center text-sm font-medium text-zinc-600 transition hover:text-zinc-900 sm:flex"
          >
            {header.partners}
          </TrackedLink>
          <TrackedLink
            href="/#updates"
            event="Get updates clicked"
            place="header"
            className="flex min-h-11 items-center rounded-full bg-zinc-900 px-4 py-2 text-sm font-medium whitespace-nowrap text-white transition hover:bg-zinc-700"
          >
            {header.notify}
          </TrackedLink>
        </nav>
      </header>
    </>
  );
}
