// /robots.txt: every crawler welcome, AI search and answer engines too. The
// live feed and the API are data, not pages: crawling them only costs the
// server. The sitemap is the app's (adx/api/seo.py), and the app reads this
// file's Sitemap line for the site's URL.

import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site";

export const dynamic = "force-static";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: "*", allow: "/", disallow: ["/v1/", "/api/"] }],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
