import type { NextConfig } from "next";

const config: NextConfig = {
  // Page « isolée » : le navigateur autorise alors le calcul sur plusieurs cœurs, sans quoi séparer les voix d'un son
  // prend plusieurs minutes. « credentialless » laisse passer les pochettes et les sons venus d'autres sites.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Embedder-Policy", value: "credentialless" },
        ],
      },
    ];
  },
};

export default config;
