import type { MetadataRoute } from "next";
import { appIconUrl } from "@/lib/app-icon";

export const dynamic = "force-dynamic";

export default async function manifest(): Promise<MetadataRoute.Manifest> {
  const [small, large] = await Promise.all([appIconUrl(192), appIconUrl(512)]);
  return {
    id: "/",
    name: "Pulse",
    short_name: "Pulse",
    description: "Private custom push notifications.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#000000",
    theme_color: "#000000",
    icons: [
      { src: small, sizes: "192x192", type: "image/png", purpose: "any" },
      { src: large, sizes: "512x512", type: "image/png", purpose: "any" },
    ],
  };
}
