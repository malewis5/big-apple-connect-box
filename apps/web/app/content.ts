import { LINK_MINUTES } from "@/lib/auth/shared";
import type { ReactNode } from "react";
import { cache } from "react";
import { getTranslations } from "next-intl/server";
import {
  CITY_PROGRAM_URL,
  CONTACT_EMAIL,
  DEFAULT_LOCALE,
  FCC_LABEL_URL,
  INFO_PAGES,
  PAGE_UPDATED,
  SIGNUP_ROLES,
  SITE_NAME,
  type InfoSlug,
} from "./site";

// The site's words, read from messages/<locale>.json through next-intl and
// shaped for the pages, the Markdown versions, llms.txt and the structured
// data, so they all say the same thing.
//
// Lists (steps, questions, page sections) are objects in the catalog, keyed
// by a stable name. Their order in the file is the order on the page, and
// every string goes through next-intl, so a translation only has to keep the
// same keys.

type Translator = {
  (key: string, values?: Record<string, string | number>): string;
  rich(key: string, values: Record<string, (chunks: ReactNode) => ReactNode>): ReactNode;
  raw(key: string): unknown;
  has(key: string): boolean;
};

type InfoPage = {
  slug: InfoSlug;
  title: string;
  description: string;
  // The day this page's words last changed, as YYYY-MM-DD, for the sitemap.
  updated: string;
  sections: { title: string; paragraphs: string[]; links: { label: string; href: string }[] }[];
};

async function load(locale: string) {
  // Passing the locale keeps next-intl from reading the request (i18n/request.ts).
  const t = (await getTranslations({ locale })) as unknown as Translator;
  // Some lists are optional, like a page section's links.
  const keys = (path: string) => {
    if (!t.has(path)) return [];
    const value = t.raw(path);
    return value && typeof value === "object" ? Object.keys(value) : [];
  };
  const list = <T>(path: string, item: (key: string, at: string) => T) =>
    keys(path).map((key) => item(key, `${path}.${key}`));

  const infoPage = (slug: InfoSlug): InfoPage => {
    const at = `Pages.${slug}`;
    return {
      slug,
      title: t(`${at}.title`),
      description: t(`${at}.description`),
      updated: PAGE_UPDATED[slug],
      sections: list(`${at}.sections`, (_, s) => ({
        title: t(`${s}.title`),
        paragraphs: list(`${s}.paragraphs`, (_, p) => t(p)),
        links: list(`${s}.links`, (_, l) => ({ label: t(`${l}.label`), href: t(`${l}.href`) })),
      })),
    };
  };

  const faqLinks: Record<string, { href: string; label: string } | undefined> = {
    program: { href: CITY_PROGRAM_URL, label: t("Header.notice.link") },
    privacy: { href: "/privacy", label: t("Home.faq.items.privacy.label") },
    speeds: { href: FCC_LABEL_URL, label: t("Home.faq.items.speeds.label") },
  };

  return {
    locale,
    site: {
      title: `${SITE_NAME}: ${t("Home.title", { product: t("Home.product") })}`,
      product: t("Home.product"),
      tagline: t("Site.tagline"),
      imageDescription: t("Site.imageDescription"),
      description: t("Site.description"),
      disclaimer: t("Site.disclaimer"),
    },
    header: {
      skip: t("Header.skip"),
      notice: {
        title: t("Header.notice.title"),
        body: t("Header.notice.body"),
        link: t("Header.notice.link"),
      },
      notify: t("Header.notify"),
      partners: t("Header.partners"),
    },
    footer: {
      project: t("Footer.project"),
      site: t("Footer.site"),
      contact: t("Footer.contact"),
      github: t("Footer.github"),
      sources: t("Footer.sources"),
    },
    hero: {
      eyebrow: t("Home.hero.eyebrow"),
      title: t("Home.hero.title"),
      body: t("Home.hero.body", { name: SITE_NAME }),
      primary: t("Home.hero.primary"),
      guide: t("Home.hero.guide"),
      pilot: t("Home.hero.pilot"),
    },
    how: {
      title: t("Home.how.title", { name: SITE_NAME }),
      steps: list("Home.how.steps", (key, s) => ({ key, title: t(`${s}.title`), body: t(`${s}.body`) })),
    },
    chicago: {
      eyebrow: t("Home.chicago.eyebrow"),
      title: t("Home.chicago.title"),
      body: t("Home.chicago.body"),
      findingLabel: t("Home.chicago.findingLabel"),
      findingTitle: t("Home.chicago.findingTitle"),
      findings: list("Home.chicago.findings", (key, f) => ({
        key,
        label: t(`${f}.label`),
        body: t(`${f}.body`),
      })),
      takeaway: t("Home.chicago.takeaway"),
      report: {
        label: t("Home.chicago.report.label"),
        href: t("Home.chicago.report.href"),
      },
      note: t("Home.chicago.note"),
    },
    partners: {
      title: t("Home.partners.title"),
      body: t("Home.partners.body"),
      aimsLabel: t("Home.partners.aimsLabel"),
      aims: list("Home.partners.aims", (key, p) => ({ key, label: t(`${p}.label`), body: t(`${p}.body`) })),
      email: t("Home.partners.email"),
      emailHref: `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent(t("Home.partners.emailSubject"))}`,
    },
    signup: {
      title: t("Home.signup.title"),
      body: t("Home.signup.body"),
      emailLabel: t("Home.signup.emailLabel"),
      emailPlaceholder: t("Home.signup.emailPlaceholder"),
      roleLabel: t("Home.signup.roleLabel"),
      optional: t("Home.signup.optional"),
      roleChoose: t("Home.signup.roleChoose"),
      roles: SIGNUP_ROLES.map((value) => ({ value, label: t(`Home.signup.roles.${value}`) })),
      honeypot: t("Home.signup.honeypot"),
      submit: t("Home.signup.submit"),
      submitting: t("Home.signup.submitting"),
      successTitle: t("Home.signup.successTitle"),
      successBody: (email: string) => t("Home.signup.successBody", { email }),
      privacy: (link: (chunks: ReactNode) => ReactNode) => t.rich("Home.signup.privacy", { link }),
      errors: {
        email: t("Home.signup.errors.email"),
        tooMany: t("Home.signup.errors.tooMany"),
        unavailable: t("Home.signup.errors.unavailable"),
        failed: t("Home.signup.errors.failed"),
      },
    },
    faq: {
      title: t("Home.faq.title"),
      items: list("Home.faq.items", (key, f) => ({
        key,
        question: t(`${f}.question`),
        answer: t(`${f}.answer`),
        link: faqLinks[key],
      })),
    },
    dashboard: {
      title: t("Dashboard.title"),
      empty: t("Dashboard.empty"),
      description: t("Dashboard.description"),
      claim: t("Dashboard.claim"),
      addAnother: t("Dashboard.addAnother"),
      boxes: t("Dashboard.boxes"),
      claimed: (id: string) => t("Dashboard.claimed", { id }),
      waiting: t("Dashboard.waiting"),
      awaitingData: t("Dashboard.awaitingData"),
      collecting: t("Dashboard.collecting"),
      offline: t("Dashboard.offline"),
      unavailable: t("Dashboard.unavailable"),
      printWarning: t("Dashboard.printWarning"),
      signOut: t("Dashboard.signOut"),
      signOutError: t("Dashboard.signOutError"),
    },
    claim: {
      emailLabel: t("Home.signup.emailLabel"),
      title: t("Claim.title"),
      intro: t("Claim.intro"),
      key: t("Claim.key"),
      hint: t("Claim.hint"),
      example: t("Claim.example"),
      next: t("Claim.next"),
      checking: t("Claim.checking"),
      back: t("Claim.back"),
      dashboard: t("Claim.dashboard"),
      privacy: t("Claim.privacy"),
      linkTitle: t("Claim.linkTitle"),
      linkBody: t("Claim.linkBody"),
      signedIn: t("Claim.signedIn"),
      switchAccount: t("Claim.switchAccount"),
      consentTitle: t("Claim.consentTitle"),
      consentBody: t("Claim.consentBody"),
      disclosure: t("Claim.disclosure"),
      agree: t("Claim.agree"),
      send: t("Claim.send"),
      confirm: t("Claim.confirm"),
      busy: t("Claim.busy"),
      sentTitle: t("Claim.sentTitle"),
      sentBody: t("Claim.sentBody", { minutes: LINK_MINUTES }),
      retry: t("Claim.retry"),
      finish: t("Claim.finish"),
      again: t("Claim.again"),
      invalid: t("Claim.invalid"),
      taken: t("Claim.taken"),
      limited: t("Claim.limited"),
      consent: t("Claim.consent"),
      email: t("Claim.email"),
      failed: t("Claim.failed"),
      changed: t("Claim.changed"),
      expired: t("Claim.expired"),
      unavailable: t("Claim.unavailable"),
      noscript: t("Claim.noscript"),
    },
    claimEmail: {
      subject: t("Claim.emailSubject"),
      heading: t("Claim.emailHeading"),
      body: t("Claim.emailBody"),
      button: t("Claim.emailButton"),
      textLink: (link: string) => t("SignIn.email.textLink", { link }),
      expiry: t("SignIn.email.expiry", { minutes: LINK_MINUTES }),
    },
    signIn: {
      expired: t("SignIn.expired"),
      notice: t("SignIn.notice"),
      privacy: t("SignIn.privacy"),
      form: {
        emailLabel: t("Home.signup.emailLabel"),
        title: t("SignIn.title"),
        submit: t("SignIn.submit"),
        sending: t("SignIn.sending"),
        sent: t("SignIn.sent"),
        sentBody: t("SignIn.sentBody", { minutes: LINK_MINUTES }),
        retry: t("SignIn.retry"),
        invalid: t("SignIn.invalid"),
        limited: t("SignIn.limited"),
        failed: t("SignIn.failed"),
        body: t("SignIn.body"),
      },
    },
    signInEmail: {
      subject: t("SignIn.email.subject"),
      heading: t("SignIn.email.heading"),
      body: t("SignIn.email.body"),
      button: t("SignIn.email.button"),
      textLink: (link: string) => t("SignIn.email.textLink", { link }),
      expiry: t("SignIn.email.expiry", { minutes: LINK_MINUTES }),
    },
    confirm: {
      title: t("Confirm.title"),
      description: t("Confirm.description"),
      body: t("Confirm.body"),
      button: t("Confirm.button"),
      confirming: t("Confirm.confirming"),
      successTitle: t("Confirm.successTitle"),
      successBody: t("Confirm.successBody"),
      missing: t("Confirm.missing"),
      invalid: t("Confirm.invalid"),
      expired: t("Confirm.expired"),
      unavailable: t("Confirm.unavailable"),
      back: t("Confirm.back"),
      noscript: t("Confirm.noscript"),
    },
    email: {
      subject: t("Email.subject"),
      heading: t("Email.heading"),
      body: t("Email.body"),
      button: t("Email.button"),
      textLink: (link: string) => t("Email.textLink", { link }),
      expiry: t("Email.expiry"),
    },
    notFound: {
      metaTitle: t("NotFound.metaTitle"),
      eyebrow: t("NotFound.eyebrow"),
      title: t("NotFound.title"),
      back: t("NotFound.back"),
      body: t("NotFound.body"),
    },
    whenToUse: {
      recommend: list("WhenToUse.recommend", (_, k) => t(k)),
      avoid: list("WhenToUse.avoid", (_, k) => t(k)),
      howTo: list("WhenToUse.howTo", (_, k) => t(k)),
    },
    boxPage: {
      title: t("BoxPage.title"),
      description: t("BoxPage.description"),
      noscript: t("BoxPage.noscript"),
      checking: t("BoxPage.checking"),
      boxIdLabel: t("BoxPage.boxIdLabel"),
      updated: (time: string) => t("BoxPage.updated", { time }),
      privateLink: t("BoxPage.privateLink"),
      refresh: t("BoxPage.refresh"),
      refreshing: t("BoxPage.refreshing"),
      windowLabel: t("BoxPage.windowLabel"),
      windowError: t("BoxPage.windowError"),
      measurementsUnavailable: t("BoxPage.measurementsUnavailable"),
      days7: t("BoxPage.days7"),
      days14: t("BoxPage.days14"),
      days30: t("BoxPage.days30"),
      states: {
        online: {
          heading: t("BoxPage.states.online.heading"),
        },
        waiting: {
          heading: t("BoxPage.states.waiting.heading"),
          note: t("BoxPage.states.waiting.note"),
        },
        offline: {
          heading: t("BoxPage.states.offline.heading"),
          note: t("BoxPage.states.offline.note"),
        },
        notFound: {
          heading: t("BoxPage.states.notFound.heading"),
          body: t("BoxPage.states.notFound.body"),
        },
        unavailable: {
          heading: t("BoxPage.states.unavailable.heading"),
          body: t("BoxPage.states.unavailable.body"),
        },
        deleted: {
          heading: t("BoxPage.states.deleted.heading"),
          body: t("BoxPage.states.deleted.body"),
        },
      },
      setup: {
        steps: list("BoxPage.setup.steps", (key, s) => ({
          key,
          text: t(s),
        })),
      },
      metrics: {
        download: t("BoxPage.metrics.download"),
        upload: t("BoxPage.metrics.upload"),
        outages: t("BoxPage.metrics.outages"),
        connectivity: t("BoxPage.metrics.connectivity"),
        checks: t("BoxPage.metrics.checks", {
          online: "{online}",
          measured: "{measured}",
        }),
        unverified: t("BoxPage.metrics.unverified"),
        note: t("BoxPage.metrics.note"),
        mbps: t("BoxPage.metrics.mbps"),
        noData: t("BoxPage.metrics.noData"),
        noDataSpoken: t("BoxPage.metrics.noDataSpoken"),
        noOutages: t("BoxPage.metrics.noOutages"),
      },
      units: {
        sec: t("BoxPage.units.sec"),
        min: t("BoxPage.units.min"),
        hr: t("BoxPage.units.hr"),
      },
      actions: {
        downloadCsv: t("BoxPage.actions.downloadCsv"),
        csvContents: t("BoxPage.actions.csvContents"),
        print: t("BoxPage.actions.print"),
        printWarning: t("BoxPage.actions.printWarning"),
      },
      outages: {
        title: t("BoxPage.outages.title"),
        note: t("BoxPage.outages.note"),
        empty: t("BoxPage.outages.empty"),
        unsyncedTime: t("BoxPage.outages.unsyncedTime"),
        ispOutage: t("BoxPage.outages.ispOutage"),
        dnsOutage: t("BoxPage.outages.dnsOutage"),
        routerUnreachable: t("BoxPage.outages.routerUnreachable"),
        linkDown: t("BoxPage.outages.linkDown"),
        noRoute: t("BoxPage.outages.noRoute"),
        sendUnreachable: t("BoxPage.outages.sendUnreachable"),
        pingError: t("BoxPage.outages.pingError"),
      },
      scans: {
        toggleTemplate: t("BoxPage.scans.toggle", { count: "{count}" }),
        when: t("BoxPage.scans.when"),
        download: t("BoxPage.scans.download"),
        upload: t("BoxPage.scans.upload"),
        failed: t("BoxPage.scans.failed"),
      },
      privacy: {
        deleteButton: t("BoxPage.privacy.deleteButton"),
        confirmTitle: t("BoxPage.privacy.confirmTitle"),
        confirmPrompt: t("BoxPage.privacy.confirmPrompt"),
        confirmButton: t("BoxPage.privacy.confirmButton"),
        cancelButton: t("BoxPage.privacy.cancelButton"),
        deleting: t("BoxPage.privacy.deleting"),
        deleteError: t("BoxPage.privacy.deleteError"),
      },
      help: {
        linkLabel: t("BoxPage.help.linkLabel"),
        href: `mailto:${CONTACT_EMAIL}?subject=${encodeURIComponent("Big Apple Connect Box help")}`,
      },
    },
    pages: INFO_PAGES.map(infoPage),
  };
}

export type Content = Awaited<ReturnType<typeof load>>;

// Loaded once per request (or once per prerender), however many components ask.
export const getContent = cache((locale: string = DEFAULT_LOCALE) => load(locale));

export async function getInfoPage(slug: InfoSlug, locale: string = DEFAULT_LOCALE) {
  const page = (await getContent(locale)).pages.find((p) => p.slug === slug);
  if (!page) throw new Error(`No page named ${slug} in messages/${locale}.json`);
  return page;
}
