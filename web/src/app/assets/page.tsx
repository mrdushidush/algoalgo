// /assets: every Algorand asset in a pool we follow, as one sortable,
// searchable table (components/AssetTable.tsx).

import type { Metadata } from "next";
import { AssetTable } from "@/components/AssetTable";
import { Boundary } from "@/components/Boundary";
import { Shell } from "@/components/Shell";
import { SiteAbout } from "@/components/SiteAbout";

const TITLE = "Every Algorand asset: prices, volume, TVL, market cap · AlgoAlgo";
// The site's own card (app/opengraph-image.png, a frame of the live page): a
// page that sets openGraph itself no longer inherits it.
const CARD = { url: "/opengraph-image.png", width: 1200, height: 630, type: "image/png", alt: "AlgoAlgo live" };
const DESCRIPTION =
  "Every Algorand Standard Asset traded on Tinyman, Pact and LiquiHog: live prices, 1h, 24h and 7d moves, volume, TVL, market cap and FDV, sortable and searchable. Free, no sign-up.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  alternates: { canonical: "/assets" },
  openGraph: { title: TITLE, description: DESCRIPTION, type: "website", siteName: "AlgoAlgo", images: [CARD] },
  twitter: { card: "summary_large_image", title: TITLE, description: DESCRIPTION, images: [CARD] },
};

export default function Page() {
  return (
    <Shell>
      <Boundary name="asset table">
        <AssetTable page />
      </Boundary>
      <SiteAbout />
    </Shell>
  );
}
