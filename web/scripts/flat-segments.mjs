// Puts the static export's prefetch files where the browser asks for them.
//
// Next 16.5's export names a route's segment files from path.relative(),
// which on Windows joins with "\": the client asks /crypto/__next.crypto.__PAGE__.txt,
// but a Windows build writes out/crypto/__next.crypto/__PAGE__.txt (a folder),
// so every link prefetch to a section page was a 404. This moves each file
// under an `__next.*` folder up, its folders joined with dots, and removes
// the folder. A Linux build has no such folders: nothing to do.
//
//   node scripts/flat-segments.mjs [out]
import { readdirSync, renameSync, rmdirSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";

const root = process.argv[2] ?? "out";

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
  );
}

function removeDirs(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) removeDirs(join(dir, e.name));
  rmdirSync(dir);
}

let moved = 0;
function walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const sub = join(dir, e.name);
    if (!e.name.startsWith("__next.")) {
      walk(sub);
      continue;
    }
    for (const f of files(sub)) {
      const dest = join(dir, `${e.name}.${relative(sub, f).split(sep).join(".")}`);
      if (existsSync(dest)) throw new Error(`flat-segments: ${dest} already exists`);
      renameSync(f, dest);
      moved++;
    }
    removeDirs(sub);
  }
}

walk(root);
if (moved) console.log(`flat-segments: ${moved} prefetch file(s) moved to their dotted names`);
