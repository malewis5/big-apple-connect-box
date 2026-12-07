import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The page's frame is built once; the table is read from the store on
  // every request (app/page.tsx).
  cacheComponents: true,
  partialPrefetching: true,
};

export default nextConfig;
