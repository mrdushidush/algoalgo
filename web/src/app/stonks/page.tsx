// /stonks: the Stonks section, Hyperliquid's perps in it, live (components/Markets.tsx).

import type { Metadata } from "next";
import { SectionPage } from "@/components/Markets";
import { Shell } from "@/components/Shell";

const TITLE = "Stonks: live prices and charts · AlgoAlgo";
// The site's own card (app/opengraph-image.png, a frame of the live page): a
// page that sets openGraph itself no longer inherits it.
const CARD = { url: "/opengraph-image.png", width: 1200, height: 630, type: "image/png", alt: "AlgoAlgo live" };
const DESCRIPTION = "The S&P 500, the Nasdaq-100 and the largest US companies, live around the clock: prices, 24h moves and full charts with indicators and drawing tools, from Hyperliquid's perpetual futures. Free, no sign-up.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: "/stonks" },
  openGraph: { title: TITLE, description: DESCRIPTION, type: "website", siteName: "AlgoAlgo", images: [CARD] },
  twitter: { card: "summary_large_image", title: TITLE, description: DESCRIPTION, images: [CARD] },
};

export default function Page() {
  return (
    <Shell section="stonks">
      <SectionPage section="stonks" />
    </Shell>
  );
}
