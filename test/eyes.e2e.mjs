/*
 * What a person met when walking through the whole app: what a run says while it
 * waits, a used-up limit, and controls that were covered, squeezed or cut off.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.join(root, "app", "renderer");
const CHROME = process.env.CHROME_PATH || ["/opt/pw-browsers/chromium-1194/chrome-linux/chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => fs.existsSync(p));
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".png": "image/png", ".webmanifest": "application/json" };

let calls = [], hold = null, verdict = "not json at all", fail = false;
const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/models") { res.writeHead(200, { "content-type": "application/json" }); return res.end('{"data":[{"id":"t"}]}'); }
  if (u.pathname === "/chat/completions") {
    let s = ""; req.on("data", (c) => (s += c)); return req.on("end", async () => {
      const b = JSON.parse(s); calls.push(b); if (hold) await hold;
      if (fail) { res.writeHead(400, { "content-type": "application/json" }); return res.end('{"error":{"message":"it broke"}}'); }
      const text = /You are a verifier/.test(JSON.stringify(b.messages[0])) ? verdict : "An answer.";
      if (!b.stream) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.01 } })); }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("data: " + JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n");
    });
  }
  const f = path.join(app, u.pathname === "/" ? "swarm-os.html" : path.normalize(u.pathname)), ok = fs.existsSync(f) && !fs.statSync(f).isDirectory();
  res.writeHead(ok ? 200 : 404, { "content-type": TYPES[path.extname(f)] || "application/octet-stream" }); res.end(ok ? fs.readFileSync(f) : "");
});

let browser, page, base, skip = CHROME ? false : "no Chromium found (set CHROME_PATH)";
const errors = [];
before(async () => {
  if (skip) return;
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); base = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  await ctx.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
  page = await ctx.newPage();
  page.on("pageerror", (e) => { if (!/Service worker is disabled/.test(String(e))) errors.push(String(e)); });
  await page.goto(base + "/"); await page.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
  await page.evaluate((url) => {
    const S = SWARM.state; S.keys = { custom: "k" };
    Object.assign(S.settings, { customBase: url, setupDone: true, freeMode: false, freeAutoSetup: false, memoryExtract: false, followUps: false, critiqueRevise: false, jevRoster: false, fallbackChain: false });
    for (const k of ["orchestratorModel", "defaultAgentModel", "judgeModel", "verifierModel"]) S.settings[k] = "custom:t";
    window.ask = (id, tool, args) => S.approvalQueue.push({ id, agent: "Coder", tool, args, at: new Date().toISOString(), resolve() {} });
    window.box = (q) => { const e = [...document.querySelectorAll(q)].find((x) => x.getBoundingClientRect().width); if (!e) return null; const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
    window.apart = (a, b) => { const x = box(a), y = box(b); return !!x && !!y && (x.r <= y.l || y.r <= x.l || x.b <= y.t || y.b <= x.t); };
  }, base);
});
after(async () => { await browser?.close(); server.closeAllConnections(); server.close(); });
const at = async (w, h, layout, view) => { await page.setViewportSize({ width: w, height: h }); await page.evaluate(([l, v]) => { const S = SWARM.state; S.layout = l; if (v) S.view = v; SWARM.render(); }, [layout, view]); await page.waitForTimeout(120); };
const send = async (text) => { await page.fill("#chatInput", text); await page.keyboard.press("Enter"); await page.waitForFunction(() => SWARM.RUN.active); };
const idle = () => page.waitForFunction(() => !SWARM.RUN.active);
const last = () => page.locator("#messages .msg.assistant").last().innerText();

test("a run says that it thinks, waits for you or was stopped, and a notice never covers Send", { skip }, async () => {
  await at(1280, 800, "simple"); let go; hold = new Promise((r) => (go = r));
  await send("hello");
  assert.match(await page.locator(".working-strip").innerText(), /Thinking/);
  await page.evaluate(() => { ask("w1", "run_command", { command: "ls" }); SWARM.render(); });
  assert.match(await page.locator(".working-strip").innerText(), /Waiting for your answer/);
  await page.evaluate(() => { SWARM.state.approvalQueue.length = 0; SWARM.toast("A notice that is long enough to need a second line in its corner of the window."); });
  assert.ok(await page.evaluate(() => apart(".shell-toast", ".simple-input")));
  await page.click('[aria-label="Stop"]'); await idle(); go(); hold = null;
  const t = await last(); assert.match(t, /Stopped before there was an answer/); assert.doesNotMatch(t, /Partial work above/);
});

test("the first command says which computer it would run on", { skip }, async () => {
  const agent = await page.evaluate(async () => {
    SWARM.state.settings.computeApproval = "always";
    const p = SWARM.computeTool("run_command", { command: "ls" }, { label: "Orchestrator" }); await 0;
    const q = SWARM.state.approvalQueue.shift(); q.resolve({ approved: false }); await p; SWARM.state.settings.computeApproval = "local"; return q.agent;
  });
  assert.equal(agent, "Orchestrator · This computer");
});

test("a checking model that does not answer in JSON is reported once, in plain words", { skip }, async () => {
  await send("Which one is better?"); await idle();
  const t = await last(); assert.match(t, /Nothing was checked: the checking model did not answer in a form/);
  assert.doesNotMatch(t, /JSON|Unexpected token|Verifier failed/); assert.equal(t.match(/Nothing was checked/g).length, 1);
});

test("a used-up daily limit says which limit it is, and spends nothing on checking an answer that is not there", { skip }, async () => {
  verdict = '{"results":[{"index":1,"status":"met","evidence":"x"},{"index":2,"status":"met","evidence":"x"}],"summary":"ok"}';
  await page.evaluate(() => { const S = SWARM.state.settings; S.routeDayBudget = 0.001; S.priceOverrides = { "custom:t": { in: 1e4, out: 1e4 } }; });
  await send("use some money"); await idle(); calls = [];
  await send("and more"); await idle();
  const t = await last();
  assert.match(t, /A spending limit stopped this run\. You have used all of today's limit/); assert.doesNotMatch(t, /DEFINITION OF DONE|\bMET\b/);
  assert.equal(calls.length, 0, "no call is made past the limit");
  await page.evaluate(() => { SWARM.state.settings.routeDayBudget = 0; });
});

test("a run that ended in an error is not checked and offers nothing to go on from", { skip }, async () => {
  calls = []; fail = true; await send("break"); await idle(); fail = false;
  assert.match(await last(), /The run stopped with an error/); assert.doesNotMatch(await last(), /DEFINITION OF DONE/);
  assert.equal(await page.evaluate(() => { SWARM.state.settings.followUps = true; SWARM.render(); const n = document.querySelectorAll(".followups button").length; SWARM.state.settings.followUps = false; return n; }), 0);
  assert.equal(calls.filter((b) => !b.stream).length, 0, "no call checks an answer that is not there");
});

test("three requests on a phone can all be answered, and the bar stays on one line", { skip }, async () => {
  await at(390, 844, "simple");
  const r = await page.evaluate(async () => {
    const S = SWARM.state; S.settings.freeMode = true; for (const i of [1, 2, 3]) ask("p" + i, "run_command", { command: "echo " + i + "\n".repeat(4) + "x" }); SWARM.render();
    const w = document.querySelector(".simple-wrap"); w.scrollTop = 1e5; SWARM.render(); await new Promise((r) => setTimeout(r, 50));
    const out = { bar: box(".simple-bar").h, clear: apart('[data-approve="p3"]', ".simple-composer"), shown: box('[data-approve="p3"]').b <= innerHeight };
    S.approvalQueue.length = 0; S.settings.freeMode = false; SWARM.render(); return out;
  });
  assert.ok(r.bar < 75, "bar is " + r.bar + " high"); assert.ok(r.clear && r.shown, JSON.stringify(r));
});

test("the advanced chat keeps its Send button and the tabs, on a laptop and beside an artifact", { skip }, async () => {
  await page.evaluate(() => SWARM.addArtifact({ name: "a.html", language: "html", content: "<!doctype html><html><body>hi</body></html>", sessionId: SWARM.currentSession().id }));
  for (const [w, dock] of [[1024, false], [1180, false], [1440, true], [1920, true]]) {
    await at(w, 768, "advanced", "orchestrator");
    await page.evaluate((d) => { document.querySelector(".dock .dock-x, .dock [data-dock=close]")?.click(); if (d) SWARM.dockOpen("a.html"); }, dock); await page.waitForTimeout(300);
    const r = await page.evaluate(() => { const s = box('.composer [data-action="send"]'), c = box(".chat-shell"), t = box(".topbar .subtabs"), m = box("#messages"); return { sendIn: s.b <= c.b + 1 && s.b <= innerHeight, tabs: t.w, msgs: m.h, dock: document.body.classList.contains("dock-open") }; });
    assert.equal(r.dock, dock, w + " dock"); assert.ok(r.sendIn, `Send is cut off at ${w}`); assert.ok(r.tabs > 180, `tabs are ${r.tabs} wide at ${w}`); assert.ok(r.msgs > 100, `messages are ${r.msgs} high at ${w}`);
  }
  await at(1440, 900, "advanced", "artifacts");
  assert.ok(await page.evaluate(() => box("#stage textarea").w > 300), "the source has room beside the dock");
  await page.evaluate(() => document.querySelector("[data-dock=close]").click());
});

test("the artifacts button stays off the message box", { skip }, async () => {
  for (const w of [390, 768, 1024, 1240, 1280, 1440]) {
    await at(w, 800, "simple");
    assert.ok(await page.evaluate(() => apart(".dock-pill", ".simple-input") && apart(".dock-pill", ".simple-bar") && apart(".dock-pill", ".chat-bar button")), "covered at " + w);
  }
});

test("picking a chat closes the list, and a repeated search starts with its words selected", { skip }, async () => {
  await at(1440, 900, "simple"); await page.click('[aria-label="Chats"]'); await page.locator(".chats-drawer .chat-open").first().click();
  assert.equal(await page.locator(".chats-drawer").count(), 0);
  await page.evaluate(() => SWARM.openCmdk(true, "old words")); await page.keyboard.type("new");
  assert.equal(await page.inputValue("#cmdkInput"), "new"); await page.keyboard.press("Escape");
});

test("the import question keeps the keyboard when it asks a second time", { skip }, async () => {
  await at(1440, 900, "advanced", "backup");
  const [f] = await Promise.all([page.waitForEvent("filechooser"), page.locator('[data-action="import-workspace-click"]').first().click()]);
  await f.setFiles({ name: "b.json", mimeType: "application/json", buffer: Buffer.from(await page.evaluate(() => SWARM.exportWorkspace(false))) });
  await page.click('.data-ask [value="sure"]');
  assert.equal(await page.evaluate(() => document.activeElement.value), "back", "the safe answer has the focus");
  await page.keyboard.press("Enter"); assert.equal(await page.evaluate(() => document.activeElement.value), "merge");
  await page.keyboard.press("Escape");
});

test("nothing threw in the page", { skip }, () => assert.deepEqual(errors, []));
