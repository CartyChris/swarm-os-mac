// The interface uses one SVG icon set (ICONS in swarm-os.html). This keeps emojis and symbol glyphs from creeping back.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
// Pictographs, dingbats, geometric shapes and technical symbols. Allowed: arrows in prose, key symbols (⌘ ⌥ ⏎ ⌫) and © ® ™.
const EMOJI = /(?![©®™↔↕↩↪])\p{Extended_Pictographic}|[\u2300-\u2317\u2319-\u2322\u2328-\u232A\u23CF-\u23FF\u25A0-\u25FF\u2600-\u27BF\u2B00-\u2BFF\uFE0F]|\p{Regional_Indicator}/gu;
const SKIP = /(^|\/)(vendor|build)\/|package-lock\.json$|no-emoji\.test\.mjs$|\.(png|icns|ico|jpg|gif|woff2?|pyc)$/;

test("no emojis or symbol glyphs in the app, its scripts, the bridge, the API or the docs", () => {
  const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" }).split("\n").filter((f) => f && !SKIP.test(f) && !f.startsWith("test/"));
  assert.ok(files.includes("app/renderer/swarm-os.html"), "the app file is checked");
  const found = [];
  for (const f of files) fs.readFileSync(path.join(root, f), "utf8").split("\n").forEach((line, i) => {
    for (const m of line.matchAll(EMOJI)) found.push(`${f}:${i + 1} ${m[0]} (U+${m[0].codePointAt(0).toString(16)}) ${line.slice(Math.max(0, m.index - 40), m.index + 20).trim()}`);
  });
  assert.deepEqual(found.slice(0, 20), [], found.length + " found; use I.<name> in templates, or words");
});
