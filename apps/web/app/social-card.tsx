import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import { getContent } from "./content";
import { WindowScene } from "./neighborhood";
import { BRAND, SITE_NAME, SITE_URL, type InfoSlug } from "./site";

export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

// A local, build-time asset. Cards don't depend on a deployed site or remote fonts.
const icon = readFileSync(join(process.cwd(), "app/icon.svg"), "base64");

export async function socialCard(slug?: InfoSlug) {
  const { site, hero, pages } = await getContent();
  const headline = pages.find((page) => page.slug === slug)?.title ?? hero.title;
  return new ImageResponse(
    <div
      style={{
        display: "flex", width: "100%", height: "100%", alignItems: "center",
        padding: "52px 58px", background: BRAND.paper, color: BRAND.ink,
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", width: 524, height: "100%", justifyContent: "space-between" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 16, fontSize: 34, letterSpacing: -1, WebkitTextStroke: `0.8px ${BRAND.ink}` }}>
          {/* eslint-disable-next-line @next/next/no-img-element -- ImageResponse embeds the SVG at build time. */}
          <img src={`data:image/svg+xml;base64,${icon}`} width={60} height={60} alt="" />
          {SITE_NAME}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
          <div style={{ width: 70, height: 8, background: BRAND.sun, borderRadius: 4 }} />
          <div style={{ display: "flex", fontSize: 74, letterSpacing: -3, lineHeight: 1.04, fontWeight: 700, WebkitTextStroke: `2px ${BRAND.ink}`, textWrap: "balance" }}>
            {headline}
          </div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 24 }}>
          <div>{site.tagline}</div>
          <div style={{ fontWeight: 700 }}>{new URL(SITE_URL).hostname.replace(/^www\./, "")}</div>
        </div>
      </div>
      <WindowScene sky="card" width={560} height={448} />
    </div>,
    size,
  );
}
