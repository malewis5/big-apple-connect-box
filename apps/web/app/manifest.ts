import type { MetadataRoute } from "next";
import { getContent } from "./content";
import { BRAND, DEFAULT_LOCALE, SHORT_NAME, SITE_NAME } from "./site";

export default async function manifest(): Promise<MetadataRoute.Manifest> {
  const { site } = await getContent();
  return {
    name: SITE_NAME,
    short_name: SHORT_NAME,
    lang: DEFAULT_LOCALE,
    description: site.description,
    start_url: "/",
    display: "standalone",
    background_color: BRAND.paper,
    theme_color: BRAND.mint,
    icons: [
      { src: "/icon.svg", sizes: "any", type: "image/svg+xml" },
      { src: "/icons/connect-box-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icons/connect-box-512.png", sizes: "512x512", type: "image/png" },
      { src: "/icons/connect-box-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
