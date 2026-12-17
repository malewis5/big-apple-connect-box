import type { Metadata } from "next";
import { getContent } from "../../content";
import { CARD, PAGE_SHELL, SUBPAGE_TITLE } from "../../ui";
import ConfirmForm from "./confirm-form";

// Where the link in the confirmation email lands: /confirm#<code>. The page
// itself is static; the form reads the code in the browser (confirm-form.tsx).
// It isn't in the sitemap, and search engines are asked not to list it.
export async function generateMetadata(): Promise<Metadata> {
  const { confirm } = await getContent();
  return {
    title: confirm.title,
    description: confirm.description,
    openGraph: null,
    twitter: null,
    robots: { index: false, follow: true },
  };
}

export default async function ConfirmPage() {
  const { confirm } = await getContent();
  return (
    <div className={PAGE_SHELL}>
      <main id="main" tabIndex={-1} className="mx-auto w-full max-w-xl flex-1 px-6 pt-12 pb-24 outline-none sm:pt-20">
        <h1 className={SUBPAGE_TITLE}>{confirm.title}</h1>
        <div className={`${CARD} mx-auto mt-8 p-6 sm:p-9`}>
          <noscript>
            <p className="text-lg leading-relaxed text-copy">{confirm.noscript}</p>
          </noscript>
          <ConfirmForm
            labels={{
              body: confirm.body,
              button: confirm.button,
              confirming: confirm.confirming,
              successTitle: confirm.successTitle,
              successBody: confirm.successBody,
              missing: confirm.missing,
              back: confirm.back,
            }}
          />
        </div>
      </main>
    </div>
  );
}
