/*
 * Where the pieces meet, in a real Chromium and without a bridge: one run has
 * one budget and one Stop, a kept message shows every change, and a long chat
 * is laid out only where you look.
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
const server = http.createServer((req, res) => { if (req.url !== "/") { res.writeHead(404); return res.end(); } res.writeHead(200, { "content-type": "text/html" }); res.end(fs.readFileSync(html)); });
let browser, ctx, page;
const errors = [];
before(async () => {
  if (skip) return;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
  page = await open();
});
async function open(p) {
  if (!p) { p = await ctx.newPage(); p.on("pageerror", (e) => errors.push(String(e))); p.on("dialog", (d) => d.accept().catch(() => {})); }
  await p.goto("http://127.0.0.1:" + server.address().port + "/");
  await p.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
  await p.evaluate(() => {
    const S = SWARM, st = S.state;
    window.sl = (ms) => new Promise((r) => setTimeout(r, ms));
    window.until = async (f, ms = 8000) => { for (const t = Date.now(); Date.now() - t < ms; await sl(20)) { const v = f(); if (v) return v; } throw new Error("timed out: " + f); };
    window.txt = (t, cost = 0) => new Response(JSON.stringify({ choices: [{ message: { content: t } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost } }), { headers: { "content-type": "application/json" } });
    window.isAgent = (b) => /dispatched by an orchestrator/.test(b?.messages?.[0]?.content || "");
    window.reqs = []; window.H = () => txt("ok");
    const real = window.fetch;
    window.fetch = async (u, i = {}) => {
      u = String(u?.url || u); if (!/chat\/completions/.test(u)) return real(u, i);
      const r = { u, b: JSON.parse(i.body) }; reqs.push(r);
      return new Promise((res, rej) => { const ab = () => { r.aborted = true; rej(new DOMException("Aborted", "AbortError")); }; if (i.signal?.aborted) return ab(); i.signal?.addEventListener("abort", ab); Promise.resolve(H(u, r.b)).then(res, rej); });
    };
    window.auto = (id) => { const n = (id, type, cfg) => ({ id, type, x: 0, y: 0, cfg }), au = { id, name: id, enabled: false, runs: [], memo: {}, nodes: [n("t", "trigger", { mode: "manual" }), n("a", "agent", { role: "writer", prompt: "hello", model: "openrouter:o/m" })], edges: [{ from: "t", to: "a" }] }; S.automations().push(au); return au; };
    window.seed = (n) => {
      const at = new Date().toISOString(), body = (i) => ("Paragraph " + i + " with **bold** and `code` text to read. ").repeat(16) + "\n\n- one\n- two\n\n```js\n" + ("const v" + i + " = compute(" + i + "); // line\n").repeat(14) + "```\n\nDone.";
      const s = { id: "sess_" + Math.random().toString(36).slice(2), title: "Seed " + n, created: at, updated: at, temporary: true, messages: Array.from({ length: n }, (_, i) => ({ id: "m" + i + "_" + n, role: i % 2 ? "assistant" : "user", content: body(i), created: at, model: "x" })) };
      st.sessions = [s]; st.currentSessionId = s.id; st.view = "orchestrator"; S.render(); return s;
    };
  });
  return p;
}
const setup = (p) => p.evaluate(() => {
  const st = SWARM.state; st.keys.openrouter = "k"; reqs.length = 0; H = () => txt("ok"); SWARM.ROUTE_H.spend = {}; SWARM.ROUTE_H.assumed = {};
  Object.assign(st.settings, { freeMode: false, freeAutoSetup: false, stream: false, fallbackChain: false, cacheResponses: false, routeStrategy: "fixed", jevGating: false, autoResume: false, requireDoD: false, autoVerifyDoD: false, followUps: false, memoryExtract: false, dreamEnabled: false, critiqueRevise: false, approveTools: false, stopOnBudget: true, budgetUsd: 100, routeDayBudget: 0, routeBudgetAction: "stop", orchestratorModel: "openrouter:o/m", defaultAgentModel: "openrouter:o/m" });
  if (!SWARM.RUN.active) SWARM.RUN.abort = null;
});
after(async () => { await browser?.close(); server.closeAllConnections(); server.close(); });
const T = (name, fn) => test(name, { skip, timeout: 60000 }, async (t) => {
  await setup(page);
  await fn(t);
});

/* ------------------------------------------------------- kept messages */
T("a kept message shows every change: cost, cached tokens, tool results, review, files, rating, attachments, an interrupted run", async () => {
  const r = await page.evaluate(() => {
    const S = SWARM, st = S.state, s = seed(4), u = s.messages[2], a = s.messages[3], out = {}, at = a.created;
    const sw = { id: "sw_key", sessionId: s.id, objective: "o", status: "complete", created: at, metrics: { tokens: 100, cost: 1 }, agents: [{ id: "a1", role: "coder", status: "done", ref: "x:y", task: "t" }], toolLog: [{ name: "spawn_agent", ok: true, summary: "first", ms: 5 }], blackboard: [] };
    st.swarms = [sw]; a.swarmId = sw.id; st.artifacts = [{ id: "ar_key", name: "one.txt", version: 1, content: "x", created: at }];
    const node = (m) => document.querySelector(`[data-mid="${m.id}"]`);
    const see = (key, m, change) => { S.render(); const had = node(m).outerHTML; change(); S.render(); out[key] = node(m).outerHTML !== had; };
    see("known cost", a, () => { sw.metrics.cost = 2; });
    see("unknown cost", a, () => { sw.metrics.unknownCalls = 1; sw.metrics.unknownTokens = 40; }); out.says = /cost unknown \(40 tokens\)/.test(node(a).textContent);
    see("unknown tokens", a, () => { sw.metrics.unknownTokens = 5000; });
    see("cached tokens", a, () => { sw.metrics.cachedTokens = 60; });
    see("tool result", a, () => { sw.toolLog[0].summary = "second"; });
    see("tool failed", a, () => { sw.toolLog[0].ok = false; });
    see("interrupted", a, () => { a.interrupted = true; }); out.resume = !!node(a).querySelector('[data-action="run-resume"]');
    see("agents finished", a, () => { sw.agents[0].status = "interrupted"; });
    see("dismissed", a, () => { a.interrupted = false; }); out.gone = !node(a).querySelector(".run-interrupted");
    see("review", a, () => { a.audit = { defects: [{ severity: "low", issue: "i" }] }; });
    see("review text", a, () => { a.audit.defects[0].issue = "j"; });
    see("definition of done", a, () => { a.dod = { objective: "o", criteria: [{ text: "c", how_verified: "h", status: "pending" }] }; });
    see("criterion met", a, () => { a.dod.criteria[0].status = "met"; });
    see("file", a, () => { a.artifactIds = ["ar_key"]; });
    see("file version", a, () => { st.artifacts[0].version = 2; });
    see("rating", a, () => { a.rating = -1; });
    see("follow-ups", a, () => { a.followUps = ["next?"]; });
    see("attachment", u, () => { u.attachments = [{ name: "f.png" }]; });
    see("attachment name", u, () => { u.attachments[0].name = "g.png"; });
    st.swarms = []; st.artifacts = []; return out;
  });
  assert.deepEqual(Object.entries(r).filter(([, v]) => v !== true), []);
});

/* -------------------------------------------------------------- reload */
T("a reload keeps the question, the partial answer, the agents and the cost even when the browser drops the last database writes", async () => {
  const p = await open(); await setup(p);
  await p.evaluate(async () => {
    await SWARM.saveSettings(); await SWARM.doAction("new-session"); await sl(300);
    SWARM.DB._tx = () => new Promise(() => {});                    // from here nothing reaches the disk, as when a page dies in mid-write
    const call = (id, args) => ({ id, type: "function", function: { name: "spawn_agent", arguments: JSON.stringify(args) } }); let n = 0;
    H = (u, b) => isAgent(b) ? txt("AGENT RESULT", 0.5) : n++ ? new Promise(() => {}) : new Response(JSON.stringify({ choices: [{ message: { content: "", tool_calls: [call("c1", { role: "coder", task: "T" })] } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0.01 } }), { headers: { "content-type": "application/json" } });
    SWARM.runOrchestrator("MY QUESTION"); const sw = SWARM.state.swarms[0]; await until(() => sw.agents[0]?.status === "done");
    SWARM.state.sessions[0].messages.at(-1).content = "PARTIAL ANSWER";
  });
  await p.goto("about:blank"); await open(p);
  const got = await p.evaluate(async () => { const st = SWARM.state, s = st.sessions[0], sw = st.swarms[0]; await sl(300); const kept = (await SWARM.DB.get("sessions", s.id)), sk = await SWARM.DB.get("swarms", sw.id); return { said: s.messages.map((m) => m.content), cut: s.messages.at(-1).interrupted, agents: sw.agents.map((a) => a.output), cost: sw.metrics.cost, status: sw.status, stored: [kept.messages.length, sk.agents.length], left: localStorage.getItem("swarmos.lastWords") }; });
  assert.deepEqual(got, { said: ["MY QUESTION", "PARTIAL ANSWER"], cut: true, agents: ["AGENT RESULT"], cost: 0.51, status: "interrupted", stored: [2, 1], left: null });
  await p.close();
});

/* ----------------------------------------------- one run, one context */
T("an automation's call is its own from the start: a chat Stop never reaches it, nothing is sent twice, the day counts it once", async () => {
  const r = await page.evaluate(async () => {
    const S = SWARM, st = S.state, o = {}, day = () => Object.values(S.ROUTE_H.spend).at(-1) || 0, usage = () => S.usageDaily().reduce((n, x) => n + x.calls, 0);
    H = async (u, b) => { if (isAgent(b)) { await sl(500); return txt("auto done", 0.25); } await sl(5000); return txt("chat"); };
    const calls = usage(), au = auto("j_stop"), chat = S.runOrchestrator("chat"); await sl(50); const mine = S.RUN.metrics, p = S.runAutomation(au); await until(() => reqs.some((q) => isAgent(q.b))); await sl(50);
    S.stopRun(); await chat; const run = await p;
    const sent = reqs.filter((q) => isAgent(q.b));
    return { status: run.status, cost: run.cost, sent: sent.length, aborted: !!sent[0].aborted, chat: [mine.calls, mine.cost], day: day(), usage: usage() - calls };
  });
  assert.deepEqual(r, { status: "done", cost: 0.25, sent: 1, aborted: false, chat: [0, 0], day: 0.25, usage: 1 });
});
T("switch to free models: a finished chat over its limit does not move an automation, and an automation over its own does not move the chat", async () => {
  const r = await page.evaluate(async () => {
    const S = SWARM, st = S.state, o = {}, call = (opt) => S.callModel([{ role: "user", content: "hi" }], { ref: "openrouter:o/m", ...opt });
    Object.assign(st.settings, { routeBudgetAction: "free", budgetUsd: 1 }); st.keys.groq = "k"; H = () => txt("ok", 0.1);
    S.RUN.metrics.cost = 5; const au = auto("j_free"), run = await S.runAutomation(au); o.auto = [run.status, new URL(reqs.at(-1).u).host, run.cost];
    reqs.length = 0; await call(); o.chat = new URL(reqs[0].u).host;
    S.RUN.metrics.cost = 0; const own = { metrics: { ...S.emptyMetrics(), cost: 5 }, abort: new AbortController() };
    reqs.length = 0; await call({ run: own }); await call(); o.other = reqs.map((q) => new URL(q.u).host);
    // Stopping: each run is held to its own ceiling, and both to the day's.
    st.settings.routeBudgetAction = "stop"; const said = (p) => p.then(() => "ok", (e) => e.message);
    own.metrics.cost = 5; o.own = await said(call({ run: own })); o.free = await said(call());
    Object.assign(st.settings, { stopOnBudget: false, routeDayBudget: 0.01 }); o.day = await said(call({ run: { metrics: S.emptyMetrics(), abort: new AbortController() } }));
    delete st.keys.groq; S.RUN.metrics = S.emptyMetrics(); return o;
  });
  assert.deepEqual(r.auto, ["done", "openrouter.ai", 0.1]); assert.notEqual(r.chat, "openrouter.ai"); assert.notEqual(r.other[0], "openrouter.ai"); assert.equal(r.other[1], "openrouter.ai");
  assert.match(r.own, /used all of this automation's limit/); assert.equal(r.free, "ok"); assert.match(r.day, /today's limit/);
});
T("an automation holds money and waits by itself; helpers are refused once the run's budget is used", async () => {
  const r = await page.evaluate(async () => {
    const S = SWARM, st = S.state, o = {}, ref = "openrouter:o/m", own = { metrics: S.emptyMetrics(), abort: new AbortController() }; st.settings.budgetUsd = 0.5;
    st.settings.priceOverrides = { [ref]: { in: 0, out: 300 } };
    let go; H = () => new Promise((r) => { go = () => r(txt("ok", 0.1)); }); const call = (run) => S.callModel([{ role: "user", content: "hi" }], { ref, run, maxTokens: 1000 }).then(() => "ok", (e) => e.message);
    const a = call(own); await until(() => go); o.held = [S.budgetHeld() > 0, S.budgetHeld(own) > 0, S.budgetHeld(S.RUN)]; const first = go;
    o.second = await call(own); go = null; const c = call(); await until(() => go); go(); first(); o.both = [await a, await c]; o.after = S.budgetHeld(); st.settings.priceOverrides = {};
    let n = 0; H = () => n++ ? txt("ok") : new Response("{}", { status: 503, headers: { "retry-after": "0.4" } }); const w = call(own); await until(() => own.waiting); o.wait = [own.waiting.provider, S.RUN.waiting]; await w; o.clear = own.waiting;
    S.RUN.metrics.cost = 9; const sw = { id: "sw_h", objective: "o", agents: [], blackboard: [], toolLog: [], status: "running" }, me = { id: "a_h", role: "coder", status: "running", helperDepth: 0, helpersUsed: 0 }; sw.agents.push(me); st.settings.selfUnblock = true;
    o.helpers = (await S.unblockTool("spawn_helpers", { blocked_by: "x", helpers: [{ role: "coder", task: "t" }] }, { swarm: sw, agent: me, run: S.RUN })).error; S.RUN.metrics = S.emptyMetrics(); return o;
  });
  assert.deepEqual(r.held, [true, true, 0]); assert.match(r.second, /Calls already running may use the rest/); assert.deepEqual([r.both, r.after], [["ok", "ok"], 0]);
  assert.deepEqual(r.wait, ["OpenRouter", null]); assert.equal(r.clear, null); assert.match(r.helpers || "", /budget is used up/);
});

/* ----------------------------------------------------------- long chat */
for (const layout of ["simple", "advanced"]) T(`long chat (${layout}): old messages are laid out on sight, and the bottom, find and selection still work`, async () => {
  await page.evaluate((l) => { SWARM.state.layout = l; const s = seed(120); s.messages[20].content = "Before. ".repeat(60) + "NEEDLE one"; s.messages[61].content = "A NEEDLE two"; SWARM.render(); }, layout);
  await page.waitForTimeout(300);
  const r = await page.evaluate(async () => {
    const o = {}, m = document.querySelector("#messages"), sc = m.scrollHeight > m.clientHeight + 4 ? m : document.scrollingElement, nodes = [...m.querySelectorAll(":scope>.msg")];
    const seen = (el) => { const b = el.getBoundingClientRect(); return b.top < innerHeight && b.bottom > 0; }, low = () => sc.scrollHeight - sc.scrollTop - sc.clientHeight;
    o.skipped = !nodes[10].querySelector(".bubble").checkVisibility({ contentVisibilityAuto: true }); o.bottom = Math.abs(low()) < 3 && seen(nodes.at(-1));
    const F = SWARM.CHATX.find; F.open = true; SWARM.render(); F.q = "needle"; F.i = 0; o.found = SWARM.chatFindRun(0); await sl(200);
    const at = (i) => document.querySelectorAll("#messages>.msg")[i].querySelector(".bubble"), inView = (i) => { const w = document.createTreeWalker(at(i), NodeFilter.SHOW_TEXT); let n; while ((n = w.nextNode())) { const k = n.data.indexOf("NEEDLE"); if (k >= 0) { const g = document.createRange(); g.setStart(n, k); g.setEnd(n, k + 6); const b = g.getBoundingClientRect(); return b.height > 0 && b.top > 40 && b.bottom < innerHeight - 40; } } };
    o.first = inView(20); SWARM.chatFindRun(1); await sl(200); o.second = inView(61); F.open = false; F.q = ""; SWARM.render();
    const g = document.createRange(), now = document.querySelectorAll("#messages>.msg"); g.setStart(now[2].querySelector(".bubble"), 0); g.setEnd(now[7].querySelector(".bubble"), 0); const sel = getSelection(); sel.removeAllRanges(); sel.addRange(g); o.selected = /Paragraph 3/.test(sel.toString()) && /Paragraph 6/.test(sel.toString()); sel.removeAllRanges();
    SWARM.CHATX.top = 900; sc.scrollTo({ top: 900, behavior: "instant" }); await sl(100); SWARM.doAction("chat-jump"); await sl(300); o.jumped = Math.abs(low()) < 3;
    return o;
  });
  assert.deepEqual(r, { skipped: true, bottom: true, found: 2, first: true, second: true, selected: true, jumped: true });
});

test("nothing threw in the page", { skip }, () => assert.deepEqual(errors, []));
