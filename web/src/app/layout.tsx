import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Providers } from "./providers";
import "./globals.css";

const title = "Parachute: price-touch cover for perp traders";
const description =
  "If SOL touches your liquidation price, you get paid automatically in USDC, within minutes. Settled by Pyth on Solana, paid by a fully backed vault, no claims.";

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL ?? "https://parachute-seven.vercel.app"),
  title,
  description,
  applicationName: "Parachute",
  keywords: ["Solana", "perps", "liquidation", "insurance", "Pyth", "DeFi", "parametric cover"],
  openGraph: { title, description, url: "/", siteName: "Parachute", type: "website" },
  twitter: { card: "summary_large_image", title, description },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
