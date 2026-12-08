import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The page's frame is built once; the table is read from the store on
  // every request (app/page.tsx).
  cacheComponents: true,
  partialPrefetching: true,
  // Tailwind CSS v4 runs on every stylesheet, as in apps/web.
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
