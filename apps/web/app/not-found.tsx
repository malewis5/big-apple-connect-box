import type { Metadata } from "next";
import { getContent } from "./content";
import { SiteFooter } from "./info-page";
import { Link } from "./link";
import { SiteHeader } from "./site-header";
import { BUTTON_PRIMARY, CONTAINER, PAGE_SHELL } from "./ui";

export async function generateMetadata(): Promise<Metadata> {
  const { notFound } = await getContent();
  return {
    title: notFound.metaTitle,
    openGraph: null,
    twitter: null,
    robots: { index: false, follow: true },
  };
}

function StreetCorner() {
  return (
    <svg aria-hidden="true" viewBox="0 0 480 360" className="block w-full text-ink" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
      <path fill="#d5f3e6" stroke="none" d="M42 321V218a198 198 0 0 1 396 0v103Z" />
      <circle cx="339" cy="110" r="55" fill="var(--color-sun)" stroke="none" />
      <path fill="var(--color-paper)" stroke="none" d="M290 128q6-15 26-12c7-28 52-30 60-1q25-4 30 13ZM69 147q5-14 20-13c9-24 41-22 48 1q17-2 22 12Z" />
      <path d="M95 93q8 0 12 7 4-7 12-7m9-13q6 0 9 5 3-5 9-5" />
      <path fill="#99d9c4" stroke="none" d="M42 321V207h48v37h45v-57h41v39h87v-51h55v50h39v-47h37v45h44v98Z" />
      <g transform="translate(382 152)">
        <path d="M-18 69l4-32h28l4 32m-33-22 29 17m0-17-29 17" />
        <path fill="#fac581" d="M-18 0h36v38q-18 6-36 0Z" />
        <path stroke="#b37448" strokeWidth="2" d="M-9 5v27M0 5v28M9 5v27" />
        <path fill="#408a78" d="M-23 1 0-14 23 1Q0 6-23 1Z" />
        <path d="M-19 13h38m-38 13h38" strokeWidth="2" />
      </g>
      <path fill="#397f72" d="M38 321V217h82v104m212 0V215h102v106" />
      <path fill="#66cba6" d="M112 321v-67h66v67m98 0v-80h63v80" />
      <path d="M32 217h92m-17 37h75m90-13h72m-17-26h112" strokeWidth="7" />
      <path strokeWidth="10" strokeLinecap="butt" d="M56 234v14m22-14v14m22-14v14m-44 15v14m22-14v14m22-14v14m29-9v14m19-14v14m145-26v14m21-14v14m39-38v14m22-14v14m22-14v14m20-14v14m-64 15v14m22-14v14m22-14v14m20-14v14" />
      <path d="M78 234v14m236 8v14m83-37v14" stroke="var(--color-sun)" strokeWidth="10" strokeLinecap="butt" />
      <path fill="#78deb2" d="M22 321q-13-19 10-26c-1-24 31-30 39-8q23-9 29 11c15-26 48-15 49 4q21-7 26 19Zm261 0q0-21 27-20c10-35 57-31 62-2q17-15 30-3c5-29 45-28 46 0q20 5 11 25Z" />
      <path fill="#45897a" d="M210 321V111a10 10 0 0 1 20 0v210Z" />
      <path d="M216 222v74" stroke="#acedd5" strokeWidth="4" />
      <path fill="#25695b" d="M203 321v-12l5-7h24l5 7v12Z" />
      <g transform="rotate(-6 220 164)">
        <rect x="100" y="119" width="240" height="90" rx="12" fill="currentColor" />
        <rect x="107" y="126" width="226" height="76" rx="6" stroke="#b7efda" strokeWidth="2" />
        <g stroke="var(--color-paper)" strokeWidth="8">
          <path d="M175 164h-44m17-17-17 17 17 17" />
          <path d="M215 144l-21 28h29m-6-10v23m82-41-21 28h29m-6-10v23" />
          <rect x="237" y="144" width="26" height="41" rx="13" />
        </g>
        <path d="M242 118v-14m16 14v-14m-20 14h8m8 0h8" />
        <path fill="#f9bd62" d="M218 69l-15 7 16 4" />
        <path fill="#fffdf7" d="M215 76c0-23 29-26 35-6l4 10 50 13-19 6c-20 20-69 16-70-23Z" />
        <path fill="#6fb9a8" d="M239 83q10-10 29 1l36 9-28 7q-25 7-37-17Z" />
        <path d="M258 86l6 8m3-6 5 5" strokeWidth="2" />
        <circle cx="226" cy="70" r="2.5" fill="currentColor" stroke="none" />
      </g>
      <path d="M12 321h456m-421 10h79m218 0h67m-243 5h87" />
    </svg>
  );
}

export default async function NotFound() {
  const { notFound } = await getContent();
  return (
    <div className={PAGE_SHELL}>
      <SiteHeader />
      <main id="main" tabIndex={-1} className={`${CONTAINER} grid flex-1 content-center items-center gap-8 py-10 sm:py-16 lg:grid-cols-[1.1fr_1fr] lg:gap-16 lg:py-20`}>
        <div className="mx-auto text-center lg:mx-0 lg:text-left">
          <p className="flex items-center justify-center gap-3 font-semibold text-emerald-800 lg:justify-start">
            <span aria-hidden="true" className="h-1 w-8 rounded-full bg-sun" />
            {notFound.eyebrow}
          </p>
          <h1 className="mt-4 text-4xl leading-tight font-semibold tracking-[-0.045em] text-balance sm:text-6xl xl:text-7xl">{notFound.title}</h1>
          <p className="mx-auto mt-5 max-w-[40ch] text-lg leading-relaxed text-pretty text-copy sm:text-xl lg:mx-0">{notFound.body}</p>
          <Link href="/" className={`${BUTTON_PRIMARY} mt-8`}>
            <span aria-hidden="true">←</span>
            {notFound.back}
          </Link>
        </div>
        <div className="row-start-1 mx-auto w-full max-w-60 sm:max-w-xs lg:col-start-2 lg:max-w-lg">
          <StreetCorner />
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}
