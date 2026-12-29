#!/usr/bin/env node
/*
 * Builds the static web app into public/ for Vercel (or any static host):
 * the single-file app as index.html plus its installable-web-app files.
 * No dependencies; Vercel runs it as the build command.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "app", "renderer");
const out = path.join(root, "public");
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, "icons"), { recursive: true });
// The page carries its build id and version.json names the newest one, so an open tab can tell that it is out of date.
const html = fs.readFileSync(path.join(src, "swarm-os.html"), "utf8"), slot = '<meta name="swarm-build" content="">';
if (!html.includes(slot)) throw new Error("swarm-os.html has lost its swarm-build tag");
const build = createHash("sha256").update(html).digest("hex").slice(0, 12);
fs.writeFileSync(path.join(out, "index.html"), html.replace(slot, `<meta name="swarm-build" content="${build}">`));
fs.writeFileSync(path.join(out, "version.json"), JSON.stringify({ build }) + "\n");
for (const f of ["manifest.webmanifest", "sw.js"]) fs.copyFileSync(path.join(src, f), path.join(out, f));
for (const f of fs.readdirSync(path.join(src, "icons"))) fs.copyFileSync(path.join(src, "icons", f), path.join(out, "icons", f));
// The terminal's renderer (vendored xterm.js) and the pieces users can self-host.
fs.mkdirSync(path.join(out, "vendor", "xterm"), { recursive: true });
for (const f of fs.readdirSync(path.join(src, "vendor", "xterm"))) fs.copyFileSync(path.join(src, "vendor", "xterm", f), path.join(out, "vendor", "xterm", f));
fs.copyFileSync(path.join(src, "..", "..", "bridge", "pfterm.py"), path.join(out, "pfterm.py"));
console.log("public/ ready: " + fs.readdirSync(out, { recursive: true }).length + " files");
