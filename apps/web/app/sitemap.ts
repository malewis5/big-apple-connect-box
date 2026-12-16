import type { MetadataRoute } from "next";
import { HOME_UPDATED, INFO_PAGES, PAGE_UPDATED, SITE_URL } from "./site";

// Each page with the day its words last changed (kept by hand in site.ts).
// Search engines use that date to decide what to read again. They ignore the
// older "priority" and "change frequency" fields, so those are left out.
// The confirm page (/confirm) is left out: it only works from an email link.
export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: SITE_URL, lastModified: HOME_UPDATED },
    ...INFO_PAGES.map((slug) => ({ url: `${SITE_URL}/${slug}`, lastModified: PAGE_UPDATED[slug] })),
  ];
}
