/*
 * How a run reaches a finished result: answers that were cut off go on, models
 * without tool calling still lead a swarm, files are run before they count as
 * done, and what the final check finds is put right.
 */
import { test, before, after, beforeEach } from "node:test";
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

/* The model: reply(body, n) says what the nth call answers.
   { text, call: {name, args}, finish, breaks, status, error, wait } */
let calls = [], reply = () => ({ text: "An answer." });
const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/models") { res.writeHead(200, { "content-type": "application/json" }); return res.end('{"data":[{"id":"t"}]}'); }
  if (u.pathname === "/chat/completions") {
    let s = ""; req.on("data", (c) => (s += c)); return req.on("end", async () => {
      const b = JSON.parse(s); calls.push(b); const r = await reply(b, calls.length); if (r.wait) await r.wait;
      if (r.status) { res.writeHead(r.status, { "content-type": "application/json", ...r.headers }); return res.end(JSON.stringify({ error: { message: r.error } })); }
      const list = r.call ? [].concat(r.call) : null, fin = r.finish || (list ? "tool_calls" : "stop"), usage = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 };
      const tool_calls = list?.map((c, i) => ({ index: i, id: "c" + calls.length + "_" + i, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args || {}) } }));
      if (!b.stream) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: r.text ?? null, tool_calls }, finish_reason: fin }], usage })); }
      const ev = (delta, finish_reason = null) => res.write("data: " + JSON.stringify({ choices: [{ delta, finish_reason }], ...(finish_reason ? { usage } : {}) }) + "\n\n");
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const p of String(r.text || "").match(/[\s\S]{1,80}/g) || []) ev({ content: p });
      if (r.breaks) return setTimeout(() => res.destroy(), 60);
      if (tool_calls) ev({ tool_calls }); ev({}, fin); res.end("data: [DONE]\n\n");
    });
  }
  const f = path.join(app, u.pathname === "/" ? "swarm-os.html" : path.normalize(u.pathname)), ok = fs.existsSync(f) && !fs.statSync(f).isDirectory();
  res.writeHead(ok ? 200 : 404, { "content-type": TYPES[path.extname(f)] || "application/octet-stream" }); res.end(ok ? fs.readFileSync(f) : "");
});

let browser, page, base, skip = CHROME ? false : "no Chromium found (set CHROME_PATH)";
const errors = [];
const DEFAULTS = { requireDoD: true, autoVerifyDoD: true, testArtifacts: true, autoContinue: true, dodFixRounds: 1, toolMode: "auto" };
before(async () => {
  if (skip) return;
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); base = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await ctx.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
  page = await ctx.newPage();
  page.on("pageerror", (e) => { if (!/start(Game)? is not defined/.test(String(e))) errors.push(String(e)); });
  await page.goto(base + "/"); await page.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
  await page.evaluate((url) => {
    const S = SWARM.state; S.keys = { custom: "k" }; S.layout = "simple";
    Object.assign(S.settings, { customBase: url, setupDone: true, freeMode: false, freeAutoSetup: false, memoryExtract: false, followUps: false, critiqueRevise: false, jevRoster: false, fallbackChain: false });
    for (const k of ["orchestratorModel", "defaultAgentModel", "judgeModel", "verifierModel"]) S.settings[k] = "custom:t";
    window.last = () => SWARM.currentSession().messages.at(-1);
  }, base);
});
after(async () => { await browser?.close(); server.closeAllConnections(); server.close(); });
beforeEach(async () => { if (skip) return; calls = []; await page.evaluate((d) => { const S = SWARM.state; Object.assign(S.settings, d); SWARM.TOOLS_OFF?.clear(); S.artifacts.length = 0; SWARM.doAction("new-session"); }, DEFAULTS); });
const run = (text) => page.evaluate(async (t) => { await SWARM.runOrchestrator(t); const m = last(); return { content: m.content, fixes: m.fixes, dod: m.dod, report: m.dodReport, files: SWARM.state.artifacts.map((a) => ({ name: a.name, version: a.version, content: a.content, check: a.check })) }; }, text);
const set = (o) => page.evaluate((o) => { Object.assign(SWARM.state.settings, o); }, o);
const sys = (b) => String(b.messages[0].content), isCheck = (b) => /You are a verifier/.test(sys(b)), toolsSoFar = (b) => b.messages.filter((m) => m.role === "tool").length, isFix = (b) => b.messages.some((m) => /AN INDEPENDENT CHECK/.test(String(m.content)));
const marks = (...st) => ({ text: JSON.stringify({ results: st.map((status, i) => ({ index: i + 1, status, evidence: "seen", note: status === "met" ? "" : "missing" })), summary: "Checked." }) });
const done = (...c) => ({ call: { name: "define_done", args: { objective: "The thing works", criteria: c.map((text) => ({ text, how_verified: "Look at it" })) } } });
const PAGE = (body, script = "") => "<!doctype html>\n<html><head><meta charset=\"utf-8\"><title>T</title></head><body>" + body + (script ? "<script>" + script + "</script>" : "") + "</body></html>";

test("an answer that was cut off at its limit, or by a broken connection, is written to the end", { skip }, async () => {
  await set({ requireDoD: false });
  reply = (b, n) => n === 1 ? { text: "```html title=\"a.html\"\n<!doctype html>\n<html><body>\n<h1>On", finish: "length" } : { text: "```html\n<h1>One</h1>\n</body></html>\n```\nDone." };
  let r = await run("make a page");
  assert.equal(calls.length, 2); assert.equal(r.files[0].name, "a.html"); assert.match(r.files[0].content, /<body>\n<h1>One<\/h1>\n<\/body><\/html>$/); assert.match(r.content, /Done\.$/);
  calls = []; reply = (b, n) => n === 1 ? { text: "word ".repeat(80), breaks: true } : { text: "and the end." };
  r = await run("write a lot"); assert.equal(calls.length, 2); assert.match(r.content, /^(word ){80}and the end\.$/);
  assert.equal(calls[1].messages.at(-2).role, "assistant", "the second call carries what was there already");
});

test("a model without tool calling of its own leads a swarm through written calls", { skip }, async () => {
  await set({ requireDoD: false });
  reply = (b) => b.tools ? { status: 400, error: "this model does not support tools" } : !/HOW TO USE TOOLS/.test(JSON.stringify(b.messages)) ? { text: "old pond, a frog leaps" } : b.messages.some((m) => /<tool_result name=/.test(String(m.content))) ? { text: "The coder is back." } : { text: "I will ask a coder.\n<tool_call>\n{\"name\":\"spawn_agent\",\"arguments\":{\"role\":\"coder\",\"task\":\"Write a haiku\"}}\n</tool_call>" };
  const r = await run("use an agent"); const n = await page.evaluate(() => SWARM.currentSwarm().agents.length);
  assert.equal(n, 1); assert.equal(r.content, "The coder is back."); assert.doesNotMatch(await page.locator("#messages").innerText(), /tool_call/);
});

test("a page is really run: errors, blank pages and endless loops are found, and the app keeps going", { skip }, async () => {
  const check = (content, opt = {}) => page.evaluate(async ([content, opt]) => {
    const a = await SWARM.addArtifact({ name: "p.html", language: "html", content, sessionId: SWARM.state.currentSessionId }), p = SWARM.artifactCheck(a, opt);
    await new Promise((r) => setTimeout(r, 60)); const f = document.querySelector(".probe-frame"), seen = f ? [getComputedStyle(f).visibility, getComputedStyle(f).opacity, f.getBoundingClientRect().left] : null, tall = document.documentElement.scrollHeight <= innerHeight + 1;
    const c = await p; return { ...c, seen, tall, left: document.querySelectorAll(".probe-frame").length };
  }, [content, opt]);
  let c = await check(PAGE("<h1>Hello</h1><button>Go</button>"));
  assert.deepEqual([c.ok, c.ran, c.errors], [true, true, []]); assert.ok(c.seen, "the page runs in a frame"); assert.ok(c.seen[0] === "hidden" || c.seen[1] === "0" || c.seen[2] < -300, "nobody sees that frame: " + c.seen); assert.ok(c.tall, "the window does not grow"); assert.equal(c.left, 0); assert.match(c.text, /Hello/); assert.deepEqual(c.buttons, ["Go"]);
  c = await check(PAGE("<h1>Hi</h1>", "startGame();")); assert.equal(c.ok, false); assert.match(c.errors[0], /startGame is not defined \(line 2\)/, "the line is the one in the file");
  c = await check(PAGE("")); assert.match(c.errors[0], /blank/); c = await check(PAGE("<canvas></canvas>")); assert.match(c.errors[0], /blank/);
  for (const art of [PAGE("<div style=\"width:80px;height:80px;background:teal\"></div>"), PAGE("<canvas id=c></canvas>", "c.getContext('webgl').clearColor(1,0,0,1)"), PAGE("<canvas id=c></canvas>", "c.getContext('2d').fillRect(0,0,9,9)"), PAGE("<p>x</p>", "console.error('Warning: a key is missing')")]) { c = await check(art); assert.deepEqual(c.errors, [], art); }
  c = await check(PAGE("<b id=n>0</b><button onclick=\"n.textContent=+n.textContent+1\">Add</button>"), { script: "document.querySelector('button').click(); if (n.textContent !== '1') throw new Error('no count'); return n.textContent" }); assert.equal(c.ok, true, JSON.stringify(c.errors)); assert.equal(c.script.passed, true); assert.equal(String(c.script.result), "1");
  c = await check(PAGE("<b>x</b>"), { script: "throw new Error('the score stayed 0')" }); assert.match(c.errors[0], /the score stayed 0/);
  c = await check(PAGE("<div style=\"width:900px\">wide</div>")); assert.equal(c.ok, true); assert.match(c.warnings[0], /too wide/);
});

test("a broken page goes back once, comes back repaired, and the chat says so", { skip }, async () => {
  const bad = PAGE("<h1>Game</h1>", "start();"), good = PAGE("<h1>Game</h1>", "function start(){} start();");
  let checks = 0;
  reply = (b) => isCheck(b) ? marks(checks++ ? "met" : "partial", "met") : !toolsSoFar(b) ? done("It starts", "It has a title") : isFix(b) ? (b.messages.at(-1).role === "tool" ? { text: "It starts now." } : { call: { name: "edit_artifact", args: { name: "game.html", edits: [{ find: "start();", replace: "function start(){} start();" }] } } }) : { text: "Here it is.\n```html title=\"game.html\"\n" + bad + "\n```" };
  const r = await run("make a game");
  assert.equal(r.content, "It starts now."); assert.deepEqual([r.fixes.length, r.fixes[0].result], [1, "fixed"]); assert.match(r.fixes[0].open.join("\n"), /start is not defined/);
  assert.equal(r.files[0].version, 2); assert.equal(r.files[0].content, good); assert.equal(r.files[0].check.ok, true); assert.equal(r.report.met, 2);
  const look = calls.find(isCheck).messages.at(-1).content; assert.match(look, /FILES SAVED IN THIS RUN/); assert.match(look, /start is not defined/, "the checker reads what happened when the page ran");
  const shown = await page.locator("#messages .msg.assistant").last().innerText(); assert.match(shown, /Put right after the check: 2 points/); assert.match(shown, /game\.html · v2/);
  assert.equal(await page.locator("#messages .art-check.ok").count(), 1);
});

test("a second try that is worse is dropped, and no try is made when it is switched off", { skip }, async () => {
  let n = 0; reply = (b) => isCheck(b) ? (n++ ? marks("unmet", "unmet") : marks("met", "unmet")) : !toolsSoFar(b) ? done("A", "B") : { text: isFix(b) ? "Worse." : "Better." };
  let r = await run("do two things"); assert.equal(r.content, "Better."); assert.equal(r.fixes[0].result, "no better"); assert.equal(r.report.met, 1);
  await set({ dodFixRounds: 0 }); n = 0; r = await run("do two things"); assert.equal(r.content, "Better."); assert.equal(r.fixes, undefined);
});

test("a simple question costs one answer and one check", { skip }, async () => {
  reply = (b) => b.stream ? { text: "Canberra." } : { text: JSON.stringify({ objective: "Name the capital", criteria: [{ text: "Names the capital", how_verified: "Read it", status: "met", evidence: "Canberra" }], summary: "Right." }) };
  const r = await run("Capital of Australia?"); assert.equal(calls.length, 2); assert.equal(r.report.met, 1);
});

test("the next question knows the agents and files of the last one, and can read their work back", { skip }, async () => {
  await set({ requireDoD: false });
  reply = (b) => b.tools?.some((t) => t.function.name === "spawn_agent") ? (toolsSoFar(b) ? { text: "Done by the coder." } : { call: { name: "spawn_agent", args: { role: "coder", name: "Ada", task: "Write the parser" } } }) : { text: "PARSER: " + "x".repeat(300) + " the secret is 42" };
  await run("write a parser"); calls = [];
  reply = (b) => toolsSoFar(b) ? { text: "It is 42." } : { call: { name: "recall_run", args: { agent: "Ada", find: "secret" } } };
  const r = await run("what was the secret?"); assert.equal(r.content, "It is 42.");
  assert.match(calls[0].messages.find((m) => m.role === "assistant").content, /Run record[\s\S]*Ada: Write the parser/); assert.match(calls[1].messages.at(-1).content, /the secret is 42/);
  assert.doesNotMatch(await page.locator("#messages").innerText(), /Run record/, "the record is for the model, not for the reader");
});

test("the same brief twice runs once, and a criterion nobody owns is named", { skip }, async () => {
  const A = { role: "coder", task: "Write the parser", done_criteria: ["1"] };
  reply = (b) => isCheck(b) ? marks("met", "met") : !b.tools?.some((t) => t.function.name === "spawn_swarm") ? { text: "parser done" } : !toolsSoFar(b) ? done("The parser reads dates", "Exports work in Excel") : toolsSoFar(b) === 1 ? { call: { name: "spawn_swarm", args: { agents: [A, { ...A }, { role: "writer", task: "Write the manual", done_criteria: ["1"] }] } } } : { text: "All done." };
  await run("build it"); const back = calls.flatMap((b) => b.messages).filter((m) => m.role === "tool").map((m) => m.content).find((x) => /merged_duplicates/.test(x));
  assert.ok(back, "the orchestrator hears about it"); assert.match(back, /ran once/); assert.match(back, /criteria_nobody_owns[\s\S]{0,40}Exports work in Excel/);
  assert.equal(await page.evaluate(() => SWARM.currentSwarm().agents.length), 2);
});

test("the strip shows each agent and what it is doing, on a phone too", { skip }, async () => {
  await set({ requireDoD: false }); await page.setViewportSize({ width: 390, height: 844 });
  let go; const wait = new Promise((r) => (go = r));
  reply = async (b) => b.tools?.some((t) => t.function.name === "spawn_swarm") ? (toolsSoFar(b) ? { text: "Done." } : { call: { name: "spawn_swarm", args: { agents: [{ role: "coder", name: "Ada", task: "Write the parser" }, { role: "writer", name: "Ben", task: "Write the manual" }] } } }) : (await wait, { text: "ok" });
  const p = page.evaluate(() => SWARM.runOrchestrator("two agents")); await page.waitForFunction(() => SWARM.currentSwarm()?.agents.length === 2);
  await page.click("button.strip-head"); const t = await page.locator(".strip-list").innerText(); assert.match(t, /Ada/); assert.match(t, /Ben/); assert.match(t, /Waiting for the first words/);
  const box = await page.evaluate(() => { const s = document.querySelector(".working-strip").getBoundingClientRect(), i = document.querySelector(".simple-input").getBoundingClientRect(); return { in: s.left >= 0 && s.right <= innerWidth, apart: s.bottom <= i.top + 1, wide: document.documentElement.scrollWidth <= innerWidth, box: Math.round(i.height) }; });
  assert.deepEqual([box.in, box.apart, box.wide], [true, true, true]); assert.ok(box.box <= 110, "an empty box is one line and its buttons, not " + box.box);
  go(); await p; await page.waitForFunction(() => /2\/2 agents/.test(document.querySelector(".working-strip")?.innerText || "")); assert.match(await page.locator(".strip-list").innerText(), /Done/);
  await page.click(".strip-head"); assert.equal(await page.locator(".strip-list").count(), 0); await page.setViewportSize({ width: 1280, height: 860 });
});

test("a repair that is judged worse is dropped with its files, not only its words", { skip }, async () => {
  await set({ dodFixRounds: 1 }); let checks = 0;
  reply = (b) => isCheck(b) ? (++checks === 1 ? marks("met", "unmet") : marks("unmet", "unmet"))
    : isFix(b) ? { text: "Worse.\n```html title=\"a.html\"\n" + PAGE("<h1>Worse</h1>") + "\n```\n```html title=\"extra.html\"\n" + PAGE("<h1>Extra</h1>") + "\n```" }
    : !toolsSoFar(b) ? done("It has a heading", "It has a footer") : { text: "First.\n```html title=\"a.html\"\n" + PAGE("<h1>First</h1>") + "\n```" };
  const r = await run("make a page"); assert.equal(r.fixes[0].result, "no better"); assert.match(r.content, /^First\./);
  const now = r.files.find((f) => f.name === "a.html"); assert.match(now.content, /<h1>First/); assert.equal(now.version, 3, "the dropped version stays in the history"); assert.equal(now.check.ok && now.check.version, 3);
  assert.deepEqual(await page.evaluate(() => last().artifactIds.map((id) => { const a = SWARM.state.artifacts.find((x) => x.id === id); return a.name + " v" + a.version; })), ["a.html v3"]);
});

test("what you add while it works reaches the swarm before its next step, and stays in the chat", { skip }, async () => {
  await set({ requireDoD: false }); let go; const wait = new Promise((r) => (go = r));
  const user = (b) => b.messages.filter((m) => m.role === "user").map((m) => m.content).join("\n"), lead = (b) => b.tools?.some((t) => t.function.name === "spawn_swarm");
  reply = async (b) => lead(b) ? (toolsSoFar(b) ? { text: "Done." } : { call: { name: "spawn_swarm", args: { agents: [{ role: "coder", name: "Ada", task: "Write the parser" }] } } }) : /in Python/.test(user(b)) ? { text: "python parser" } : (await wait, { text: "js parser" });
  const p = page.evaluate(() => SWARM.runOrchestrator("write a parser")); await page.waitForFunction(() => SWARM.currentSwarm()?.agents[0]?.status === "running");
  await page.fill("#chatInput", "Write it in Python instead"); await page.press("#chatInput", "Enter");
  await page.click('[data-action="chat-qtell"]'); assert.equal(await page.locator(".chat-att.queued").count(), 0); assert.match(await page.innerText(".added"), /You added, it reads this before its next step\s+Write it in Python instead/);
  go(); await p; assert.equal(await page.innerText(".msg.assistant:last-of-type .added"), (await page.innerText(".msg.assistant:last-of-type .added")).replace(/, it reads.*/, ""));
  assert.match(user(calls.filter(lead).at(-1)), /THE USER ADDED THIS WHILE YOU WORKED[\s\S]*in Python/); assert.equal(await page.evaluate(() => SWARM.currentSwarm().agents[0].output), "python parser");
  const seen = calls.length; reply = () => ({ text: "Sure." }); await run("and now tests", { fresh: false }); assert.match(user(calls[seen]), /write a parser\s+Write it in Python instead/, "the next question knows it was said");
});

test("what you add too late is sent as a message of its own, never lost", { skip }, async () => {
  let go; const wait = new Promise((r) => (go = r)); reply = async (b) => isCheck(b) ? (await wait, marks("met")) : { text: "Done." };
  await set({ dodFixRounds: 0 }); reply = ((was) => async (b) => !isCheck(b) && b.tools && !toolsSoFar(b) && /write it/.test(JSON.stringify(b.messages.at(-1))) ? done("It is written") : was(b))(reply);
  const p = page.evaluate(() => SWARM.runOrchestrator("write it")); await page.waitForFunction(() => SWARM.currentSession().messages.at(-1).content === "Done.");
  while (!calls.some(isCheck)) await new Promise((r) => setTimeout(r, 30));
  await page.fill("#chatInput", "Also add a title"); await page.press("#chatInput", "Enter"); await page.click('[data-action="chat-qtell"]'); go(); await p;
  await page.waitForFunction(() => !SWARM.RUN.active && SWARM.currentSession().messages.length === 4, null, { timeout: 8000 });
  assert.deepEqual(await page.evaluate(() => SWARM.currentSession().messages.map((m) => [m.role, m.role === "user" ? m.content : !!m.added])), [["user", "write it"], ["assistant", false], ["user", "Also add a title"], ["assistant", false]]);
});

test("a button pressed while the page is being redrawn still works", { skip }, async () => {
  await set({ requireDoD: false }); let go; const wait = new Promise((r) => (go = r)); reply = async () => (await wait, { text: "late" });
  const p = page.evaluate(() => { window.redraw = setInterval(() => SWARM.render(), 40); return SWARM.runOrchestrator("slow"); });
  await page.waitForSelector('[data-action="stop"]:visible'); const r = await page.evaluate(() => { const b = [...document.querySelectorAll('[data-action="stop"]')].map((x) => x.getBoundingClientRect()).find((x) => x.width); return { x: b.x, y: b.y, width: b.width, height: b.height }; });
  await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2); await page.mouse.down(); await page.waitForTimeout(250); await page.mouse.up();
  await page.waitForFunction(() => !SWARM.RUN.active, null, { timeout: 4000 }); go(); await p; await page.evaluate(() => clearInterval(window.redraw));
});

test("a service that says too many requests gets fewer at once, and every agent still finishes", { skip }, async () => {
  await set({ requireDoD: false, concurrency: 6 }); let live = 0, peak = 0, later = 0, refused = 0;
  reply = async (b) => {
    if (b.tools?.some((t) => t.function.name === "spawn_swarm")) return toolsSoFar(b) ? { text: "Done." } : { call: { name: "spawn_swarm", args: { agents: [1, 2, 3, 4, 5, 6].map((n) => ({ role: "writer", name: "W" + n, task: "Write part " + n })) } } };
    live++; if (refused) later = Math.max(later, live); else peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 120)); live--;
    return peak >= 6 && !refused++ ? { status: 429, error: "Rate limit reached. Please try again in 0.4s" } : { text: "ok" };
  };
  await run("six parts"); const r = await page.evaluate(() => ({ done: SWARM.currentSwarm().agents.filter((a) => a.status === "done").length, all: SWARM.currentSwarm().agents.length, active: SWARM.PACE.get("custom:t").active }));
  assert.deepEqual(r, { done: 6, all: 6, active: 0 }); assert.equal(peak, 6); assert.ok(calls.length <= 10, "calls: " + calls.length);
});

test("a finished run can be watched again, moment by moment", { skip }, async () => {
  await page.evaluate(() => {
    const S = SWARM.state, t = Date.now() - 1e6, at = (s) => new Date(t + s * 1000).toISOString(), sw = SWARM.newSwarm("Build it", S.currentSessionId);
    Object.assign(sw, { status: "complete", created: at(0), agents: [
      { id: "ra", role: "researcher", name: "Ada", task: "Find out", status: "done", started: at(0), finished: at(10), output: "facts", tokens: 500, cost: .01, toolCalls: [{ name: "web_search", ok: true, at: at(4) }] },
      { id: "rb", role: "coder", name: "Ben", task: "Build", status: "done", started: at(10), finished: at(60), output: "code", tokens: 900, cost: .02, toolCalls: [], needs: [{ name: "Ada", agentId: "ra" }] },
      { id: "rc", role: "critic", name: "Cy", task: "Judge", status: "failed", error: "It broke", started: at(10), finished: at(30), toolCalls: [] }] });
    S.layout = "advanced"; S.view = "board"; S.boardSwarmId = sw.id; S.boardMode = "kanban"; SWARM.render();
  });
  const lane = (id) => page.locator(`.board-col[data-lane="${id}"] .kb-card`).allInnerTexts().then((l) => l.map((x) => (/Ada|Ben|Cy/.exec(x) || [])[0]).join());
  assert.equal(await lane("done"), "Ada,Ben"); await page.click('[data-action="replay-open"]'); await page.click("#replayPlay");
  assert.equal(await page.getAttribute("#replayPlay", "aria-label"), "Play");
  const at = (v) => page.evaluate((v) => { const s = document.querySelector("#replayAt"); s.value = v; s.dispatchEvent(new Event("input", { bubbles: true })); window.held ||= s; return window.held === document.querySelector("#replayAt"); }, v);
  assert.equal(await at(80), true); assert.deepEqual([await lane("working"), await lane("done")], ["Ada", ""]); assert.match(await page.innerText("#replayWhat"), /Ada used web_search/);
  assert.equal(await at(300), true, "the slider in your hand is never replaced"); assert.deepEqual([await lane("working"), await lane("done"), await lane("stopped")], ["Ben,Cy", "Ada", ""]); assert.match(await page.innerText("#replayTime"), /18s of 1m 00s/);
  await page.click('[data-action="replay-step"][data-dir="1"]'); assert.match(await page.innerText("#replayWhat"), /Cy failed/); assert.equal(await lane("stopped"), "Cy");
  await page.click('[data-action="board-show"][data-m="nodes"]'); const g = await page.evaluate(() => ({ nodes: document.querySelectorAll("#boardBody .board-node").length, needs: document.querySelectorAll("#boardBody .nb-edge.needs").length })); assert.deepEqual(g, { nodes: 4, needs: 1 });
  await page.click('[data-action="board-show"][data-m="kanban"]'); await page.click("#replayPlay"); await page.waitForFunction(() => document.querySelector("#replayPlay").getAttribute("aria-label") === "Play" && document.querySelector("#replayAt").value === "1000", null, { timeout: 12000 }); assert.equal(await lane("done"), "Ada,Ben");
  await page.click('[data-action="replay-close"]'); assert.equal(await page.locator("#replayBar").count(), 0); assert.equal(await page.evaluate(() => SWARM.boardSwarm().agents[0].tokens), 500, "the run itself is untouched");
  await page.evaluate(() => { SWARM.state.layout = "simple"; SWARM.state.boardSwarmId = null; SWARM.render(); });
});

test("none of this raised an error in the page", { skip }, () => { assert.deepEqual(errors, []); });
