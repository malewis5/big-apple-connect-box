import type { Metadata } from "next";
import { SITE_NAME, type InfoSlug } from "./site";

// Next replaces nested metadata rather than merging it. Set both cards on each
// public page and let its opengraph-image file supply the artwork for both.
export function publicMetadata(title: string, description: string, slug?: InfoSlug): Metadata {
  const url = slug ? `/${slug}` : "/";
  const fullTitle = slug ? `${title} | ${SITE_NAME}` : title;
  return {
    title: { absolute: fullTitle },
    description,
    alternates: { canonical: url, types: { "text/markdown": `/${slug ?? "index"}.md` } },
    openGraph: { type: "website", siteName: SITE_NAME, locale: "en_US", url, title: fullTitle, description },
    twitter: { card: "summary_large_image", title: fullTitle, description },
    robots: {
      index: true,
      follow: true,
      googleBot: { index: true, follow: true, "max-image-preview": "large", "max-snippet": -1 },
    },
  };
}
