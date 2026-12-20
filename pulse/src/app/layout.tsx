import type { Metadata, Viewport } from "next";
import { appIconUrl } from "@/lib/app-icon";
import "./globals.css";

// Rendered per request so the Home Screen icon link always names the current icon.
export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const [apple, icon] = await Promise.all([appIconUrl(180), appIconUrl(192)]);
  return { ...metadata, icons: { apple, icon } };
}

const metadata: Metadata = {
  title: "Pulse",
  description: "Private custom push notifications.",
  applicationName: "Pulse",
  robots: { index: false, follow: false },
  appleWebApp: { capable: true, title: "Pulse", statusBarStyle: "black-translucent" },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  themeColor: "#000000",
  colorScheme: "dark",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
