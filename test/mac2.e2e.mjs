/*
 * The page's side of the Mac app's menus, shortcut and opened files, in a real
 * Chromium with a stand-in for the preload. The shell's side is in
 * mac-shell.test.mjs; the two together run in electron.smoke.mjs.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const html = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "app", "renderer", "swarm-os.html");
const CHROME = process.env.CHROME_PATH || ["/opt/pw-browsers/chromium-1194/chrome-linux/chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => fs.existsSync(p));
const skip = CHROME ? false : "no Chromium found (set CHROME_PATH)";
const srv = http.createServer((req, res) => { if (req.url !== "/") { res.writeHead(404); return res.end(); } res.writeHead(200, { "Content-Type": "text/html" }); fs.createReadStream(html).pipe(res); });
let browser, base;
before(async () => {
  if (skip) return;
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); base = "http://127.0.0.1:" + srv.address().port;
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
});
after(async () => { await browser?.close(); srv.close(); });

async function open(t, { native = true, viewport = { width: 1440, height: 900 } } = {}) {
  const ctx = await browser.newContext({ viewport }); t.after(() => ctx.close());
  await ctx.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
  const p = await ctx.newPage(); p.errors = []; p.on("pageerror", (e) => p.errors.push(e.message));
  await p.addInitScript((native) => { window.__busy = []; if (native) window.swarmNative = { platform: "test", setBusy: (b) => __busy.push(b), notify() {}, onCommand: (f) => { window.__ready = window.SWARM.state.ready; window.tell = f; } }; }, native);
  await p.goto(base + "/"); await p.waitForFunction((native) => window.SWARM?.state.ready && (!native || window.tell), native, { timeout: 30000 });
  await p.evaluate(() => { window.chat = (id, title, n = 1) => { const at = new Date().toISOString(), S = SWARM.state; S.sessions = [{ id, title, created: at, updated: at, messages: Array.from({ length: n }, (_, i) => ({ id: id + i, role: "user", content: "hi", created: at })) }]; S.currentSessionId = id; SWARM.render(); }; });
  return p;
}
const file = (p, name, content) => p.evaluate(([name, content]) => { tell({ name: "file", file: { name, content: typeof content === "string" ? content : JSON.stringify(content) } }); }, [name, content]);
const ask = (p) => p.waitForSelector("dialog.data-ask[open]").then((d) => d.innerText());
const press = async (p, value) => { await p.click(`dialog.data-ask button[value="${value}"]`); };

test("the shell is told when the page listens, and what a run is doing; the window title is the chat's", { skip }, async (t) => {
  const p = await open(t), r = await p.evaluate(() => {
    const S = SWARM.state, out = { ready: __ready }; chat("a", "Plan <b>the</b> trip"); out.title = document.title; chat("b", "x".repeat(200)); out.long = document.title.length; chat("c", "New session", 0); out.fresh = document.title;
    S.swarms.unshift({ id: "sw", objective: "x", status: "running", agents: [{ id: "1", status: "running" }, { id: "2", status: "running" }, { id: "3", status: "done" }] }, { id: "old", objective: "y", status: "done", agents: [{ id: "4", status: "running" }] });
    const say = () => { SWARM.shellBusy(); return __busy.at(-1); };
    SWARM.RUN.active = true; SWARM.RUN.metrics.cost = 0.1234; out.run = say(); const n = __busy.length; SWARM.RUN.metrics.cost = 0.1235; say(); out.same = __busy.length === n;
    SWARM.RUN.metrics.unknownCalls = 1; out.unknown = say().unknown; SWARM.RUN.active = false; SWARM.RUN.metrics.unknownCalls = SWARM.RUN.metrics.cost = 0; out.idle = say(); S.swarms = []; return out;
  });
  assert.equal(r.ready, true); assert.equal(r.title, "Plan <b>the</b> trip - SWARM OS"); assert.equal(r.long, 91); assert.equal(r.fresh, "SWARM OS");
  assert.deepEqual(r.run, { active: true, waiting: 0, agents: 2, cost: 0.12, unknown: false }); assert.equal(r.same, true, "told only when the line would change"); assert.equal(r.unknown, true);
  assert.deepEqual(r.idle, { active: false, waiting: 0, agents: 0, cost: 0, unknown: false }); assert.deepEqual(p.errors, []);
  const web = await open(t, { native: false }); assert.equal(await web.evaluate(() => { chat("a", "Mine"); return document.title; }), await web.evaluate(() => document.querySelector("title").textContent)); assert.doesNotMatch(await web.title(), /Mine/, "a browser tab keeps its name");
});

for (const layout of ["simple", "advanced"]) test(`quick ask (${layout}): an empty message box with the cursor in it, and a run is left alone`, { skip }, async (t) => {
  const p = await open(t), r = await p.evaluate(async (layout) => {
    const S = SWARM.state, go = () => { tell({ name: "quick-ask" }); return [S.currentSessionId, document.activeElement?.id, S.sessions.length]; }, out = {};
    S.layout = layout; chat("a", "Old", 0); out.empty = go(); chat("a", "Old", 2); S.chatsOpen = true; SWARM.render(); out.used = go(); out.drawer = !!document.querySelector(".chats-drawer");
    chat("a", "Old", 2); S.view = "settings"; SWARM.RUN.active = true; out.running = go(); SWARM.RUN.active = false; return out;
  }, layout);
  assert.deepEqual(r.empty, ["a", "chatInput", 1], "an empty chat is used as it is");
  assert.notEqual(r.used[0], "a"); assert.deepEqual(r.used.slice(1), ["chatInput", 2]); assert.equal(r.drawer, false);
  assert.deepEqual(r.running, ["a", "chatInput", 1], "the chat with the run stays open"); assert.deepEqual(p.errors, []);
});

test("menu commands: new chat, stop, export and import", { skip }, async (t) => {
  const p = await open(t);
  assert.equal(await p.evaluate(() => { chat("a", "Old", 2); tell({ name: "new-chat" }); return SWARM.state.sessions.length; }), 2);
  assert.deepEqual(await p.evaluate(() => { const c = SWARM.RUN.abort = new AbortController(); tell({ name: "stop" }); const idle = c.signal.aborted; SWARM.RUN.active = true; tell({ name: "stop" }); SWARM.RUN.active = false; return [idle, c.signal.aborted]; }), [false, true]);
  const [d] = await Promise.all([p.waitForEvent("download"), p.evaluate(() => tell({ name: "export" }))]); assert.equal(d.suggestedFilename(), "swarm-os-workspace.json");
  const [c] = await Promise.all([p.waitForEvent("filechooser"), p.evaluate(() => tell({ name: "import" }))]); assert.ok(c);
  await p.evaluate(() => { tell(null); tell({ name: "constructor" }); }); assert.deepEqual(p.errors, []);
});

test("an opened file is always asked about: a workspace, a run, a text file", { skip }, async (t) => {
  const p = await open(t), counts = () => p.evaluate(() => { const S = SWARM.state; return [S.sessions.filter((x) => x.messages.length).length, S.swarms.length, S.files.length, S.artifacts.length]; }), settle = () => p.waitForTimeout(400);
  const start = await counts(), plus = (...d) => start.map((n, i) => n + d[i]);
  await file(p, "w.json", { format: "swarm-os-workspace", version: 2, artifacts: [{ id: "x1", name: "a.txt", content: "hi", created: "2026-12-20T00:00:00Z" }] });
  assert.match(await ask(p), /Import w\.json[^]*1 artifact[^]*Replace everything/); await press(p, ""); await settle(); assert.deepEqual(await counts(), start, "Cancel adds nothing");

  // Two files: one question at a time.
  await file(p, "run.json", { id: "sw_1", objective: "Find it", status: "done", created: "2026-12-20T00:00:00Z", agents: [] }); await file(p, "<img src=x onerror=window.__xss=1>.md", "# Notes");
  const one = await ask(p); assert.match(one, /1 swarm run\. Add it to what is here\?/); assert.doesNotMatch(one, /Replace/); assert.equal(await p.locator("dialog.data-ask").count(), 1);
  await press(p, "merge"); await p.waitForFunction(() => /onerror/.test(document.querySelector("dialog.data-ask")?.textContent)); await press(p, "merge"); await p.waitForFunction((n) => SWARM.state.files.length === n, start[2] + 1);
  assert.deepEqual(await counts(), plus(0, 1, 1, 0)); assert.equal(await p.evaluate(() => window.__xss), undefined); assert.equal(await p.evaluate(() => SWARM.state.files[0].text), "# Notes");

  // JSON that is not ours is a text file, even with a "files" list in it; the same file twice is not added again.
  await file(p, "package.json", { name: "x", files: ["app/**"] }); assert.match(await ask(p), /1 file\./); await press(p, "merge"); await p.waitForFunction((n) => SWARM.state.files.length === n, start[2] + 2);
  await file(p, "package.json", { name: "x", files: ["app/**"] }); await settle(); assert.equal(await p.locator("dialog.data-ask").count(), 0); assert.deepEqual(await counts(), plus(0, 1, 2, 0));
  await file(p, "big.txt", "a".repeat(4 * 1048576)); await ask(p); await press(p, "merge"); await p.waitForFunction(() => SWARM.state.files.some((f) => f.text.length === 4 * 1048576));

  // Damaged or foreign files say so, and the next one still works.
  await file(p, "c.json", { format: "swarm-os-chat", session: {} }); await p.waitForFunction(() => /single chat/.test(document.querySelector("#toast")?.textContent));
  await file(p, "bad.json", "{nope"); assert.match(await ask(p), /1 file\./); await press(p, ""); assert.deepEqual(p.errors, []);
});

test("the question about an opened file fits a phone and a laptop", { skip }, async (t) => {
  for (const width of [390, 1440]) {
    const p = await open(t, { viewport: { width, height: 800 } }); await file(p, "a-very-long-name-".repeat(9) + ".md", "x"); await ask(p);
    const [r, over] = await p.evaluate(() => { const d = document.querySelector("dialog.data-ask"), r = d.getBoundingClientRect(); return [[r.left, innerWidth - r.right], d.scrollWidth > d.clientWidth]; }); assert.ok(r[0] >= 0 && r[1] >= 0 && !over, width + ": " + r);
    if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + "/mac2-" + width + ".png" });
  }
});
