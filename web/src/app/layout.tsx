import type { Metadata, Viewport } from "next";
import "./globals.css";

// The name, then what it is, so a search for "Algorand DEX" still finds it.
const TITLE = "AlgoAlgo: Algorand DEX, live";
const DESCRIPTION =
  "Every swap on Algorand's DEXes as it lands: Tinyman, Pact and LiquiHog, block by block. Whales, arbitrage, liquidations. Free, no sign-up.";

export const metadata: Metadata = {
  // Where the site lives, for absolute share-card URLs (set at launch).
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000"),
  title: TITLE,
  description: DESCRIPTION,
  applicationName: "AlgoAlgo",
  openGraph: { title: TITLE, description: DESCRIPTION, type: "website", siteName: "AlgoAlgo" },
  twitter: { card: "summary_large_image", title: TITLE, description: DESCRIPTION },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#0a0b0d" },
    { media: "(prefers-color-scheme: light)", color: "#f4f4f6" },
  ],
};

// The saved theme is applied before first paint, so a light-mode visitor
// never sees a dark flash; an open bookmarks or chat panel makes its room
// then too (bookmarks first: one is open at a time).
const themeScript = `try{var p=JSON.parse(localStorage.getItem("adx.prefs")||"{}");document.documentElement.dataset.theme=p.theme||"dark"}catch(e){document.documentElement.dataset.theme="dark"}try{if(JSON.parse(localStorage.getItem("adx.bookmarks")||"{}").open===true)document.documentElement.dataset.bm="open"}catch(e){}try{if(JSON.parse(localStorage.getItem("adx.chat")||"{}").open===true&&document.documentElement.dataset.bm!=="open")document.documentElement.dataset.chat="open"}catch(e){}`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
