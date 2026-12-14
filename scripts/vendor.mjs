#!/usr/bin/env node
/*
 * The terminal's renderer (xterm.js, MIT) is vendored into app/renderer/vendor
 * so the Mac app's terminal works offline and the web app serves it from its
 * own origin. This copies it from node_modules (the pinned devDependencies).
 *
 *   node scripts/vendor.mjs          copy
 *   node scripts/vendor.mjs --check  exit 1 if the vendored copy differs (CI)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "app", "renderer", "vendor", "xterm");
const FILES = [
  ["node_modules/@xterm/xterm/lib/xterm.js", "xterm.js"],
  ["node_modules/@xterm/xterm/css/xterm.css", "xterm.css"],
  ["node_modules/@xterm/addon-fit/lib/addon-fit.js", "addon-fit.js"],
  ["node_modules/@xterm/xterm/LICENSE", "LICENSE"]
];
const check = process.argv.includes("--check");
let bad = 0;
fs.mkdirSync(out, { recursive: true });
for (const [from, to] of FILES) {
  // Drop the source-map comment: the .map files are not shipped.
  const src = fs.readFileSync(path.join(root, from), "utf8").replace(/\n\/\/# sourceMappingURL=.*$/m, "");
  const dest = path.join(out, to);
  if (check) { if (!fs.existsSync(dest) || fs.readFileSync(dest, "utf8") !== src) { console.error("vendor/xterm/" + to + " is out of date. Run: node scripts/vendor.mjs"); bad++; } }
  else fs.writeFileSync(dest, src);
}
if (bad) process.exit(1);
console.log(check ? "Vendored xterm matches node_modules." : "Vendored xterm into app/renderer/vendor/xterm.");
