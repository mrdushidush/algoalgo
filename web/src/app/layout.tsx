import type { Metadata, Viewport } from "next";
import { JetBrains_Mono, Space_Grotesk } from "next/font/google";
import { SITE_DESCRIPTION, SITE_URL } from "@/lib/site";
import "./globals.css";

// The two faces (both SIL OFL), fetched at build time and served from the
// site itself: Space Grotesk for words, JetBrains Mono for numbers and labels.
const sans = Space_Grotesk({ subsets: ["latin"], weight: ["400", "500", "600", "700"], variable: "--font-sans", display: "swap" });
const mono = JetBrains_Mono({ subsets: ["latin"], weight: ["400", "500", "600", "700", "800"], variable: "--font-mono", display: "swap" });

// The name, then what it is, so a search for "Algorand DEX" still finds it.
const TITLE = "AlgoAlgo: Algorand DEX, live";
const DESCRIPTION = SITE_DESCRIPTION;

// Search consoles' ownership checks, as meta tags, if set at build (in
// web/.env.production.local, which git ignores): Google Search Console's
// "HTML tag" token, Bing Webmaster Tools' msvalidate.01.
const GOOGLE = process.env.GOOGLE_SITE_VERIFICATION;
const BING = process.env.BING_SITE_VERIFICATION;

export const metadata: Metadata = {
  // Where the site lives, for absolute share-card URLs (set at launch).
  metadataBase: new URL(SITE_URL),
  title: TITLE,
  description: DESCRIPTION,
  applicationName: "AlgoAlgo",
  openGraph: { title: TITLE, description: DESCRIPTION, type: "website", siteName: "AlgoAlgo" },
  twitter: { card: "summary_large_image", title: TITLE, description: DESCRIPTION },
  verification: { google: GOOGLE || undefined, other: BING ? { "msvalidate.01": BING } : undefined },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#050806" },
    { media: "(prefers-color-scheme: light)", color: "#ecebe3" },
  ],
};

// The saved theme is applied before first paint, so a light-mode visitor
// never sees a dark flash; an open bookmarks or chat panel makes its room
// then too (bookmarks first: one is open at a time).
const themeScript = `try{var p=JSON.parse(localStorage.getItem("adx.prefs")||"{}");document.documentElement.dataset.theme=p.theme||"dark"}catch(e){document.documentElement.dataset.theme="dark"}try{if(JSON.parse(localStorage.getItem("adx.bookmarks")||"{}").open===true)document.documentElement.dataset.bm="open"}catch(e){}try{if(JSON.parse(localStorage.getItem("adx.chat")||"{}").open===true&&document.documentElement.dataset.bm!=="open")document.documentElement.dataset.chat="open"}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
