/*
 * What the app offers, read from its source: tools, actions, settings, views,
 * stores, bridge routes and the Mac app's channels. `node test/inventory.mjs --write`
 * adds what is new to inventory.json. Taking something out of that file is a
 * decision, so it is done by hand.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const FILE = path.join(here, "inventory.json");
const uniq = (l) => [...new Set(l)].sort();
const all = (s, re) => uniq([...s.matchAll(re)].map((m) => m[1]));
const between = (s, a, b) => { const i = s.indexOf(a); if (i < 0) throw new Error("not found: " + a); return s.slice(i, s.indexOf(b, i)); };
/* The names at the top level of an object literal. Strings, comments and everything nested are skipped. */
function keys(s, start) {
  const from = s.indexOf(start); if (from < 0) throw new Error("not found: " + start);
  const out = []; let depth = 0, word = "", fresh = true;
  for (let i = from + start.length - 1; i < s.length; i++) {
    const c = s[i], two = s.slice(i, i + 2);
    if (two === "//") { i = s.indexOf("\n", i); continue; } if (two === "/*") { i = s.indexOf("*/", i) + 1; continue; }
    if (c === '"' || c === "'" || c === "`") { for (i++; s[i] !== c; i++) if (s[i] === "\\") i++; continue; }
    if (/[\w$]/.test(c)) { if (depth === 1 && fresh) word += c; continue; }
    if (depth === 1 && /[,:}(]/.test(c)) { if (word && fresh) out.push(word); word = ""; fresh = c === ","; } else if (/\s/.test(c) && !word) { /* still before the name */ }
    if ("{[(".includes(c)) { depth++; if (depth === 1) { fresh = true; word = ""; } } if ("}])".includes(c) && !--depth) break;
  }
  return uniq(out);
}

export function inventory(root = path.resolve(here, "..")) {
  const read = (f) => fs.readFileSync(path.join(root, f), "utf8"), html = read("app/renderer/swarm-os.html");
  const js = html.slice(html.lastIndexOf("\n<script>\n")), files = (d, re) => fs.readdirSync(path.join(root, d)).filter((f) => re.test(f)).map((f) => read(path.join(d, f))).join("\n");
  return {
    tools: all(js, /function:\s*\{\s*name:\s*"([a-z_]+)"/g),
    actions: all(js, /^\s*case "([a-z][\w-]*)":/gm),
    buttons: all(js, /data-action="([a-z][\w-]*)"/g),
    settings: keys(js, "const DEFAULT_SETTINGS = {"),
    settingsControls: all(js, /data-set(?:-num)?="(\w+)"/g),
    views: all(between(js, "function renderView() {", "\n}\n"), /case "(\w+)"/g),
    stores: all(js, /\bDB\.(?:put|all|get|del|clear)\("(\w+)"/g),
    exposed: uniq([...keys(js, "window.SWARM = {"), ...keys(js, "Object.assign(window.SWARM, {")]),
    providers: keys(js, "const PROVIDERS = {"), roles: keys(js, "const ROLES = {"), blueprints: keys(js, "const BLUEPRINTS = {"), themes: keys(js, "const THEME_PALETTES = {"),
    bridge: all(files("bridge", /\.(mjs|js|py)$/), /["'`](\/v1\/[\w\/-]*)/g),
    cloud: uniq(JSON.parse(read("vercel.json")).rewrites.map((r) => r.source)),
    mac: all(files("app/main", /\.(c?js|mjs)$/), /(?:handle|on|send|invoke)\("([a-z][\w:-]*)"/g)
  };
}
if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const root = process.argv.find((a) => a.startsWith("--root="))?.slice(7), now = inventory(root), old = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, "utf8")) : {};
  if (process.argv.includes("--write")) { for (const k in now) now[k] = uniq([...(old[k] || []), ...now[k]]); fs.writeFileSync(FILE, JSON.stringify(now, null, 1).replace(/\n {2}/g, " ").replace(/\n \]/g, " ]") + "\n"); }
  for (const k in now) console.log(k, now[k].length);
}
