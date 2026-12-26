/**
 * Next.js 16 configuration for PlacementPulse AI.
 * Enables Cache Components, Partial Prefetching, and registers the Tailwind CSS v4
 * Turbopack loader so `@import "tailwindcss"` compiles seamlessly in dev and production builds.
 */
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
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
