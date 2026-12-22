import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Mewzic",
    short_name: "Mewzic",
    description: "Ma musique perso",
    start_url: "/",
    display: "standalone",
    background_color: "#0a1624",
    theme_color: "#1b4a78",
    icons: [
      { src: "/logo-192.png?v=2", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/logo-512.png?v=2", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/logo-512.png?v=2", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
