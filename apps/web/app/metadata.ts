import type { Metadata } from "next";
import { getContent } from "./content";
import { SITE_NAME, type InfoSlug } from "./site";

// Keep the existing image URLs outside the route group. Moving the image
// files into (marketing) would make Next append a hash to their paths.
export async function publicMetadata(title: string, description: string, slug?: InfoSlug): Promise<Metadata> {
  const { site } = await getContent();
  const url = slug ? `/${slug}` : "/";
  const fullTitle = slug ? `${title} | ${SITE_NAME}` : title;
  const images = [{
    url: slug ? `/${slug}/opengraph-image` : "/opengraph-image",
    alt: `${slug ? `${SITE_NAME}: ${title}.` : title} ${site.imageDescription}`,
    width: 1200,
    height: 630,
    type: "image/png",
  }];
  return {
    title: { absolute: fullTitle },
    description,
    alternates: { canonical: url, types: { "text/markdown": `/${slug ?? "index"}.md` } },
    openGraph: { type: "website", siteName: SITE_NAME, locale: "en_US", url, title: fullTitle, description, images },
    twitter: { card: "summary_large_image", title: fullTitle, description, images },
    robots: {
      index: true,
      follow: true,
      googleBot: { index: true, follow: true, "max-image-preview": "large", "max-snippet": -1 },
    },
  };
}
