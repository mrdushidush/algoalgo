// Where the site lives (set at build: deploy/push-web.sh), for absolute
// URLs in share cards, canonical links, robots.txt and llms.txt.
export const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000").replace(/\/+$/, "");

export const SITE_DESCRIPTION =
  "Every swap on Algorand's DEXes as it lands: Tinyman, Pact and LiquiHog, block by block. Whales, arbitrage, liquidations. Free, no sign-up.";
