import { ChicagoHomes } from "../chicago-homes";
import { getContent } from "../content";
import { publicMetadata } from "../metadata";
import { HomeFaq } from "./home-disclosures";
import { ApartmentWindow, LitWindow, StepArt } from "../neighborhood";
import { Link } from "../link";
import SignupForm from "../signup/signup-form";
import { CONTACT_EMAIL, HOME_UPDATED, REPO, SITE_NAME, SITE_URL } from "../site";
import { TrackedLink } from "../tracked-link";
import { BUTTON_PRIMARY, BUTTON_SECONDARY, CARD, CONTAINER, EYEBROW_PILL, SECTION, SECTION_LEAD, SECTION_TITLE, TEXT_LINK, TEXT_LINK_DARK } from "../ui";

const COMMUNITY_SECTION = "py-14 sm:py-20 lg:py-24";
const COMMUNITY_GRID = `${CONTAINER} grid gap-y-10 lg:grid-cols-2 lg:items-center lg:gap-x-20 xl:gap-x-28`;
const COMMUNITY_LEAD = "mt-5 max-w-[44ch] text-lg leading-relaxed text-pretty sm:mt-6 sm:text-xl";

// The maker's own public profiles. They tell search engines and AI answer
// engines which Matt Lewis this is. Each one is a profile he links to from
// his GitHub page or his own website. Only list a profile that really exists.
const AUTHOR_PROFILES = [
  "https://github.com/malewis5",
  "https://www.linkedin.com/in/malewis5",
  "https://twitter.com/mttlws",
  "https://www.mattech.fyi",
];

export async function generateMetadata() {
  const { site } = await getContent();
  return publicMetadata(site.title, site.description);
}

export default async function Home() {
  const c = await getContent();
  const { hero, how, chicago, partners, signup, faq } = c;

  // Structured data for search engines and AI answer engines. Every entry
  // describes something the page shows, in the same words, as Google requires.
  const jsonLd = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebSite",
        "@id": `${SITE_URL}/#website`,
        url: SITE_URL,
        name: SITE_NAME,
        description: c.site.description,
        inLanguage: "en-US",
        publisher: { "@id": `${SITE_URL}/#author` },
        image: `${SITE_URL}/opengraph-image`,
      },
      {
        "@type": "WebPage",
        "@id": `${SITE_URL}/#webpage`,
        url: SITE_URL,
        name: c.site.title,
        headline: hero.title,
        keywords: c.site.product,
        image: `${SITE_URL}/opengraph-image`,
        description: c.site.description,
        inLanguage: "en-US",
        dateModified: HOME_UPDATED,
        isPartOf: { "@id": `${SITE_URL}/#website` },
        about: { "@id": `${SITE_URL}/#software` },
        author: { "@id": `${SITE_URL}/#author` },
        hasPart: [
          { "@id": `${SITE_URL}/#how-it-works` },
          { "@id": `${SITE_URL}/#chicago` },
          { "@id": `${SITE_URL}/#faq` },
        ],
        citation: { "@type": "CreativeWork", url: chicago.report.href },
      },
      {
        "@type": "Person",
        "@id": `${SITE_URL}/#author`,
        name: "Matt Lewis",
        description: `Matt Lewis makes and maintains the ${SITE_NAME} as an independent, open-source project that measures home internet for NYCHA residents.`,
        url: "https://github.com/malewis5",
        sameAs: AUTHOR_PROFILES,
        contactPoint: { "@type": "ContactPoint", email: CONTACT_EMAIL, contactType: "partnerships and press" },
      },
      {
        "@type": "SoftwareApplication",
        "@id": `${SITE_URL}/#software`,
        name: SITE_NAME,
        description:
          "An open-source program that measures home internet speed, latency and reliability on a regular schedule.",
        image: `${SITE_URL}/icons/connect-box-512.png`,
        applicationCategory: "UtilitiesApplication",
        operatingSystem: "Linux, Raspberry Pi OS",
        isAccessibleForFree: true,
        offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
        license: `${REPO}/blob/main/LICENSE`,
        codeRepository: REPO,
        downloadUrl: `${REPO}/releases/latest`,
        author: { "@id": `${SITE_URL}/#author` },
        url: SITE_URL,
        sameAs: [REPO],
        audience: {
          "@type": "Audience",
          audienceType: "NYCHA residents and New York City public housing households",
        },
      },
      // The three steps in the setup guide.
      {
        "@type": "HowTo",
        "@id": `${SITE_URL}/#how-it-works`,
        name: how.title,
        description: hero.body,
        step: how.steps.map((step, k) => ({ "@type": "HowToStep", position: k + 1, name: step.title, text: step.body })),
      },
      {
        "@type": "WebPageElement",
        "@id": `${SITE_URL}/#chicago`,
        name: chicago.title,
        description: `${chicago.eyebrow}. ${chicago.body} ${chicago.findingTitle} ${chicago.findings.map((item) => `${item.label}: ${item.body}`).join(" ")}`,
        citation: { "@type": "CreativeWork", url: chicago.report.href },
      },
      {
        "@type": "FAQPage",
        "@id": `${SITE_URL}/#faq`,
        mainEntity: faq.items.map((item) => ({
          "@type": "Question",
          name: item.question,
          acceptedAnswer: { "@type": "Answer", text: item.answer },
        })),
      },
    ],
  };

  return (
    <div className="flex-1 bg-paper text-ink">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, "\\u003c") }}
      />
      <main id="main" tabIndex={-1} className="[overflow-wrap:anywhere]">
        <section className="pt-7 pb-10 sm:pt-10 sm:pb-14 lg:pt-12 lg:pb-18">
          <div className={`${CONTAINER} grid items-center gap-7 lg:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)] lg:gap-10`}>
            <div>
              <p className="flex items-center gap-3 text-base font-semibold text-emerald-800">
                <span aria-hidden="true" className="h-1 w-8 shrink-0 rounded-full bg-sun" />
                {hero.eyebrow}
              </p>
              <h1 className="mt-3 max-w-[15ch] text-[2.375rem] leading-[1.03] font-semibold tracking-[-0.045em] text-balance min-[370px]:text-[2.75rem] sm:text-6xl xl:text-[4.25rem]">
                {hero.title}
              </h1>
              <p className={`${SECTION_LEAD} text-copy max-[370px]:text-base`}>{hero.body}</p>
              <div className="mt-6 flex flex-wrap items-center gap-x-3 gap-y-1 max-sm:justify-between sm:mt-8 sm:gap-x-6">
                <TrackedLink href="#updates" event="Get updates clicked" place="hero" className={`${BUTTON_PRIMARY} max-sm:w-full`}>
                  {hero.primary}
                </TrackedLink>
                <TrackedLink href="#how-it-works" event="How it works clicked" place="hero" className={`${TEXT_LINK} inline-flex min-h-11 items-center gap-1.5 max-sm:text-sm`}>
                  {hero.guide}
                  <svg aria-hidden="true" viewBox="0 0 20 20" className="size-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M10 3v14m-6-6 6 6 6-6" />
                  </svg>
                </TrackedLink>
                {/* On larger screens the pilot link is already in the header. */}
                <TrackedLink href="#partners" event="Partner clicked" place="hero" className={`${TEXT_LINK} inline-flex min-h-11 items-center text-sm sm:hidden`}>
                  {hero.pilot}
                </TrackedLink>
              </div>
            </div>
            <div className="mx-auto hidden w-full max-w-xl sm:block lg:max-w-none">
              <ApartmentWindow />
            </div>
          </div>
        </section>

        <section id="how-it-works" aria-labelledby="how-title" className={`${SECTION} border-t border-ink/15 bg-white`}>
          {/* Keep old #demo links pointing to the start of the guide. */}
          <div id="demo" className={`${CONTAINER} scroll-mt-8`}>
            <h2 id="how-title" className={SECTION_TITLE}>{how.title}</h2>
            <ol className="mt-7 grid gap-y-10 sm:mt-10 lg:grid-cols-3 lg:gap-x-10">
              {how.steps.map((step, k) => (
                <li key={step.key} className="grid content-start gap-4 sm:grid-cols-[2fr_3fr] sm:items-center sm:gap-7 lg:grid-cols-1 lg:gap-5">
                  <div className="mx-auto aspect-2/1 w-full max-w-sm">
                    <StepArt step={step.key} />
                  </div>
                  <div>
                    <h3 className="flex items-start gap-3 text-xl leading-8 font-semibold tracking-tight text-pretty lg:text-2xl">
                      <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-full bg-sun text-lg font-bold tabular-nums">
                        {k + 1}
                      </span>
                      {step.title}
                      {k < how.steps.length - 1 && (
                        <span aria-hidden="true" className="mt-4 -mr-7 hidden grow border-t-2 border-dotted border-emerald-800/40 lg:block" />
                      )}
                    </h3>
                    <p className="mt-2 max-w-[52ch] text-lg leading-relaxed text-pretty text-copy">{step.body}</p>
                  </div>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section id="chicago" aria-labelledby="chicago-title" className={`${SECTION} bg-mint`}>
          <div className={`${CONTAINER} grid gap-y-7 sm:gap-y-9 lg:grid-cols-[1fr_1.08fr] lg:items-center lg:gap-x-12 xl:gap-x-16`}>
            <div className="max-w-[58ch]">
              <p className="flex items-center gap-3 font-semibold text-emerald-800">
                <span aria-hidden="true" className="h-1 w-8 shrink-0 rounded-full bg-sun" />
                {chicago.eyebrow}
              </p>
              <h2 id="chicago-title" className={`${SECTION_TITLE} mt-3`}>{chicago.title}</h2>
              <p className="mt-6 text-lg leading-relaxed text-pretty text-copy sm:text-xl">{chicago.body}</p>
              <p className="mt-5 text-lg leading-relaxed font-medium text-pretty sm:text-xl">{chicago.takeaway}</p>
              <p className="mt-4 text-sm leading-relaxed text-copy">{chicago.note}</p>
            </div>
            <aside aria-labelledby="chicago-findings" className={`${CARD} @container overflow-hidden`}>
              <div className="grid items-end gap-x-4 border-b border-ink/10 bg-mint/35 px-5 pt-5 @sm:grid-cols-[1fr_30%] @sm:px-8 @sm:pt-7">
                <div className="pb-5 @sm:pb-6">
                  <p className={EYEBROW_PILL}>{chicago.findingLabel}</p>
                  <h3 id="chicago-findings" className="mt-3 text-xl leading-tight font-semibold tracking-tight text-balance @sm:text-2xl">{chicago.findingTitle}</h3>
                </div>
                <div className="w-32 justify-self-end @sm:w-full">
                  <ChicagoHomes />
                </div>
              </div>
              <div className="px-5 pb-5 @sm:px-8 @sm:pb-7">
                <dl className="divide-y divide-ink/10">
                  {chicago.findings.map((item) => (
                    <div key={item.key} className="grid gap-x-4 gap-y-1 py-4 @sm:grid-cols-[6.5rem_1fr]">
                      <dt className="font-semibold text-ink">{item.label}</dt>
                      <dd className="leading-6 text-pretty text-copy">{item.body}</dd>
                    </div>
                  ))}
                </dl>
                <Link href={chicago.report.href} className={`${BUTTON_SECONDARY} mt-2 w-full @sm:w-auto`}>{chicago.report.label}</Link>
              </div>
            </aside>
          </div>
        </section>

        <section id="partners" aria-labelledby="partners-title" className={COMMUNITY_SECTION}>
          <div className={COMMUNITY_GRID}>
            <div>
              <h2 id="partners-title" className={SECTION_TITLE}>{partners.title}</h2>
              <p className={`${COMMUNITY_LEAD} text-copy`}>{partners.body}</p>
              <TrackedLink href={partners.emailHref} event="Partner email clicked" place="partners" className={`${BUTTON_PRIMARY} mt-8`}>
                {partners.email}
              </TrackedLink>
            </div>
            <div>
              <h3 className="text-2xl font-semibold tracking-tight">{partners.aimsLabel}</h3>
              <dl className="mt-7 space-y-7">
                {partners.aims.map((item) => (
                  <div key={item.key} className="relative pl-8">
                    <dt className="text-lg font-semibold">
                      <span aria-hidden="true" className="absolute top-2 left-0 size-3 rounded-sm bg-sun ring-1 ring-ink/40" />
                      {item.label}
                    </dt>
                    <dd className="mt-1.5 leading-relaxed text-pretty text-copy">{item.body}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>
        </section>

        <section id="updates" aria-labelledby="updates-title" className={`${COMMUNITY_SECTION} bg-ink text-white`}>
          <div className={COMMUNITY_GRID}>
            <div className="lg:self-start">
              <div className="mb-6 w-16 sm:w-20"><LitWindow /></div>
              <h2 id="updates-title" className={SECTION_TITLE}>{signup.title}</h2>
              <p className={`${COMMUNITY_LEAD} text-mint`}>{signup.body}</p>
            </div>
            <div className="min-w-0 max-w-xl lg:self-start">
              <SignupForm
                labels={{
                  emailLabel: signup.emailLabel,
                  emailPlaceholder: signup.emailPlaceholder,
                  roleLabel: signup.roleLabel,
                  optional: signup.optional,
                  roleChoose: signup.roleChoose,
                  roles: signup.roles,
                  honeypot: signup.honeypot,
                  submit: signup.submit,
                  submitting: signup.submitting,
                  successTitle: signup.successTitle,
                  privacy: signup.privacy((chunks) => (
                    <Link href="/privacy" className={TEXT_LINK_DARK}>
                      {chunks}
                    </Link>
                  )),
                }}
              />
            </div>
          </div>
        </section>

        <section id="faq" aria-labelledby="faq-title" className={COMMUNITY_SECTION}>
          <div className={`${CONTAINER} grid items-start gap-y-8 lg:grid-cols-[1fr_2fr] lg:gap-x-16`}>
            <h2 id="faq-title" className={`${SECTION_TITLE} lg:pt-5`}>{faq.title}</h2>
            <HomeFaq items={faq.items} />
          </div>
        </section>
      </main>
    </div>
  );
}
