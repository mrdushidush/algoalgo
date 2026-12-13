// /crypto: the Crypto section, Hyperliquid's perps in it, live (components/Markets.tsx).

import type { Metadata } from "next";
import { SectionPage } from "@/components/Markets";
import { Shell } from "@/components/Shell";

const TITLE = "Crypto: live prices and charts · AlgoAlgo";
// The site's own card (app/opengraph-image.png, a frame of the live page): a
// page that sets openGraph itself no longer inherits it.
const CARD = { url: "/opengraph-image.png", width: 1200, height: 630, type: "image/png", alt: "AlgoAlgo live" };
const DESCRIPTION = "Bitcoin, Ethereum and the largest coins, live: prices, 24h moves and full charts with indicators and drawing tools, from Hyperliquid's perpetual futures. Free, no sign-up.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: "/crypto" },
  openGraph: { title: TITLE, description: DESCRIPTION, type: "website", siteName: "AlgoAlgo", images: [CARD] },
  twitter: { card: "summary_large_image", title: TITLE, description: DESCRIPTION, images: [CARD] },
};

export default function Page() {
  return (
    <Shell section="crypto">
      <SectionPage section="crypto" />
    </Shell>
  );
}
