// What the site is, in a few plain sentences at the foot of the home page and
// /assets: for people who wonder, and for search and answer engines, which
// read the page's HTML as built (most run no JavaScript, so the live parts
// above are empty to them).

import Link from "next/link";
import { SITE_URL } from "@/lib/site";

export function SiteAbout() {
  return (
    <footer className="card site-about">
      <h2 className="card-title">About AlgoAlgo</h2>
      <p>
        AlgoAlgo shows every swap on Algorand&apos;s decentralized exchanges, Tinyman, Pact and LiquiHog, as each block lands, about every 3
        seconds. Every Algorand Standard Asset traded there gets a live price in ALGO and USD, a chart, its volume, TVL and market cap, and
        whale trades, arbitrage cycles and liquidations are called out as they happen. Free, with no sign-up and no wallet needed.
      </p>
      <p>
        It reads every block of Algorand mainnet itself, through{" "}
        <a className="link" href="https://nodely.io" target="_blank" rel="noopener noreferrer">
          Nodely
        </a>
        &apos;s API, which they give to public goods projects like this one for free. Thank you!
      </p>
      <p>
        <Link className="link" href="/assets">
          Every Algorand asset
        </Link>{" "}
        is one table, sorted any way you like. For developers, a free API answers with the paths and fields of Vestige&apos;s, which
        closed on 2026-12-31: change the base URL to <code>{SITE_URL}/api</code>.
      </p>
    </footer>
  );
}
