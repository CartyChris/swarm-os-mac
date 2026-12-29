/*
 * Chat text goes only to services the person chose. A real Chromium, a local model
 * behind a stand-in bridge, and every address outside faked and written down.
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
const PUBLIC = /pollinations|ovh\.net|llm7|aihorde/;
const TOKEN = "token-token-token";

/* What a model says: enough to walk a run through agents, judge, verifier, review, follow-ups and memory. */
const jobs = { agents: /dispatched by an orchestrator/, judge: /strict independent judge/, verifier: /You are a verifier/, review: /adversarial reviewer/, followups: /might sensibly ask next/, memory: /extract durable memories/, dream: /dreaming between tasks/ };
const jobOf = (b) => Object.keys(jobs).find((k) => jobs[k].test(String(b.messages?.[0]?.content || ""))) || "main";
function model(b) {
  const job = jobOf(b), say = (c, x = {}) => ({ choices: [{ index: 0, message: { role: "assistant", content: c, ...x }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } });
  if (job === "main" && b.tools?.length && !b.messages.some((m) => m.role === "tool")) return say("", { tool_calls: [{ id: "c1", type: "function", function: { name: "spawn_swarm", arguments: JSON.stringify({ agents: [{ role: "coder", task: "Design a distributed cache with care" }, { role: "writer", task: "hi" }] }) } }] });
  return say({ judge: '{"accepted":true,"score":95,"summary":"s","reason":"r","defects":[]}', verifier: '{"results":[{"index":1,"status":"met","evidence":"e"},{"index":2,"status":"met","evidence":"e"},{"index":3,"status":"met","evidence":"e"},{"index":4,"status":"met","evidence":"e"},{"index":5,"status":"met","evidence":"e"},{"index":6,"status":"met","evidence":"e"},{"index":7,"status":"met","evidence":"e"}],"summary":"fine"}', review: '{"defects":[]}', followups: '["What next?","Why so?","How long?"]', memory: '{"memories":[{"text":"The user likes tea","kind":"preference"}]}', dream: '{"ideas":[{"title":"T","idea":"An idea","next_step":"Ask"}]}' }[job] || "LOCAL ANSWER with enough words in it to count as the finished work of an agent. ".repeat(4));
}

let asked = [], redirectTo = "", stray = [], broken = /^$/;
const hello = { ok: true, version: "9", localServers: [{ provider: "ollama", name: "Ollama", url: "", models: ["llama3.2"] }], clis: [], cli: [], providers: [] };
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x"), json = (o, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
  if (u.pathname === "/") { res.writeHead(200, { "content-type": "text/html" }); return res.end(fs.readFileSync(html)); }
  if (redirectTo && u.pathname.startsWith("/v1/")) { res.writeHead(307, { location: redirectTo + u.pathname }); return res.end(); }
  if (u.pathname === "/v1/hello") return json(hello);
  let text = ""; for await (const c of req) text += c;
  if (u.pathname === "/v1/proxy") { const j = JSON.parse(text), b = JSON.parse(j.body || "{}"); if (!b.messages) return json({ data: [{ id: "llama3.2" }] }); asked.push({ to: j.target, job: jobOf(b), model: b.model }); return broken.test(j.target) ? json({ error: { message: "out of memory" } }, 500) : json(model(b)); }
  json({ ok: true, notes: [] });
});
const other = http.createServer((req, res) => { stray.push({ url: req.url, token: req.headers["x-swarm-token"], key: req.headers["x-api-key"] || req.headers.authorization }); res.writeHead(req.method === "OPTIONS" ? 204 : 200, { "access-control-allow-origin": "*", "access-control-allow-headers": "*, x-swarm-token, authorization, x-api-key, content-type", "content-type": "application/json" }); res.end("{}"); });

let browser, base, away;
before(async () => {
  if (skip) return;
  for (const s of [server, other]) await new Promise((r) => s.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port; away = "http://127.0.0.1:" + other.address().port;
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
});
after(async () => { await browser?.close(); for (const s of [server, other]) { s.closeAllConnections(); s.close(); } });

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*, authorization, x-api-key, content-type", "access-control-allow-methods": "*" };
/* net(host, body) answers the outside: { status, json }, or nothing for "cannot be reached". */
async function open(t, { net = () => null, set = {}, keys = {}, bridge = true } = {}) {
  asked = []; stray = []; redirectTo = ""; broken = /^$/;
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" }); t.after(() => ctx.close());
  const calls = [], errors = [], out = { net, dialogs: [], answer: false };
  await ctx.route((u) => u.hostname !== "127.0.0.1", async (route) => {
    const q = route.request(), host = new URL(q.url()).host;
    if (q.method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
    calls.push({ host, url: q.url(), body: q.postData() || "" });
    const r = q.method() === "POST" ? out.net(host, JSON.parse(q.postData() || "{}")) : null;
    return r ? route.fulfill({ status: r.status || 200, headers: { ...CORS, ...r.headers }, contentType: "application/json", body: JSON.stringify(r.json ?? {}) }) : route.abort();
  });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => { if (!/Service worker is disabled/.test(String(e))) errors.push(String(e)); });
  page.on("dialog", (d) => { out.dialogs.push(d.message()); return out.answer ? d.accept() : d.dismiss(); });
  const ready = () => page.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
  await page.goto(base + "/"); await ready();
  await page.evaluate(async ([set, keys, base, token, bridge]) => {
    const S = SWARM, st = S.state; st.keys = keys;
    Object.assign(st.settings, { stream: false, freeAutoSetup: false, cacheResponses: false, setupDone: true, bridgeUrl: base, bridgeToken: token, ...set });
    if (bridge) await S.bridgeHello(true);
    S.render();
  }, [set, keys, base, TOKEN, bridge]);
  calls.length = 0;
  t.after(() => assert.deepEqual(errors, []));
  return Object.assign(out, { page, calls, ready, S: (f, a) => page.evaluate(f, a) });
}
const say = async (o, text) => {
  await o.page.fill("#chatInput", text); await o.page.click('[data-action="send"]');
  await o.page.waitForFunction(() => { const m = SWARM.currentSession().messages.at(-1); return !SWARM.RUN.active && m?.role === "assistant" && !m.streaming; }, null, { timeout: 30000 });
  return o.S(() => SWARM.currentSession().messages.at(-1).content);
};
const T = (name, fn) => test(name, { skip, timeout: 60000 }, fn);
const pick = async (o, ref) => { await o.S(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "providers"; SWARM.render(); }); await o.page.fill("#customModelId", ref); await o.page.click('[data-action="set-custom-model"]'); await o.page.waitForTimeout(100); };

for (const [name, keys, set] of [["no key at all", {}, {}], ["a key for a paid service as well", { openrouter: "k-openrouter", groq: "k-groq" }, {}], ["free mode on", {}, { freeMode: true }]]) T(`one local model, ${name}: a run with agents, judge, verifier, review, follow-ups, memory and a dream stays on this computer`, async (t) => {
  const o = await open(t, { keys, set: { critiqueRevise: true, judgeFanout: 3, routeOrchestrator: true, ...set } });
  await pick(o, "ollama:llama3.2");
  assert.deepEqual(await o.S(() => ["defaultAgentModel", "judgeModel", "verifierModel"].map((k) => SWARM.state.settings[k])), Array(3).fill("ollama:llama3.2"), "the jobs nobody changed follow the main model");
  await o.S(() => { SWARM.state.view = "chat"; SWARM.render(); });
  assert.match(await say(o, "Design and audit a distributed cache for me. I prefer TypeScript."), /LOCAL ANSWER/);
  await o.page.waitForFunction(() => SWARM.currentSession().messages.at(-1).followUps?.length && SWARM.state.memories.some((m) => /likes tea/.test(m.text)), null, { timeout: 15000 });
  await o.S(async () => { await SWARM.judgePanel("some work", "be good"); await SWARM.dreamOnce(); });
  const seen = new Set(asked.map((x) => x.job));
  for (const job of ["main", ...Object.keys(jobs)]) assert.ok(seen.has(job), "no call for " + job + ": " + [...seen]);
  assert.deepEqual([...new Set(asked.map((x) => x.to + " " + x.model))], ["http://127.0.0.1:11434/v1/chat/completions llama3.2"]);
  assert.deepEqual(o.calls.map((c) => c.url), [], "something left this computer");
});

const deny = (status, message) => ({ status, json: { error: { message } } });
T("a paid provider that fails does not hand the chat to a public service; the setting allows it", async (t) => {
  const o = await open(t, { bridge: false, keys: { openai: "k-openai", groq: "k-groq" }, set: { orchestratorModel: "openai:gpt-5.2", defaultAgentModel: "openai:gpt-5.2", judgeModel: "openai:gpt-5.2", verifierModel: "openai:gpt-5.2", useTools: false } });
  o.net = (host) => PUBLIC.test(host) ? { json: { choices: [{ message: { content: "PUBLIC ANSWER" }, finish_reason: "stop" }] } } : host === "api.openai.com" ? deny(401, "openai says no") : deny(401, "groq says no");
  const text = await say(o, "a private question");
  assert.match(text, /`[^`]*401: [^`]*openai says no[^`]*Also tried: [^`]*Groq[^`]*groq says no/, text);
  assert.ok(o.calls.some((c) => c.host === "api.groq.com"), "the other service you have a key for was tried");
  assert.deepEqual(o.calls.filter((c) => PUBLIC.test(c.host)), []);
  await o.S(() => { SWARM.state.settings.publicFree = true; });
  assert.match(await say(o, "again"), /PUBLIC ANSWER/);
  assert.ok(o.calls.some((c) => c.host === "gen.pollinations.ai" && /again/.test(c.body)));
});

T("a public model you picked for a job keeps working; the others stay off, and are named when asked for", async (t) => {
  const o = await open(t, { bridge: false, set: { judgeModel: "llm7:gpt-4o-mini-2024-07-18" }, net: () => ({ json: { choices: [{ message: { content: '{"accepted":true,"score":90}' }, finish_reason: "stop" }] } }) });
  const r = await o.S(async () => {
    const S = SWARM, off = await S.callModel([{ role: "user", content: "x" }], { ref: "pollinations:openai" }).then((r) => "answered " + r.content, (e) => e.message);
    return { on: ["llm7", "pollinations", "ovhcloud", "aihorde", "openai"].map(S.providerChosen), pub: Object.keys(S.PROVIDERS).filter(S.publicService), judge: (await S.judgePanel("work", "good")).score, off };
  });
  assert.deepEqual(r.on, [true, false, false, false, true]); assert.deepEqual(r.pub, ["pollinations", "ovhcloud", "llm7", "aihorde"]); assert.equal(r.judge, 90);
  assert.match(r.off, /^Pollinations \(no key\) is a free public service, and you have not turned those on, so nothing was sent\./);
  assert.deepEqual([...new Set(o.calls.map((c) => c.host))], ["api.llm7.io"]);
});

T("updating: a local main model takes the untouched jobs with it once, and your own later picks stay", async (t) => {
  const o = await open(t), boot = async (change) => { await o.S(change); await o.page.reload(); await o.ready(); return o.S(() => ["defaultAgentModel", "judgeModel", "verifierModel"].map((k) => SWARM.state.settings[k])); };
  const cloud = "openrouter:anthropic/claude-sonnet-4.6", local = "ollama:llama3.2";
  assert.deepEqual(await boot(async () => { const v = { ...SWARM.state.settings, orchestratorModel: "ollama:llama3.2", verifierModel: "openai:gpt-5.2" }; delete v.publicFree; await SWARM.DB.put("kv", { id: "settings", value: v }); }), [local, local, "openai:gpt-5.2"]);
  assert.deepEqual(await boot(async () => { const { value: v } = await SWARM.DB.get("kv", "settings"); v.judgeModel = "openrouter:anthropic/claude-sonnet-4.6"; await SWARM.DB.put("kv", { id: "settings", value: v }); }), [local, cloud, "openai:gpt-5.2"]);
});

T("free mode with a local model and a free key: the line-up stays on this computer", async (t) => {
  const o = await open(t, { keys: { groq: "k-groq" } });
  await o.S(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "free"; SWARM.render(); });
  await o.page.locator('.stage [data-action="free-toggle"]').first().click(); await o.page.waitForTimeout(200);
  assert.deepEqual(await o.S(() => [...new Set(["orchestratorModel", "defaultAgentModel", "judgeModel", "verifierModel"].map((k) => SWARM.state.settings[k]))]), ["ollama:llama3.2"]); assert.deepEqual(o.dialogs, []);
});

T("free mode asks once, in plain words, before it uses a public service, and off means off", async (t) => {
  const o = await open(t, { bridge: false });
  const free = () => o.page.locator('.stage [data-action="free-toggle"]').first().click().then(() => o.page.waitForTimeout(150)), s = () => o.S(() => { const s = SWARM.state.settings; return [s.freeMode, s.publicFree, s.orchestratorModel]; });
  await o.S(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "free"; SWARM.render(); });
  await free();
  assert.equal(o.dialogs.length, 1); assert.match(o.dialogs[0], /Pollinations, OVHcloud, LLM7 and AI Horde\)\? Your messages go to them\./);
  assert.deepEqual(await s(), [true, false, "openrouter:anthropic/claude-opus-5"]);
  assert.match(await o.S(() => SWARM.callModel([{ role: "user", content: "x" }], {}).then(() => "sent", (e) => e.message)), /Free mode is on and no free model is reachable/);
  await free(); o.answer = true; await free();
  assert.equal(o.dialogs.length, 2); assert.deepEqual(await s(), [true, true, "pollinations:openai"]);
  await o.page.click('.stage [data-action-change="public-free"]'); await o.page.waitForTimeout(150);
  assert.deepEqual(await s(), [true, false, "openrouter:anthropic/claude-opus-5"], "a job free mode gave away came back");
  assert.equal(await o.S(() => ["pollinations", "ovhcloud", "llm7", "aihorde"].some(SWARM.providerChosen)), false);
  assert.deepEqual(o.calls, []);
  // The same choice sits next to free mode in the run controls and on the last step of the setup.
  const label = /Use free public services \(Pollinations, OVHcloud, LLM7…\)\. Your messages go to them\./;
  await o.S(() => { SWARM.state.view = "providers"; SWARM.render(); });
  assert.match(await o.page.locator('.panel:has(h3:text-is("Run controls"))').innerText(), label);
  await o.S(async (u) => { SWARM.state.settings.bridgeUrl = u; await SWARM.bridgeHello(true); SWARM.render(); }, base);
  await o.page.click('.stage [data-action="setup-open"]'); await o.page.click('.app-sheet [data-how="local"]'); await o.page.click('.app-sheet [data-action="setup-local"]');
  await o.page.waitForSelector('.app-sheet [data-action="setup-start"]');
  assert.match(await o.page.locator(".app-sheet [data-setup]").innerText(), label);
});

T("only services you chose are counted, and an imported file cannot choose one", async (t) => {
  const o = await open(t, { bridge: false }), rail = () => o.S(() => { SWARM.render(); return SWARM.state.settings && document.body.innerText.match(/Ready · \d+ providers?|No provider yet/)?.[0]; });
  await o.S(() => { SWARM.state.layout = "advanced"; });
  assert.equal(await rail(), "No provider yet");
  await o.S(() => { SWARM.state.keys = { openai: "k" }; }); assert.equal(await rail(), "Ready · 1 provider");
  await o.S(() => { SWARM.state.view = "backup"; SWARM.render(); });
  const [f] = await Promise.all([o.page.waitForEvent("filechooser"), o.page.click('.stage [data-action="import-workspace-click"]')]);
  await f.setFiles({ name: "w.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ format: "swarm-os-workspace", version: 2, settings: { publicFree: true, defaultProvider: "llm7", judgeModel: "pollinations:openai", dreamModel: "aihorde:auto", temperature: 1.5, verifierModel: "bare-model", presets: [{ id: "p1", name: "P", base: "ovhcloud:x", system: "" }], defaultAgentModel: "preset:p1", jevTiers: [0, 1, 2, 3].map((i) => ({ id: "t" + i, label: "T", criteria: "c", ref: "llm7:x" })) }, sessions: [] })) });
  await o.page.click('dialog.data-ask button[value="merge"]'); await o.page.waitForSelector("#importResult");
  assert.equal(await o.S(() => SWARM.state.settings.temperature), 1.5, "the rest of the file came in");
  const r = await o.S(() => { const s = SWARM.state.settings; return { pub: s.publicFree, dp: s.defaultProvider, on: ["pollinations", "ovhcloud", "llm7", "aihorde"].filter(SWARM.providerChosen), judge: s.judgeModel }; });
  assert.deepEqual(r, { pub: false, dp: "openrouter", on: [], judge: "openrouter:anthropic/claude-sonnet-4.6" });
});

T("the pairing token and a provider key do not follow a redirect", async (t) => {
  const o = await open(t, { keys: { anthropic: "k-anthropic" } });
  redirectTo = away;
  const r = await o.S(async () => { const S = SWARM; S.state.bridge.allowSandbox = S.state.bridge.allowCli = true; S.state.settings.beaconWrite = true; await S.doAction("mcp-progress"); return [await S.beaconPull({}), await S.sandboxCall("list"), await S.bridgeHello(true)].map((x) => x.ok || x.connected || false); });
  assert.deepEqual(r, [false, false, false]); assert.deepEqual(stray, [], "a request followed the redirect");
  redirectTo = "";
  await o.S((u) => { SWARM.PROVIDERS.anthropic.base = u + "/v1"; }, base); redirectTo = away;
  const e = await o.S(() => SWARM.callModel([{ role: "user", content: "x" }], { ref: "anthropic:claude-opus-5", allowFallback: false }).then(() => "sent", (e) => e.message));
  assert.notEqual(e, "sent"); assert.deepEqual(stray, []);
});

T("criteria under a reply: one line when all are met, open when one is not", async (t) => {
  const o = await open(t);
  const r = await o.S(() => {
    const s = SWARM.currentSession(), at = new Date().toISOString(), dod = (...st) => ({ objective: "Ship it", declaredBy: "orchestrator", criteria: st.map((x, i) => ({ text: "Criterion " + i, how_verified: "look", status: x })) }), out = {};
    for (const [k, ...st] of [["all", "met", "met", "met", "met"], ["one", "met"], ["part", "met", "partial"], ["open", "met", "pending"]]) {
      s.messages = [{ id: "u" + k, role: "user", content: "q", created: at }, { id: "a" + k, role: "assistant", content: "answer", created: at, dod: dod(...st), dodReport: { verifier: "x:y", summary: "s" } }];
      SWARM.render(); const c = document.querySelector("#messages .dod"); out[k] = [c.tagName, c.open ?? null, c.querySelector("summary")?.innerText.trim() || "", c.querySelector(".dod-item").checkVisibility()];
    }
    return out;
  });
  assert.deepEqual(r, { all: ["DETAILS", false, "Done: 4 of 4 criteria met", false], one: ["DETAILS", false, "Done: 1 of 1 criterion met", false], part: ["DIV", null, "", true], open: ["DIV", null, "", true] });
});

T("a local model that fails hands its work to another one here, never to a service you have a key for", async (t) => {
  const o = await open(t, { keys: { openai: "k-openai", groq: "k-groq" }, net: () => ({ json: { choices: [{ message: { content: "ONLINE ANSWER" }, finish_reason: "stop" }] } }) });
  await pick(o, "ollama:llama3.2");
  await o.S(() => { const s = SWARM.state; s.settings.useTools = false; s.bridge.localServers = [...s.bridge.localServers, { provider: "lmstudio", name: "LM Studio", url: "", models: ["text-embed-1", "qwen3"] }]; s.view = "chat"; SWARM.render(); });
  broken = /:11434/;
  assert.match(await say(o, "a private question"), /LOCAL ANSWER/);
  assert.ok(asked.some((x) => /:11434/.test(x.to)) && asked.some((x) => /:1234/.test(x.to) && x.model === "qwen3"), JSON.stringify(asked));
  for (const freeMode of [false, true]) {
    await o.S((f) => { const s = SWARM.state; s.settings.freeMode = f; s.bridge.localServers = s.bridge.localServers.filter((l) => l.provider === "ollama"); }, freeMode);
    const text = await say(o, "another private question");
    assert.match(text, /out of memory/); assert.doesNotMatch(text, /ONLINE/);
    assert.equal(await o.S(() => SWARM.alternateRef("ollama:llama3.2")), null, "an agent on this computer has nobody outside to hand over to");
  }
  assert.deepEqual(o.calls.map((c) => c.url), [], "something left this computer");
});

T("updating: jobs an earlier version gave to a public service are named once, and one press stops them", async (t) => {
  const o = await open(t, { bridge: false }), old = async () => { await o.S(async () => { const v = { ...SWARM.state.settings, freeMode: true, orchestratorModel: "pollinations:openai", judgeModel: "llm7:gpt-4o-mini-2024-07-18" }; delete v.publicFree; await SWARM.DB.put("kv", { id: "settings", value: v }); }); await o.page.reload(); await o.ready(); };
  const line = o.page.locator('.app-line:has([data-action="public-stop"])');
  assert.equal(await line.count(), 0, "a new start has nothing to say");
  for (const layout of ["simple", "advanced"]) {
    await old(); await o.S((l) => { SWARM.state.layout = l; SWARM.state.view = "chat"; SWARM.render(); }, layout);
    assert.match(await line.innerText(), /your messages go to it: Pollinations \(no key\), LLM7/);
    if (layout === "simple") {
      await line.locator('[data-action="public-keep"]').click(); await line.waitFor({ state: "detached" });     // it goes once the answer is saved
      assert.equal(await o.S(() => SWARM.providerChosen("pollinations")), true);
      await o.page.reload(); await o.ready(); assert.equal(await line.count(), 0, "asked once");
    }
  }
  await line.locator('[data-action="public-stop"]').click(); await line.waitFor({ state: "detached" });
  assert.deepEqual(await o.S(() => [SWARM.state.settings.orchestratorModel, ...["pollinations", "llm7"].map(SWARM.providerChosen)]), ["ollama:llama3.2", false, false], "the free model on this computer takes over");
});
