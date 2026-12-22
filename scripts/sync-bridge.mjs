#!/usr/bin/env node
/*
 * The web app carries copies of the bridge's files: a browser user can
 * download them from the Bridge page, and the page itself imports the agent
 * browser (the CDP client) to drive a remote browser directly. This keeps
 * those copies identical to the files in bridge/.
 *
 *   node scripts/sync-bridge.mjs          rewrite the embedded copies
 *   node scripts/sync-bridge.mjs --check  exit 1 if any is out of date (CI)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const htmlPath = path.join(root, "app", "renderer", "swarm-os.html");
const BLOCKS = [
  { id: "bridgeSource", file: "bridge/swarm-bridge.mjs" },
  { id: "agentBrowserSource", file: "bridge/agent-browser.mjs" },
  { id: "pftermSource", file: "bridge/pfterm.py" },
  { id: "desktopSource", file: "bridge/swarm-desktop.sh" }
];

const html = fs.readFileSync(htmlPath, "utf8");
let next = html;
for (const b of BLOCKS) {
  const src = fs.readFileSync(path.join(root, b.file), "utf8");
  if (/<\/script/i.test(src)) { console.error(b.file + " contains </script and cannot be embedded in a text/plain script block"); process.exit(1); }
  const open = '<script type="text/plain" id="' + b.id + '">';
  const start = next.indexOf(open);
  if (start < 0) { console.error(b.id + " block not found in " + htmlPath); process.exit(1); }
  const end = next.indexOf("</script>", start);
  next = next.slice(0, start + open.length) + "\n" + src + next.slice(end);
}
if (process.argv.includes("--check")) {
  if (next !== html) { console.error("Embedded bridge files are out of date. Run: npm run sync-bridge"); process.exit(1); }
  console.log("Embedded copies match " + BLOCKS.map((b) => b.file).join(", "));
} else {
  fs.writeFileSync(htmlPath, next);
  console.log(next === html ? "Embedded copies already current." : "Embedded copies updated.");
}
