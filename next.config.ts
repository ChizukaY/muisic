import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Produit un serveur autonome, plus léger pour l'image Docker
  output: "standalone",
};

export default nextConfig;
