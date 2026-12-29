/*
 * The page itself, in a real Chromium and without a bridge: long chats stay
 * quick, a selection survives a reply being written, drawers behave as dialogs,
 * every field has a name, and the web app's offline copy and update note.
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
const page5 = (res, code, body) => { res.writeHead(code, { "content-type": "text/html" }); res.end(body); };

let mode = "ok", hold = null;            // what the server does with the page; promises the fake model waits on in mid-reply, by word
const REPLY = Array.from({ length: 60 }, (_, i) => "word" + i + (i % 12 === 11 ? "\n\n" : " "));
const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/chat/completions") {
    req.resume(); res.writeHead(200, { "content-type": "text/event-stream" });
    return (async () => {
      for (const [i, w] of REPLY.entries()) { if (hold?.[i]) await hold[i]; res.write("data: " + JSON.stringify({ choices: [{ delta: { content: w } }] }) + "\n\n"); await new Promise((r) => setTimeout(r, 25)); }
      res.end("data: " + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n");
    })();
  }
  if (u.pathname === "/models") { res.writeHead(200, { "content-type": "application/json" }); return res.end('{"data":[{"id":"t"}]}'); }
  if (u.pathname === "/") {
    if (mode === "500") return page5(res, 500, "<h1>SERVER ERROR</h1>");
    if (mode === "signin") return page5(res, 200, "<h1>SIGN IN</h1>");
    if (mode === "hang") return;
    return serveFile(res, path.join(app, "swarm-os.html"));
  }
  serveFile(res, path.join(app, path.normalize(u.pathname)));
});

let browser, page, base, skip = null;
const errors = [];
before(async () => {
  if (!CHROME) { skip = "no Chromium found (set CHROME_PATH)"; return; }
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  await ctx.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
  page = await ctx.newPage();
  page.on("pageerror", (e) => { if (!/Service worker is disabled because the context is sandboxed/.test(String(e))) errors.push(String(e)); });   // Playwright's own script, in the preview frames
  await page.goto(base + "/");
  await page.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
  await page.evaluate(async (url) => {
    const S = SWARM.state;
    Object.assign(S.settings, { customBase: url, orchestratorModel: "custom:t", defaultAgentModel: "custom:t", requireDoD: false, autoVerifyDoD: false, memoryExtract: false, followUps: false, useTools: false, critiqueRevise: false, jevRoster: false, persistKeys: true });
    S.keys = { custom: "k" };
    // Seeded chats, so no test depends on another one's.
    window.seed = (n, extra = []) => {
      const at = new Date().toISOString(), body = (i) => ("Paragraph " + i + " with **bold** and `code` text to read. ").repeat(16) + "\n\n- one\n- two\n\n```js\n" + ("const v" + i + " = compute(" + i + "); // line\n").repeat(14) + "```\n\nDone.";
      const s = { id: "sess_" + Math.random().toString(36).slice(2), title: "Seed " + n, created: at, updated: at, temporary: true, messages: [...Array.from({ length: n }, (_, i) => ({ id: "m" + i + "_" + n, role: i % 2 ? "assistant" : "user", content: body(i), created: at, model: "x" })), ...extra] };
      S.sessions = [s]; S.currentSessionId = s.id; S.draft = ""; const c = document.querySelector("#chatInput"); if (c) c.value = ""; SWARM.render(); return s;
    };
  }, base);
});
after(async () => { await browser?.close(); server.closeAllConnections(); server.close(); });
const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
const focusIn = (q) => page.evaluate((q) => !!document.querySelector(q)?.contains(document.activeElement), q);

for (const layout of ["simple", "advanced"]) test(`long chat (${layout}): a reply repaints alone, quickly, and the page around it stays`, async (t) => {
  if (skip) return t.skip(skip);
  let go, finish; hold = { 30: new Promise((r) => (go = r)), 55: new Promise((r) => (finish = r)) };   // the second one keeps the reply unfinished while it is looked at
  await page.evaluate((l) => { SWARM.state.layout = l; SWARM.state.view = "orchestrator"; seed(300); }, layout);
  const k = await pace(page), full = await page.evaluate(() => Array.from({ length: 7 }, () => { const a = performance.now(); SWARM.render(); document.body.offsetHeight; return performance.now() - a; }));
  await page.evaluate(() => {
    window.__p = { rebuilds: 0, ms: [] };
    window.__mo = new MutationObserver((l) => { if (l.some((x) => [...x.removedNodes].some((n) => n.nodeType === 1 && n.matches("textarea,.simple-composer,.simple-main,.shell,.composer")))) __p.rebuilds++; });
    __mo.observe(document.querySelector("#app"), { childList: true, subtree: true });
    const real = SWARM.MSGS.paint; SWARM.MSGS.paint = (m) => { const a = performance.now(), r = real(m); document.body.offsetHeight; if (r) __p.ms.push(performance.now() - a); return r; };
    SWARM.MSGS.realPaint = real;
  });
  await page.fill("#chatInput", "go"); await page.click('[data-action="send"]');
  await page.waitForFunction(() => /word20/.test([...document.querySelectorAll(".msg.assistant .bubble")].pop().textContent), null, { timeout: 20000 });
  const before = await page.evaluate(() => {
    __p.rebuilds = 0; const p = document.querySelector("#messages .msg .bubble p"), r = document.createRange(); r.selectNodeContents(p);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    const b = document.querySelectorAll("#messages [data-copy-code]")[3]; b.focus({ preventScroll: true }); s.removeAllRanges(); s.addRange(r); window.__btn = document.activeElement === b ? b : null;
    return s.toString();
  });
  assert.ok(before.length > 300);
  go();
  await page.waitForFunction(() => /word50/.test([...document.querySelectorAll(".msg.assistant .bubble")].pop().textContent), null, { timeout: 20000 });
  const mid = await page.evaluate(() => ({ sel: getSelection().toString(), focus: !!__btn && document.activeElement === __btn, ...__p }));
  finish(); hold = null;
  assert.equal(mid.sel, before, "the selection was lost while the reply was written");
  assert.ok(mid.focus, "the focus was lost while the reply was written");
  assert.equal(mid.rebuilds, 0, "the page was rebuilt while the reply was written");
  await page.waitForFunction(() => !SWARM.RUN.active, null, { timeout: 20000 });
  const end = await page.evaluate(() => { __mo.disconnect(); SWARM.MSGS.paint = SWARM.MSGS.realPaint; return { sel: getSelection().toString(), text: [...document.querySelectorAll(".msg.assistant .bubble")].pop().textContent }; });
  assert.equal(end.sel, before, "the selection was lost when the reply was ready");
  assert.match(end.text, /word59/);
  console.log(`# ${layout}, 300 messages: streaming update median ${median(mid.ms).toFixed(1)} ms (${mid.ms.length}), full render median ${median(full).toFixed(1)} ms`);
  assert.ok(mid.ms.length > 3, "only " + mid.ms.length + " updates"); under(median(mid.ms), 80, k, "a streaming update"); under(median(full), 150, k, "a full render");
});

test("a kept message is rendered again as soon as anything it shows changes", async (t) => {
  if (skip) return t.skip(skip);
  const r = await page.evaluate(() => {
    SWARM.state.layout = "simple"; const s = seed(6), a = s.messages[3], node = () => document.querySelector(`[data-mid="${a.id}"]`), out = {};
    const n0 = node(); SWARM.render(); out.kept = node() === n0;
    a.content = "CHANGED **now**"; SWARM.render(); out.text = node().querySelector(".bubble b").textContent;
    a.rating = 1; SWARM.render(); out.rated = !!node().querySelector(".msg-actions .on");
    a.versions = [{ content: "OLDER", model: "y" }]; a.versionIndex = 0; SWARM.render(); out.version = /OLDER/.test(node().textContent);
    s.messages.splice(3, 1); SWARM.render(); out.order = [...document.querySelectorAll("#messages>.msg")].map((x) => x.dataset.mid).join() === s.messages.map((m) => m.id).join();
    s.messages.splice(1, 0, { id: "new\"><img src=x>", role: "user", content: "hi", created: s.created }); SWARM.render();
    out.added = [...document.querySelectorAll("#messages>.msg")].map((x) => x.dataset.mid).join() === s.messages.map((m) => m.id).join(); out.img = document.querySelectorAll("#messages img").length;
    SWARM.state.layout = "advanced"; SWARM.render(); out.moved = document.querySelectorAll("#messages>.msg").length === s.messages.length;
    SWARM.state.layout = "simple"; SWARM.render(); return out;
  });
  assert.deepEqual(r, { kept: true, text: "now", rated: true, version: true, order: true, added: true, img: 0, moved: true });
});

test("dialogs: the chats drawer takes, holds and returns the focus, also while the page repaints", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.layout = "simple"; seed(4); });
  await page.focus('[data-action="chats-toggle"]'); await page.keyboard.press("Enter");
  assert.ok(await focusIn(".chats-drawer"));
  assert.deepEqual(await page.evaluate(() => { const d = document.querySelector(".chats-drawer"); return [d.getAttribute("role"), d.getAttribute("aria-modal"), !!d.getAttribute("aria-label")]; }), ["dialog", "true", true]);
  for (let i = 0; i < 25; i++) { await page.keyboard.press(i % 5 === 4 ? "Shift+Tab" : "Tab"); if (i % 6 === 0) await page.evaluate(() => SWARM.render()); assert.ok(await focusIn(".chats-drawer"), "the focus left the drawer at step " + i); }
  await page.fill("#chatSearch", "Seed"); assert.equal(await page.evaluate(() => document.activeElement.id), "chatSearch");
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('[data-action="chat-pin"],[data-action="chat-archive"]')].every((b) => /^(Pin|Unpin|Archive|Unarchive)$/.test(b.getAttribute("aria-label")))));
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".chats-drawer").count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.action), "chats-toggle");
  await page.evaluate(() => { SWARM.state.chatQuery = ""; });
});

test("dialogs: the phone menu and a full-screen artifact", async (t) => {
  if (skip) return t.skip(skip);
  await page.setViewportSize({ width: 390, height: 800 });
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "orchestrator"; seed(2); });
  await page.focus(".top-menu"); await page.keyboard.press("Enter");
  assert.ok(await focusIn(".side"));
  assert.equal(await page.getAttribute(".side", "aria-modal"), "true");
  for (let i = 0; i < 30; i++) { await page.keyboard.press("Tab"); assert.ok(await focusIn(".side"), "the focus left the menu at step " + i); }
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => SWARM.state.sideDrawer), false);
  assert.equal(await page.getAttribute(".side", "aria-modal"), null);
  assert.ok(await page.evaluate(() => document.activeElement.matches(".top-menu")));

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => { SWARM.state.layout = "simple"; seed(0, [{ id: "ad", role: "assistant", created: new Date().toISOString(), content: "```html title=\"a.html\"\n<!doctype html>\n<html><body>\n<h1>Hi</h1>\n</body></html>\n```" }]); SWARM.liveFromText("dlg", SWARM.state.sessions[0].messages[0].content, { sessionId: SWARM.state.currentSessionId }); SWARM.LIVE.items.forEach((x) => (x.status = "done")); });
  await page.click(".art-card"); await page.waitForSelector("#artifactDock:not([hidden])");
  assert.equal(await page.getAttribute("#artifactDock", "aria-modal"), null, "beside the chat it is not a dialog");
  await page.focus('[data-dock="full"]'); await page.keyboard.press("Enter");
  assert.equal(await page.getAttribute("#artifactDock", "role"), "dialog");
  await page.evaluate(() => document.querySelector("#chatInput").focus());
  assert.ok(await focusIn("#artifactDock"), "the page behind took the focus");
  await page.focus('[data-dock="close"]'); await page.keyboard.press("Shift+Tab"); assert.ok(await focusIn("#artifactDock"));
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.evaluate(() => [SWARM.LIVE.full, SWARM.LIVE.open, document.querySelector("#artifactDock").getAttribute("aria-modal"), document.querySelector("#artifactDock").contains(document.activeElement)]), [false, true, null, true]);
  await page.setViewportSize({ width: 390, height: 800 }); await page.evaluate(() => SWARM.LIVE.dom.root.querySelector('[data-dock="close"]').click());
  await page.focus(".art-card"); await page.keyboard.press("Enter");
  assert.equal(await page.getAttribute("#artifactDock", "aria-modal"), "true", "on a phone it covers the screen");
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.evaluate(() => [SWARM.LIVE.open, document.activeElement.matches(".art-card")]), [false, true]);
  await page.setViewportSize({ width: 1440, height: 900 });
});

test("screen readers: every field and icon button has a name in every view; a run is announced without its words", async (t) => {
  if (skip) return t.skip(skip);
  const r = await page.evaluate(async () => {
    const S = SWARM.state, at = new Date().toISOString(), bad = [], names = {}; S.layout = "advanced"; seed(2);
    S.files = [{ id: "f", name: "notes.txt", path: "notes.txt", language: "txt", text: "x", size: 1, created: at }]; S.memories = [{ id: "me", text: "t", kind: "fact", created: at }];
    for (const v of SWARM.VIEWS) {
      S.view = v.id; SWARM.render();
      for (const i of document.querySelectorAll("#app input:not([type=hidden]):not([hidden]),#app select,#app textarea")) if (!i.getAttribute("aria-label")?.trim() && !i.getAttribute("aria-labelledby") && !i.labels?.[0]?.textContent.trim()) bad.push(v.id + " field " + (i.id || JSON.stringify(i.dataset)));
      for (const b of document.querySelectorAll("#app button")) if (!b.getAttribute("aria-label") && !/[\p{L}\p{N}]/u.test(b.textContent)) bad.push(v.id + " button " + b.outerHTML.slice(0, 90));
      if (v.id === "workspace") names.file = document.querySelector("[data-del-file]").getAttribute("aria-label");
      if (v.id === "providers") names.hops = document.querySelector('[data-set-num="maxHops"]')?.getAttribute("aria-label");
    }
    S.view = "orchestrator"; SWARM.render(); names.box = document.querySelector("#chatInput").getAttribute("aria-label"); S.files = []; S.memories = [];
    window.__said = []; new MutationObserver(() => __said.push(document.querySelector("#srStatus").textContent)).observe(document.querySelector("#srStatus"), { childList: true });
    return { bad: [...new Set(bad)], names };
  });
  assert.deepEqual(r.bad, []);
  assert.deepEqual(r.names, { file: "Remove notes.txt", hops: "Max orchestration hops", box: "Message" });
  await page.fill("#chatInput", "go"); await page.click('[data-action="send"]');
  await page.waitForFunction(() => SWARM.RUN.active); await page.waitForFunction(() => !SWARM.RUN.active, null, { timeout: 20000 });
  assert.deepEqual(await page.evaluate(() => __said), ["Answering", "Answer ready"]);
});

test("web app: the saved copy opens on a server error, a hang and offline; a sign-in page or an address with a query is never saved", async (t) => {
  if (skip) return t.skip(skip);
  const ctx = await browser.newContext(), web = await ctx.newPage();
  await ctx.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
  const isApp = () => web.evaluate(() => !!document.querySelector('meta[name="swarm-os"][content="app"]'));
  const saved = () => web.evaluate(async () => { const o = {}; for (const k of await caches.keys()) { const c = await caches.open(k); for (const q of await c.keys()) { const u = new URL(q.url); o[u.pathname + u.search] = /name="swarm-os"/.test((await (await c.match(q)).text()).slice(0, 4000)); } } return o; });
  const open = (p = "/", timeout = 15000) => web.goto(base + p, { waitUntil: "commit", timeout });
  await open(); await web.waitForFunction(() => window.SWARM?.state.ready && navigator.serviceWorker.controller, null, { timeout: 30000 });
  assert.equal((await saved())["/"], true);
  mode = "500"; await open(); await web.waitForSelector("#app"); assert.ok(await isApp(), "a 500 replaced the app");
  mode = "signin"; await open(); assert.match(await web.textContent("body"), /SIGN IN/); await web.waitForTimeout(300); assert.equal((await saved())["/"], true, "the sign-in page was saved as the app");
  mode = "ok"; await open("/?code=SECRET"); await web.waitForFunction(() => window.SWARM?.state.ready); await web.waitForTimeout(300);
  assert.ok(!Object.keys(await saved()).some((k) => k.includes("?")), "an address with a query was saved");
  mode = "hang"; const at = Date.now(); await open(); await web.waitForSelector("#app"); assert.ok(await isApp()); assert.ok(Date.now() - at > 7000 && Date.now() - at < 14000, "took " + (Date.now() - at) + " ms");
  mode = "ok"; await ctx.close();
});

test("web app: a newer build is announced once, never during a run, and nothing reloads by itself", async (t) => {
  if (skip) return t.skip(skip);
  const ctx = await browser.newContext({ serviceWorkers: "block" }), web = await ctx.newPage();
  let build = "aaaaaaaaaaaa", asked = 0, loads = 0;
  const html = fs.readFileSync(path.join(app, "swarm-os.html"), "utf8").replace('<meta name="swarm-build" content="">', '<meta name="swarm-build" content="aaaaaaaaaaaa">');
  await ctx.route(() => true, (r) => {
    const u = new URL(r.request().url());
    if (u.hostname !== "swarm.test") return r.abort();
    if (u.pathname === "/") { loads++; return r.fulfill({ contentType: "text/html", body: html }); }
    if (u.pathname === "/version.json") { asked++; return r.fulfill({ contentType: "application/json", body: JSON.stringify({ build }) }); }
    return r.fulfill({ status: 404, body: "" });
  });
  await web.goto("https://swarm.test/"); await web.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
  const focus = async (later = 0) => { await web.evaluate((ms) => { const n = Date.now(); Date.now = () => n + ms; dispatchEvent(new Event("focus")); }, later); await web.waitForTimeout(150); };
  const told = () => web.evaluate(() => [...document.querySelectorAll(".shell-toast")].filter((x) => /A new version is ready\./.test(x.textContent)).length);
  await focus(); assert.equal(asked, 1); assert.equal(await told(), 0);
  build = "bbbbbbbbbbbb";
  await focus(60000); assert.equal(asked, 1, "asked again within ten minutes");
  await web.evaluate(() => { SWARM.RUN.active = true; }); await focus(700000); assert.equal(asked, 1, "asked during a run");
  await web.evaluate(() => { SWARM.RUN.active = false; }); await focus(); assert.equal(asked, 2); assert.equal(await told(), 1);
  await focus(700000); assert.equal(asked, 3); assert.equal(await told(), 1, "said twice");
  assert.equal(loads, 1);
  await web.click('.shell-toast:has-text("A new version is ready.") button:has-text("Reload")'); await web.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
  assert.equal(loads, 2);
  await ctx.close();
});

test("the web build stamps the page and version.json with the same id", () => {
  const r = spawnSync("node", [path.join(root, "scripts", "build-web.mjs")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const { build } = JSON.parse(fs.readFileSync(path.join(root, "public", "version.json"), "utf8"));
  assert.match(build, /^[0-9a-f]{12}$/);
  assert.ok(fs.readFileSync(path.join(root, "public", "index.html"), "utf8").includes(`<meta name="swarm-build" content="${build}">`));
});

test("no page errors along the way", (t) => { if (skip) return t.skip(skip); assert.deepEqual(errors, []); });
