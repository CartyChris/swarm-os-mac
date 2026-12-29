/*
 * Artifacts, in a real Chromium and without a bridge: comparing two versions,
 * "Download all" as a .zip, and pages built from several files. The network is
 * off, so everything a preview shows came from the page itself.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { chromium } from "playwright-core";
import { pace, under } from "./pace.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.join(root, "app", "renderer");
const CHROME = process.env.CHROME_PATH || ["/opt/pw-browsers/chromium-1194/chrome-linux/chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => fs.existsSync(p));
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".png": "image/png", ".webmanifest": "application/json", ".json": "application/json" };
const serveFile = (res, file) => { if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); } res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" }); res.end(fs.readFileSync(file)); };


const asked = [];
const server = http.createServer((req, res) => { const u = new URL(req.url, "http://x"); asked.push(u.pathname); serveFile(res, u.pathname === "/" ? path.join(app, "swarm-os.html") : path.join(app, path.normalize(u.pathname))); });
let browser, page, base, skip = null;
const errors = [];
before(async () => {
  if (!CHROME) { skip = "no Chromium found (set CHROME_PATH)"; return; }
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox", "--site-per-process", "--enable-features=IsolateSandboxedIframes"] });   // previews in a process of their own, as current Chrome has them
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block", acceptDownloads: true });
  await ctx.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
  page = await ctx.newPage();
  page.on("pageerror", (e) => { if (!/Service worker is disabled because the context is sandboxed/.test(String(e))) errors.push(String(e)); });   // Playwright's own script, in the preview frames
  await page.goto(base + "/");
  await page.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
  await page.evaluate(() => {
    const S = SWARM.state;
    // art(name, contents oldest first, chat): one artifact with its history, as a chat saves it.
    window.art = (name, all, sessionId = "chat1", extra = {}) => {
      const at = (i) => new Date(Date.UTC(2026, 0, 1 + i, 12)).toISOString(), n = all.length;
      return { id: "art_" + sessionId + name, name, language: name.split(".").pop(), content: all[n - 1], version: n, created: at(n), sessionId, source: "chat", history: all.slice(0, -1).map((content, i) => ({ version: i + 1, content, at: at(i + 1) })), ...extra };
    };
    window.show = (arts, view = "artifacts") => {
      SWARM.compareClose();   // a test that failed halfway leaves it open, over everything the next one clicks
      const at = new Date().toISOString();
      S.sessions = [{ id: "chat1", title: "First: chat/one", created: at, updated: at, temporary: true, messages: [] }, { id: "chat2", title: "Second", created: at, updated: at, temporary: true, messages: [] }];
      Object.assign(S, { currentSessionId: "chat1", artifacts: arts, selectedArtifact: arts[0]?.id, artifactPreview: false, artifactQuery: "", zipOlder: false, layout: "advanced", view }); SWARM.LIVE.items.clear(); SWARM.LIVE.active = null; SWARM.render();
    };
  });
});
after(async () => { await browser?.close(); server.closeAllConnections(); server.close(); });
const text = (q) => page.locator(q).innerText();
const inside = async (q, ready) => { const f = await (await page.waitForSelector(q)).contentFrame(); await f.waitForFunction(ready, null, { timeout: 5000 }); return f; };

const LONG = Array.from({ length: 60 }, (_, i) => "line " + (i + 1));
const NEXT = LONG.map((l, i) => i === 9 ? "line ten" : i === 39 ? "<img src=x onerror=alert(1)>" : l).concat("line 61");

test("compare: two versions side by side, with folded stretches, marked words and steps between changes", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(([a, b]) => show([art("notes.md", ["first", a, b])]), [LONG.join("\n"), NEXT.join("\n")]);
  await page.click('[data-action="compare-artifact"]');
  assert.deepEqual(await page.$$eval("#compare select", (l) => l.map((s) => s.selectedOptions[0].textContent.split(" ·")[0])), ["v2", "v3 (current)"]);
  assert.equal(await text('#compare [data-role="sum"]'), "3 lines added, 2 removed");
  assert.equal(await text('#compare [data-role="count"]'), "3 changes");
  assert.equal(await page.locator('#compare [data-role="tabs"]').isVisible(), false, "a text file has no preview to compare");
  await page.waitForFunction(() => [...document.querySelectorAll(".cmp-hunk .cmp-row")].every((r) => r.innerText.trim()), null, { timeout: 5000 });   // parts are drawn with the next frame; until then innerText is empty
  assert.deepEqual(await page.$$eval(".cmp-hunk .cmp-row", (l) => l.map((r) => r.innerText.replace(/\s+/g, " ").trim())), ["10 -line 10 10 +line ten", "40 -line 40 40 +<img src=x onerror=alert(1)>", "61 +line 61"]);
  assert.deepEqual(await page.$$eval(".cmp-hunk mark", (l) => l.map((r) => r.textContent)), ["10", "ten"]);
  assert.equal(await page.locator("#compare img").count(), 0);
  assert.deepEqual(await page.$$eval(".cmp-fold", (l) => l.map((r) => r.textContent)), ["6 unchanged lines", "23 unchanged lines", "14 unchanged lines"]);
  const rows = await page.locator(".cmp-row").count(); await page.click(".cmp-fold");
  assert.equal(await page.locator(".cmp-row").count(), rows + 6); assert.ok(await page.evaluate(() => document.querySelector("#compare").contains(document.activeElement)));
  for (const n of ["1 of 3", "2 of 3", "3 of 3", "1 of 3"]) { await page.click('[data-cmp="next"]'); assert.equal(await text('[data-role="count"]'), n); }
  await page.click('[data-cmp="prev"]'); assert.equal(await text('[data-role="count"]'), "3 of 3");
  assert.equal(await page.locator(".cmp-hunk.on").getAttribute("data-hunk"), "2"); assert.ok(await page.evaluate(() => { const r = document.querySelector(".cmp-hunk.on").getBoundingClientRect(); return r.top > 0 && r.bottom < innerHeight; }));
  await page.selectOption('[data-cmp-side="left"]', "2"); assert.match(await text(".cmp-body"), /These two versions are the same/); assert.ok(await page.isDisabled('[data-cmp="next"]'));
});

test("compare: one column on a phone, nothing cut off, and Escape returns to the button", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => SWARM.compareClose());
  for (const w of [1440, 1024, 900, 899, 390]) {
    await page.setViewportSize({ width: w, height: 800 });
    await page.evaluate(() => { show([art("app.html", ["<!doctype html>\n<p>one</p>\n" + "x".repeat(400), "<!doctype html>\n<p>two</p>\n" + "x".repeat(401)])]); });
    await page.focus('[data-action="compare-artifact"]'); await page.keyboard.press("Enter");
    assert.equal(await page.locator(".cmp-lines." + (w >= 900 ? "two" : "one")).count(), 1, "at " + w);
    const cut = () => page.evaluate(() => [...document.querySelectorAll("#compare *")].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 1 && !e.closest("svg,option") && (r.left < -1 || r.right > innerWidth + 1); }).map((e) => e.tagName + "." + e.className));
    assert.deepEqual(await cut(), [], "cut off at " + w);
    await page.click('[data-cmp="previews"]'); assert.deepEqual(await cut(), [], "previews cut off at " + w);
    if (w === 390) assert.deepEqual(await page.evaluate(() => SWARM.CMP.el.getAttribute("role") + SWARM.CMP.el.getAttribute("aria-modal")), "dialogtrue");
    for (let i = 0; i < 12; i++) { await page.keyboard.press("Tab"); assert.ok(await page.evaluate(() => document.querySelector("#compare").contains(document.activeElement)), "the focus left the comparison"); }
    // Both previews can be reached once they are drawn.
    for (const i of [1, 2]) await inside(`#compare figure:nth-child(${i}) iframe`, () => document.readyState === "complete" && document.querySelector("p"));
    const stop = () => page.evaluate(() => { const a = document.activeElement; return a.tagName === "IFRAME" ? a.title : a.dataset.cmp || a.tagName; }); await page.focus('[data-cmp="close"]');
    const path = []; for (let i = 0; i < 4; i++) { await page.keyboard.press("Tab"); path.push(await stop()); }
    assert.deepEqual(path, ["FIGCAPTION", "Preview of v1", "FIGCAPTION", "Preview of v2"]);
    await page.focus('[data-cmp="close"]'); await page.keyboard.press("Escape");
    assert.equal(await page.locator("#compare").isVisible(), false); assert.equal(await page.locator("#compare iframe").count(), 0, "the previews stop");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.action), "compare-artifact");
  }
  // Resizing across the limit repaints.
  await page.evaluate(() => { document.querySelector('[data-action="compare-artifact"]').click(); }); assert.equal(await page.locator(".cmp-lines.one").count(), 1);
  assert.deepEqual(await page.$$eval(".cmp-hunk code", (l) => l.slice(0, 2).map((x) => x.textContent.slice(0, 12))), ["-<p>one</p>", "-xxxxxxxxxxx"]);
  await page.setViewportSize({ width: 1440, height: 900 }); await page.waitForSelector(".cmp-lines.two");
  await page.evaluate(() => SWARM.compareClose());
});

test("compare: from the dock, both previews are sandboxed, and Restore keeps the current version", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { show([art("app.html", ["<body>ONE<script>try{parent.document.title='BROKEN'}catch(e){document.body.dataset.safe=origin}<\/script>", "<body>TWO<script>document.body.dataset.safe=origin<\/script>"])], "orchestrator"); SWARM.dockOpen(true); });
  await page.click('#artifactDock [data-dock="compare"]'); await page.click('[data-cmp="previews"]');
  assert.deepEqual(await page.$$eval("#compare iframe", (l) => l.map((f) => f.getAttribute("sandbox") === document.querySelector(".dock-frame").getAttribute("sandbox") && !f.sandbox.contains("allow-same-origin"))), [true, true]);
  const a = await inside("#compare figure:nth-child(1) iframe", () => document.body?.dataset.safe), b = await inside("#compare figure:nth-child(2) iframe", () => document.body?.dataset.safe);
  assert.deepEqual([await a.evaluate(() => [document.body.innerText, origin]), await b.evaluate(() => [document.body.innerText, origin])], [["ONE", "null"], ["TWO", "null"]]);
  assert.equal(await page.locator('[data-role="nav"]').isVisible(), false);
  // A render behind it does not restart the previews.
  await a.evaluate(() => { window.kept = 1; }); await page.evaluate(() => SWARM.render()); assert.equal(await a.evaluate(() => window.kept), 1);
  await page.click("#compare [data-restore-version]");
  await page.waitForFunction(() => SWARM.state.artifacts[0].version === 3);
  assert.deepEqual(await page.evaluate(() => { const x = SWARM.state.artifacts[0]; return [x.content.slice(6, 9), x.history.map((h) => h.version + h.content.slice(6, 9))]; }), ["ONE", ["1ONE", "2TWO"]]);
  await page.waitForFunction(() => /v3 \(current\)/.test(document.querySelector('[data-cmp-side="right"]').selectedOptions[0].textContent));
  await page.keyboard.press("Escape"); assert.equal(await page.evaluate(() => document.activeElement.dataset.dock), "compare");
  await page.evaluate(() => { show([art("one.html", ["<p>1</p>"])]); SWARM.dockOpen(true); });
  assert.equal(await page.locator('[data-dock="compare"]').isVisible(), false); assert.equal(await page.locator('[data-action="compare-artifact"]').count(), 0);
});

test("compare: a rewritten file of 5,000 lines opens quickly", async (t) => {
  if (skip) return t.skip(skip);
  const k = await pace(page), ms = await page.evaluate(() => { const f = (k) => Array.from({ length: 5000 }, (_, i) => `const v${i} = compute(${i % 7 ? i : i + k}, "text");`).join("\n"); show([art("big.js", [f(0), f(1)])]); const a = performance.now(); document.querySelector('[data-action="compare-artifact"]').click(); document.body.offsetHeight; const b = performance.now(); SWARM.compareClose(); return b - a; });
  console.log("# 5,000 lines with 715 changes, on screen: " + ms.toFixed(0) + " ms"); under(ms, 1000, k, "opening it");
});

const unzip = (file) => { const r = spawnSync("python3", ["-I", "-c", "import zipfile,sys,json\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\nprint(json.dumps({i:z.read(i).decode() for i in z.namelist()}))", file], { encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
test("download all: one .zip of the files shown, a folder per chat, older versions on request", async (t) => {
  if (skip) return t.skip(skip);
  if (spawnSync("python3", ["-V"]).status !== 0) return t.skip("no python3");
  const save = async () => { const [d] = await Promise.all([page.waitForEvent("download"), page.click('[data-action="download-all"]')]); assert.match(d.suggestedFilename(), /^swarm-os-artifacts-\d{4}-\d\d-\d\d\.zip$/); return unzip(await d.path()); };
  await page.evaluate(() => { const old = art("index.html", ["A1"], "chat1", { id: "older" }); show([art("index.html", ["A1", "A2 <b>ü</b>\r\n"]), old, art("app.js", ["J1"]), art("index.html", ["B1"], "chat2"), art("../evil<img src=x>.md", ["E"], "chat2")]); });
  assert.equal(await text('[data-action="download-all"]'), " Download all (4)".trim());
  let z = await save(); const page1 = z["index.html"]; delete z["index.html"];
  assert.deepEqual(z, { "artifacts/First- chat-one/index.html": "A2 <b>ü</b>\r\n", "artifacts/First- chat-one/app.js": "J1", "artifacts/Second/index.html": "B1", "artifacts/Second/.-evil-img src=x-.md": "E" });
  assert.ok(!page1.includes("<img")); assert.deepEqual([...page1.matchAll(/href="([^"]+)"/g)].map((m) => decodeURIComponent(m[1])), Object.keys(z), "every file is linked");
  await page.click('[data-action="zip-older"]'); assert.ok(await page.isChecked('[data-action="zip-older"]'));
  z = await save(); assert.deepEqual(Object.keys(z).filter((n) => n.startsWith("versions/")), ["versions/First- chat-one/index.v1.html"], "an older version is saved once, although two entries hold it");
  await page.fill("#artifactQuery", "APP"); assert.equal(await page.evaluate(() => document.activeElement.id), "artifactQuery"); assert.equal(await page.locator("[data-open-artifact]").count(), 1);
  assert.deepEqual(Object.keys(await save()), ["index.html", "artifacts/app.js"]);
  await page.fill("#artifactQuery", "nothing like it"); assert.ok(await page.isDisabled('[data-action="download-all"]')); assert.match(await text(".side-panel"), /No artifact matches/);
});

test("project: index.html, app.js and style.css of one chat run together, in the same strict sandbox", async (t) => {
  if (skip) return t.skip(skip);
  asked.length = 0;
  await page.evaluate(() => {
    show([
      art("index.html", ["<!doctype html>\n<html><head><link rel=\"stylesheet\" href=\"style.css\"><script defer src=\"./app.js\"><\/script></head><body><h1>Counter</h1><button id=\"b\">0</button><script type=\"module\" src=\"mod.js\"><\/script></body></html>"]),
      art("app.js", ["const b = document.getElementById('b'); b.onclick = () => { b.textContent = Number(b.textContent) + 1 }; document.body.dataset.app = '</script> ü'"]),
      art("style.css", ["h1{color:rgb(1, 2, 3)}"]), art("mod.js", ["import { n } from './lib.js'; document.body.dataset.mod = n"]), art("lib.js", ["import './mod.js'; export const n = 'seven'"]),
      art("app.js", ["document.body.dataset.app = 'WRONG CHAT'"], "chat2"), art("private.txt", ["PRIVATE"]),
    ], "orchestrator"); SWARM.LIVE.active = "index.html"; SWARM.dockOpen(true);
  });
  const f = await inside("#artifactDock .dock-frame", () => document.body?.dataset.app && document.body?.dataset.mod);
  assert.deepEqual(await f.evaluate(() => { b.click(); b.click(); return [getComputedStyle(document.querySelector("h1")).color, b.textContent, document.body.dataset.app, document.body.dataset.mod, origin]; }), ["rgb(1, 2, 3)", "2", "</script> ü", "seven", "null"]);
  assert.equal(await text(".dock-uses"), "Uses style.css, app.js, mod.js, lib.js");
  assert.equal(await page.getAttribute(".dock-frame", "sandbox"), "allow-scripts allow-modals allow-pointer-lock allow-popups allow-forms allow-downloads");
  assert.ok(!(await page.evaluate(() => document.querySelector(".dock-frame").srcdoc.includes(btoa("PRIVATE")))), "a file the page does not name is not in it");
  assert.deepEqual(asked, [], "nothing was fetched");
  // A mistake in app.js is still reported, with its message.
  await page.evaluate(() => { SWARM.state.artifacts.find((a) => a.name === "app.js").content = "throw new Error('from app.js')"; SWARM.render(); });
  await page.waitForFunction(() => /from app\.js/.test(document.querySelector(".dock-error").textContent), null, { timeout: 5000 });
  // The Artifacts view builds the page the same way, and its frame keeps its own, stricter list.
  await page.evaluate(() => { SWARM.LIVE.open = false; SWARM.state.artifacts[1].content = "document.body.dataset.app = 1"; SWARM.state.view = "artifacts"; SWARM.render(); });
  await page.click('[data-action="toggle-artifact-preview"]');
  const g = await inside(".preview-frame", () => document.body?.dataset.app); assert.equal(await g.evaluate(() => getComputedStyle(document.querySelector("h1")).color), "rgb(1, 2, 3)");
  assert.equal(await page.getAttribute(".chat-layout .preview-frame", "sandbox"), "allow-scripts allow-forms allow-modals"); assert.match(await text(".chat-layout .panel"), /Uses style\.css, app\.js/);
});

test("project: a file being written does not restart the page that uses it until it is done", async (t) => {
  if (skip) return t.skip(skip);
  const r = await page.evaluate(async () => {
    show([art("index.html", ["<body><script src=app.js><\/script>"]), art("app.js", ["document.title=1"])], "orchestrator"); SWARM.LIVE.active = "index.html"; SWARM.LIVE.follow = false; SWARM.dockOpen(true);
    const src = () => document.querySelector(".dock-frame").srcdoc, wait = async (on = () => false, ms = 100) => { for (const t = Date.now(); !on() && Date.now() - t < ms;) await new Promise((r) => requestAnimationFrame(r)); }, a = src(), write = (code, end) => SWARM.liveFromText("w", "```js title=\"app.js\"\n" + code + (end ? "\n```" : ""), { sessionId: "chat1" });
    write("document.title=\nfo"); await wait(); const b = src(); write("document.title=\nfoo"); await wait(); const c = src(); write("document.title=\n2", true); await wait(() => src() !== c, 5000);
    return [a === b, b === c, c !== src()];
  });
  assert.deepEqual(r, [true, true, true]);
  assert.deepEqual(errors.filter((e) => !/from app\.js/.test(e)), []);
});
