// Bring TradeCanvas's vendored code in from open-tradingview, ready for Next.
//
//   node scripts/vendor-tc.mjs [path/to/open-tradingview]   (default: a sibling of this repo)
//
// Copies open-tradingview's src/vendor/tradecanvas (TradeCanvas's MIT code,
// unchanged there) to src/vendor/tradecanvas, then rewrites its relative
// import specifiers from "./x.js" to "./x". TradeCanvas writes ESM paths with
// .js for files that are .ts; tsc and Vite map them, Turbopack (next build)
// does not and finds no module. Nothing else in the files changes.
//
// Run with no copy (--rewrite-only) to redo only the rewrite in place.
import { cpSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("..", import.meta.url));
const dest = join(here, "src", "vendor", "tradecanvas");
const args = process.argv.slice(2);

if (!args.includes("--rewrite-only")) {
  const from = join(resolve(args[0] ?? join(here, "..", "..", "open-tradingview")), "src", "vendor", "tradecanvas");
  if (!statSync(from, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`no vendored TradeCanvas at ${from}`);
    process.exit(1);
  }
  rmSync(dest, { recursive: true, force: true });
  cpSync(from, dest, { recursive: true });
}

// from './a.js' · from "../b/c.js" · import './d.js' · import('./e.js')
const SPEC = /(\b(?:from|import)\s*\(?\s*)(['"])(\.{1,2}\/[^'"\n]+?)\.js\2/g;
let files = 0;
let specs = 0;
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (name.endsWith(".ts")) {
      const was = readFileSync(p, "utf8");
      let n = 0;
      const now = was.replace(SPEC, (_, head, q, path) => (n++, `${head}${q}${path}${q}`));
      if (n) {
        writeFileSync(p, now);
        files++;
        specs += n;
      }
    }
  }
};
walk(dest);
console.log(`src/vendor/tradecanvas: ${specs} import paths in ${files} files rewritten without .js`);
