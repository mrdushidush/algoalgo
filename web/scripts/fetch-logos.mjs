// Fetch the logos of Algorand's most traded assets into public/logos.
//
//   node scripts/fetch-logos.mjs [--api http://127.0.0.1:8401] [--top 75]
//
// Ranks the assets the live API knows by 24h volume (its 1h candles) and by
// the depth of their pricing pool, takes the top N of each plus a pinned list
// of majors, and for each one downloads a logo from, in order: the API's own
// logo URL (Tinyman's asset list or Pera's CDN), Tinyman's icon URL, Pera's
// public asset API. Every image is decoded and re-encoded by sharp (128 px
// WebP, transparent padding), so no downloaded byte is served as is; SVGs are
// skipped. Assets Pera marks "suspicious" get no logo: a scam lookalike must
// not wear the real brand's face. Logos already in public/logos are kept.
//
// Writes src/lib/logos.generated.ts: every local logo's id and its accent
// color (the logo's alpha- and saturation-weighted mean), used for halos and
// glows, never for data.
//
// sharp is installed with next (its image optimizer).

import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(HERE, "..");
const OUT_DIR = path.join(WEB, "public", "logos");
const TS_OUT = path.join(WEB, "src", "lib", "logos.generated.ts");

const args = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const API = arg("api", "http://127.0.0.1:8401").replace(/\/$/, "");
const TOP = Number(arg("top", "75"));
const SIZE = 128;
const MAX_BYTES = 3 * 1024 * 1024;

const TINYMAN_LIST = "https://asa-list.tinyman.org/assets.json";
const TINYMAN_ICON = (id) => `https://asa-list.tinyman.org/assets/${id}/icon.png`;
const PERA_ASSET = (id) => `https://mainnet.api.perawallet.app/v1/public/assets/${id}/`;

// Always fetched, traded this hour or not.
const PINNED = [
  0, // ALGO
  31566704, // USDC
  312769, // USDt
  386192725, // goBTC
  386195940, // goETH
  1134696561, // xALGO
  793124631, // gALGO
  2537013734, // tALGO
  1185173782, // mALGO
  3203964481, // FOLKS
  2200000000, // TINY
  2726252423, // ALPHA
  3160000000, // HAY
  287867876, // OPUL
  700965019, // VEST
  3178895177, // HOG
  1237529510, // PGOLD
  246516580, // GOLD$
  246519683, // SILVER$
  400593267, // Finite
  2485314946, // FRY
];

async function getJson(url, ms = 20000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

async function rank() {
  const snap = await getJson(`${API}/v1/live/snapshot`);
  const assets = Object.values(snap.assets);
  const meta = snap.meta;
  const start = Math.floor(Date.now() / 1000) - 86400;
  process.stdout.write(`ranking ${assets.length} assets by 24h volume `);
  const vol = new Map();
  await pool(assets, 6, async (a) => {
    try {
      const c = await getJson(`${API}/v1/assets/${a.id}/candles?interval=1h&start=${start}&denom=usd`);
      vol.set(a.id, c.candles.reduce((s, k) => s + (k.v || 0), 0));
    } catch {
      vol.set(a.id, a.v || 0);
    }
    if (vol.size % 50 === 0) process.stdout.write(".");
  });
  process.stdout.write("\n");
  const byVol = assets.slice().sort((a, b) => (vol.get(b.id) ?? 0) - (vol.get(a.id) ?? 0)).slice(0, TOP);
  const byDepth = assets
    .filter((a) => a.d != null && (vol.get(a.id) ?? 0) > 0)
    .sort((a, b) => b.d - a.d)
    .slice(0, TOP);
  const ids = [...new Set([...PINNED, ...byVol.map((a) => a.id), ...byDepth.map((a) => a.id)])];
  return { ids, meta, vol };
}

async function download(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20000), redirect: "follow" });
  if (!r.ok) throw new Error(`${r.status}`);
  const type = r.headers.get("content-type") || "";
  if (!type.startsWith("image/") || type.includes("svg")) throw new Error(`type ${type || "?"}`);
  const len = Number(r.headers.get("content-length") || 0);
  if (len > MAX_BYTES) throw new Error(`too big (${len})`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error(`too big (${buf.length})`);
  return buf;
}

async function encode(buf, file) {
  await sharp(buf, { limitInputPixels: 4096 * 4096, failOn: "error", animated: false })
    .resize(SIZE, SIZE, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .webp({ quality: 88, alphaQuality: 90 })
    .toFile(file);
}

/** The logo's accent: mean color weighted by alpha and saturation. */
async function accent(file) {
  const { data } = await sharp(file).resize(24, 24).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let r = 0, g = 0, b = 0, w = 0;
  for (let i = 0; i < data.length; i += 4) {
    const R = data[i], G = data[i + 1], B = data[i + 2], A = data[i + 3] / 255;
    const mx = Math.max(R, G, B), mn = Math.min(R, G, B);
    const sat = mx ? (mx - mn) / mx : 0;
    const k = A * (0.15 + sat);
    r += R * k; g += G * k; b += B * k; w += k;
  }
  if (!w) return "#7a7a7a";
  const hex = (v) => Math.round(v / w).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });
  const { ids, meta, vol } = await rank();
  let tinyman = {};
  try {
    tinyman = await getJson(TINYMAN_LIST, 30000);
  } catch (e) {
    console.warn(`Tinyman list: ${e.message}`);
  }
  const have = new Set((await readdir(OUT_DIR)).filter((f) => f.endsWith(".webp")).map((f) => Number(f.slice(0, -5))));
  console.log(`${ids.length} assets to cover; ${have.size} logos already local`);

  const report = await pool(ids, 6, async (id) => {
    const m = meta[String(id)] || {};
    const t = tinyman[String(id)];
    let ticker = m.ticker || t?.unit_name || `#${id}`;
    let pera = null;
    const getPera = async () => {
      if (pera === null) {
        try {
          pera = await getJson(PERA_ASSET(id), 15000);
        } catch {
          pera = {};
        }
      }
      return pera;
    };
    // Pera's verdict first: a suspicious asset gets no logo at all.
    if (id !== 0) {
      const p = await getPera();
      if (!m.ticker && p.unit_name) ticker = p.unit_name;
      if (p.verification_tier === "suspicious") {
        await rm(path.join(OUT_DIR, `${id}.webp`), { force: true });
        return { id, ticker, ok: false, why: "suspicious on Pera" };
      }
    }
    if (have.has(id)) return { id, ticker, ok: true, why: "kept" };
    const urls = [m.logo, t?.logo?.png, TINYMAN_ICON(id)];
    const p = await getPera();
    if (p.logo) urls.push(p.logo);
    const tried = [];
    for (const url of [...new Set(urls.filter(Boolean))]) {
      try {
        const buf = await download(url);
        await encode(buf, path.join(OUT_DIR, `${id}.webp`));
        return { id, ticker, ok: true, why: new URL(url).hostname };
      } catch (e) {
        tried.push(`${new URL(url).hostname}: ${e.message}`);
      }
    }
    return { id, ticker, ok: false, why: tried.join("; ") || "no logo anywhere" };
  });

  report.sort((a, b) => (vol.get(b.id) ?? 0) - (vol.get(a.id) ?? 0));
  for (const r of report) {
    const v = vol.get(r.id);
    console.log(`${r.ok ? "ok  " : "MISS"} ${String(r.id).padStart(10)} ${r.ticker.padEnd(10)} ${v != null ? `$${Math.round(v)}`.padStart(9) : "".padStart(9)}  ${r.why}`);
  }

  // The generated module covers every logo on disk, old and new.
  const files = (await readdir(OUT_DIR)).filter((f) => /^\d+\.webp$/.test(f));
  const colors = {};
  for (const f of files.sort((a, b) => Number(a.slice(0, -5)) - Number(b.slice(0, -5)))) {
    colors[Number(f.slice(0, -5))] = await accent(path.join(OUT_DIR, f));
  }
  const suspicious = report.filter((r) => r.why === "suspicious on Pera").map((r) => r.id);
  const body =
    `// Written by scripts/fetch-logos.mjs on ${new Date().toISOString().slice(0, 10)}. Don't edit by hand:\n` +
    `// run \`node scripts/fetch-logos.mjs\` again (it keeps the logos already here).\n\n` +
    `/** Asset id -> the accent color of its logo in public/logos/{id}.webp. */\n` +
    `export const LOCAL_LOGOS: Record<number, string> = ${JSON.stringify(colors, null, 2).replace(/"(\d+)":/g, "$1:")};\n\n` +
    `/** Assets Pera marks suspicious: never shown with a logo, even the API's. */\n` +
    `export const SUSPICIOUS = new Set<number>(${JSON.stringify(suspicious)});\n`;
  await writeFile(TS_OUT, body);
  const ok = report.filter((r) => r.ok).length;
  console.log(`\n${ok}/${report.length} covered; ${files.length} logos in public/logos; wrote ${path.relative(WEB, TS_OUT)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
