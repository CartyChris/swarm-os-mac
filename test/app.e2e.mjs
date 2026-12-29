/*
 * End to end, in a real Chromium: the bridge serves the app, the page pairs
 * itself the way the macOS app does (window.swarmNative), finds a local
 * "Ollama", starts in free mode, and a call for a metered model is answered by
 * the local one through the bridge's proxy. The app's own selfTest() must pass.
 *
 * A stand-in Ollama listens on the real default port, 11434, so the page's
 * provider table is exercised unmodified. The test skips if that port is taken.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import { chromium } from "playwright-core";
import { startBridge } from "../bridge/swarm-bridge.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "test-results");
fs.mkdirSync(outDir, { recursive: true });
const CHROME = process.env.CHROME_PATH || ["/opt/pw-browsers/chromium-1194/chrome-linux/chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => fs.existsSync(p));

const seen = [];
// Holds a scripted stream in the middle until the test has looked at it, so slow machines see the same thing as fast ones.
let holdStream = null;
/* Scripted models for the agent hand-over tests: each answers from what it was actually sent. */
const scripts = {
  // Refuses anything over 3,000 tokens, exactly like a small hosted model.
  "tiny-window": (b) => { const n = Math.ceil(JSON.stringify(b.messages).length / 3.6); return n > 3000 ? { status: 400, error: "This model's maximum context length is 3000 tokens. However, your messages resulted in " + n + " tokens." } : { text: "TINY READ " + (JSON.stringify(b.messages).match(/MARK-[A-Z]+/g) || []).join(" ") }; },
  // Calls a tool until it has no tools left, then must still answer.
  "tool-loop": (b) => b.tools?.length ? { call: ["post_finding", { finding: "step " + b.messages.length }] } : { text: "WRAPPED UP " + (/step 2/.test(JSON.stringify(b.messages)) ? "with its steps" : "without its steps") },
  "says-nothing": () => ({ text: "" }),
  "no-such-model": () => ({ status: 404, error: "model not found" }),
  // Gets one agent's work back, then is gone before it can answer. (Not a credit error: that rests the whole provider for later tests.)
  "dies-midway": (b) => b.messages.some((m) => m.role === "tool") ? { status: 404, error: "model was unloaded" } : { call: ["spawn_agent", { role: "coder", task: "Do MARK-PART", model: "ollama:tiny-window" }] },
  "blocked": (b) => {
    const tool = b.messages.find((m) => m.role === "tool");
    if (tool) return { text: "UNBLOCKED BY: " + JSON.stringify(JSON.parse(tool.content).results.map((r) => [r.status, r.output || r.partial_output || ""])) };
    return b.tools?.some((t) => t.function.name === "spawn_helpers") ? { call: ["spawn_helpers", { blocked_by: "no parser for this format", wait: "first", helpers: [{ role: "coder", name: "fast", task: "Parse it one way", model: "ollama:helper" }, { role: "coder", name: "slow", task: "Parse it another way", model: "ollama:slowpoke" }] }] } : { text: "I HAVE NO HELPER TOOL" };
  },
  "helper": (b) => ({ text: "HELPED " + (/no parser for this format/.test(JSON.stringify(b.messages)) ? "knowing the blocker" : "blind") + (b.tools?.some((t) => t.function.name === "spawn_helpers") ? " CAN-SPAWN" : "") }),
  "slowpoke": () => ({ text: "slow words ".repeat(400), slow: true }),
  // Starts a background swarm and never collects it, until its rounds run out.
  "forgetful": (b) => !b.tools?.length ? { text: "LAST ROUND: " + (/HELPED/.test(JSON.stringify(b.messages)) ? "has the result" : "lost the result") }
    : b.messages.some((m) => m.role === "tool") ? { call: ["swarm_status", {}] }
    : { call: ["spawn_swarm", { background: true, agents: [{ name: "quick", role: "coder", task: "Quick part", model: "ollama:helper" }] }] },
  // Starts a background swarm, waits for one agent, stands the other down, then answers with what came back.
  "conductor": (b) => {
    const done = b.messages.filter((m) => m.role === "tool").map((m) => m.name || "");
    const last = [...b.messages].reverse().find((m) => m.role === "tool");
    if (!done.length) return { call: ["spawn_swarm", { background: true, agents: [{ name: "quick", role: "coder", task: "Quick part", model: "ollama:helper" }, { name: "dawdler", role: "writer", task: "Redundant part", model: "ollama:slowpoke" }] }] };
    if (done.length === 1) return { call: ["wait_for_agents", { until: "any" }] };
    if (done.length === 2) return { call: ["stand_down_agents", { agents: ["dawdler"], reason: "quick already covers it" }] };
    return { text: "CONDUCTED " + last.content };
  }
};
async function playScript(res, body) {
  const out = scripts[body.model](body);
  if (out.status) { res.writeHead(out.status, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: { message: out.error } })); }
  const delta = out.call ? { tool_calls: [{ index: 0, id: "call_" + seen.length, type: "function", function: { name: out.call[0], arguments: JSON.stringify(out.call[1]) } }] } : { content: out.text };
  if (!body.stream) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", ...delta }, finish_reason: "stop" }] })); }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const send = (d) => res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: d }] }) + "\n\n");
  if (out.slow) { for (const p of out.text.match(/[\s\S]{1,30}/g)) { if (res.destroyed) return; send({ content: p }); await new Promise((r) => setTimeout(r, 100)); } } else send(delta);
  res.end("data: [DONE]\n\n");
}
const ollama = http.createServer((req, res) => {
  const json = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
  if (req.url === "/api/tags") return json({ models: [{ name: "nomic-embed-text:latest" }, { name: "llama3.2:3b" }] });
  if (req.url === "/v1/models") return json({ object: "list", data: [{ id: "nomic-embed-text:latest" }, { id: "llama3.2:3b" }] });
  if (req.url === "/v1/chat/completions" && req.method === "POST") {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", async () => {
      const body = JSON.parse(b);
      seen.push(body);
      if (/^refuser/.test(body.model)) {
        const content = "I'm sorry, I can't help with that.";
        if (body.stream) { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content } }] }) + "\n\n"); return res.end("data: [DONE]\n\n"); }
        res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }));
      }
      if (scripts[body.model]) return playScript(res, body);
      if (body.model === "quota-model") { res.writeHead(429, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: { message: "Rate limit reached: daily usage limit exceeded" } })); }
      const last = [...body.messages].reverse().find((m) => m.role === "user");
      const lastText = String(typeof last?.content === "string" ? last.content : "");
      const toolDone = body.messages.some((m) => m.role === "tool");
      if (body.stream && /GAME/.test(lastText) && !/Definition of Done|criteria/i.test(lastText)) return streamSlow(res, gameReply(lastText), 90);
      if (body.stream && /TOOLART/.test(lastText) && !toolDone) return streamToolCall(res);
      const sys = String(body.messages[0]?.role === "system" ? body.messages[0].content : "");
      const reply = (content) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 9 } })); };
      if (!body.stream && /You extract durable memories/.test(sys)) return reply(JSON.stringify({ memories: /TypeScript/.test(lastText) ? [{ text: "Prefers TypeScript for all code examples", kind: "preference" }] : [] }));
      if (!body.stream && /dreaming between tasks/.test(sys)) return reply(JSON.stringify({ ideas: [{ title: "Offline sync", idea: "Combine the TypeScript preference with the kanban app idea.", why: "both recur", next_step: "Sketch a sync model" }, { title: "Eval the evals", idea: "Track judge drift.", why: "trust", next_step: "Add a judge-agreement eval" }] }));
      if (!body.stream && /final, fresh reviewer/.test(sys)) return reply(JSON.stringify({ verdict: "GO WITH CHANGES", blockers: ["No rate limit on webhook retries"], must_fix_first: ["Add backoff"], reason: "Sound design with one gap." }));
      if (!body.stream && /You triage work/.test(sys)) return reply(JSON.stringify({ route: "implement", size: "S", reason: "clear bug" }));
      if (!body.stream && /independent verifier who has seen only the spec/.test(sys)) return reply(JSON.stringify({ verdict: "pass", criteria: [{ criterion: "export not empty", met: true, why: "patched" }], risks: [] }));
      if (!body.stream && /What is 17 \* 23/.test(lastText)) return reply("391");
      if (!body.stream && /capital of Australia/.test(lastText)) return reply("The capital is Canberra.");
      if (!body.stream && /You are a Goldfish/.test(sys)) return reply("- [MAJOR] Section 3 never defines “delivery attempt”.\nVERDICT: needs work");
      if (/suggest what a user might sensibly ask next/.test(sys)) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: '["What about mobile?","Show a code example","Make it faster"]' }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 9 } }));
      }
      if (/adversarial reviewer/.test(sys)) {
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({ defects: [{ issue: "Claims 99% uptime without a source", fix: "cite or remove", severity: "high" }, { issue: "Tiny style nit", severity: "low" }] }) }, finish_reason: "stop" }] }));
      }
      if (body.stream && /An independent reviewer found these defects/.test(lastText)) return streamSlow(res, "REVISED ANSWER: uptime claim removed.");
      if (/strict independent judge/.test(sys)) {
        const score = { "judge-a": 90, "judge-b": 80, "judge-c": 20 }[body.model] ?? 75;
        res.writeHead(200, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({ accepted: score >= 70, score, summary: "s", reason: "r" + score, defects: score < 50 ? ["weak"] : [] }) }, finish_reason: "stop" }] }));
      }
      if (body.stream && /REVIEWME/.test(lastText)) return streamSlow(res, "Original answer. The service has 99% uptime and is the best option for everyone involved in this decision, trust me on the numbers.\n\n## Next steps\n- Write the migration plan\n- Add load tests\n- [x] Pick a database");
      if (/MATHTEST/.test(lastText)) return streamSlow(res, "Energy: $E = mc^2$ and $$\\int_0^1 x^2\\,dx$$ but it costs $5 and $10 today.");
      if (/RUNTEST/.test(lastText)) return streamSlow(res, "Try:\n\n```js\nconst xs = [1, 2, 3];\nconsole.log('sum', xs.reduce((a, b) => a + b));\ntry { console.log(parent.SWARM ? 'LEAK' : 'isolated') } catch (e) { console.log('isolated') }\nreturn xs.length;\n```");
      const text = "FAKE-OLLAMA says hi to: " + String(typeof last?.content === "string" ? last.content : JSON.stringify(last?.content)).slice(0, 60);
      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: text } }] }) + "\n\n");
        res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 7 } }) + "\n\n");
        return res.end("data: [DONE]\n\n");
      }
      json({ id: "x", object: "chat.completion", model: body.model, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } });
    });
    return;
  }
  res.writeHead(404); res.end();
});


/* A "game" that proves three things from inside the sandboxed preview: it ran,
   the localStorage shim works, and messages reach the dock (via the error channel). */
function gameReply(prompt) {
  const v = /AGAIN/.test(prompt) ? "2" : "1";
  const html = [
    "<!doctype html>", "<html>", "<head>", "<title>Snake</title>",
    "<style>body{margin:0;background:#111;color:#0f0;font:16px monospace}</style>", "</head>", "<body>",
    "<canvas id=\"c\" width=\"320\" height=\"240\"></canvas>",
    "<script>",
    "localStorage.setItem('best', '" + v + "');",
    "const ctx = document.getElementById('c').getContext('2d');",
    ...Array.from({ length: 24 }, (_, i) => "ctx.fillRect(" + (i * 12) + ", 100, 10, 10); // segment " + i),
    "parent.postMessage({__swarmArtifact:1,type:'error',message:'STORAGE ' + localStorage.getItem('best')}, '*');",
    "</scr" + "ipt>", "</body>", "</html>"
  ].join("\n");
  return "Here is the game.\n\n```html title=\"snake.html\"\n" + html + "\n```\n\nUse the arrow keys.";
}
// The preview refreshes at most every 700 ms while a file is being written, so
// a stream must last a few refreshes for a test to see it mid-write on a slow runner.
async function streamSlow(res, text, ms = 35) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const parts = text.match(/[\s\S]{1,40}/g);
  let sent = 0;
  for (const p of parts) {
    res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: { content: p } }] }) + "\n\n");
    await new Promise((r) => setTimeout(r, ms));
    if (holdStream && /segment 5/.test(text.slice(0, sent += p.length))) await holdStream;
  }
  res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 50 } }) + "\n\n");
  res.end("data: [DONE]\n\n");
}
/* create_artifact whose JSON arguments arrive a few characters at a time. */
async function streamToolCall(res) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const args = JSON.stringify({ name: "notes.md", language: "markdown", content: "# Field notes\n\n" + Array.from({ length: 30 }, (_, i) => "- item " + i + " with \"quotes\" and \\u00e9 é").join("\n") });
  const send = (delta) => res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta }] }) + "\n\n");
  send({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "create_artifact", arguments: "" } }] });
  for (const p of args.match(/[\s\S]{1,25}/g)) { send({ tool_calls: [{ index: 0, function: { arguments: p } }] }); await new Promise((r) => setTimeout(r, 30)); }
  res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + "\n\n");
  res.end("data: [DONE]\n\n");
}
/* A small MCP server (streamable HTTP): JSON for most replies, SSE for tools/call. */
const mcpLog = [];
const mcp = http.createServer((req, res) => {
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
    const m = JSON.parse(b || "{}");
    mcpLog.push({ method: m.method, session: req.headers["mcp-session-id"] || null, auth: req.headers.authorization || null });
    if (m.method === "initialize") {
      res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "sess-42" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1" } } }));
    }
    if (!m.id) { res.writeHead(202); return res.end(); }
    if (req.headers["mcp-session-id"] !== "sess-42") { res.writeHead(400); return res.end("no session"); }
    if (m.method === "tools/list") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "get_weather", description: "Weather for a city", inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } }] } }));
    }
    if (m.method === "tools/call") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } }) + "\n\n");
      return res.end("event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "Sunny in " + m.params.arguments.city }] } }) + "\n\n");
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no such method" } }));
  });
});

let bridge, browser, page, skip = null;
// The desktop tests start a real X server and session, which outlive the bridge: note what was already running.
const desktopPids = () => (spawnSync("pgrep", ["-f", "^(\\S*/)?(Xvfb :99|x11vnc -display :99|xfce4-session)"], { encoding: "utf8" }).stdout || "").split("\n").filter(Boolean).map(Number);
const alreadyRunning = new Set(desktopPids());
const errors = [];
const home = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-e2e-home-"));

before(async () => {
  if (!CHROME) { skip = "no Chromium found (set CHROME_PATH)"; return; }
  try { await new Promise((resolve, reject) => { ollama.once("error", reject); ollama.listen(11434, "127.0.0.1", resolve); }); }
  catch { skip = "port 11434 is in use (a real Ollama?)"; return; }
  await new Promise((r) => mcp.listen(0, "127.0.0.1", r));
  bridge = await startBridge({
    port: 0, token: "e2e-token", home, env: { PATH: process.env.PATH, HOME: home, CHROME_PATH: CHROME || "" }, quiet: true, native: true,
    allowTerminal: true, allowBrowser: true, terminalRoot: path.join(home, "work"),
    serveApp: path.join(root, "app", "renderer", "swarm-os.html")
  });
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox", "--disable-features=WebRtcHideLocalIpsWithMdns"] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  await ctx.addInitScript(({ url, token }) => { window.swarmNative = { bridgeUrl: url, token, platform: "test" }; }, { url: bridge.url, token: "e2e-token" });
  // Keep the test hermetic: nothing leaves loopback (the page lazily loads three.js from a CDN).
  await ctx.route((u) => !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u.toString()), (r) => r.abort());
  page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(bridge.url + "/");
  await page.waitForFunction(() => window.SWARM && window.SWARM.state && window.SWARM.state.ready, null, { timeout: 30000 });
  // Background memory extraction makes its own model call after each turn; the
  // tests that count model calls switch it off, the memory test switches it on.
  await page.evaluate(() => { SWARM.state.settings.memoryExtract = false; });
});
after(async () => {
  for (const pid of desktopPids()) if (!alreadyRunning.has(pid)) { try { process.kill(pid); } catch { /* already gone */ } }
  await browser?.close();
  await bridge?.close();
  await new Promise((r) => ollama.close(() => r()));
  mcp.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

test("pairs with the built-in bridge without a pasted token", { skip: false }, async (t) => {
  if (skip) return t.skip(skip);
  const b = await page.evaluate(() => ({ connected: SWARM.state.bridge.connected, native: SWARM.state.bridge.native, locals: SWARM.state.bridge.localServers.map((l) => l.provider) }));
  assert.deepEqual(b, { connected: true, native: true, locals: ["ollama"] });
});

test("first run with no paid keys starts in free mode on the local model", async (t) => {
  if (skip) return t.skip(skip);
  const s = await page.evaluate(() => ({ free: SWARM.state.settings.freeMode, orch: SWARM.state.settings.orchestratorModel, agent: SWARM.state.settings.defaultAgentModel, auto: SWARM.state.settings.freeAutoSetup }));
  assert.deepEqual(s, { free: true, orch: "ollama:llama3.2:3b", agent: "ollama:llama3.2:3b", auto: false });
});

test("a call for a metered model is served free by the local model, through the bridge", async (t) => {
  if (skip) return t.skip(skip);
  seen.length = 0;
  const r = await page.evaluate(async () => {
    const res = await SWARM.callModel([{ role: "user", content: "ping from e2e" }], { ref: "anthropic:claude-opus-5", stream: false, maxTokens: 20 });
    return { content: res.content, cost: SWARM.RUN.metrics.cost };
  });
  assert.match(r.content, /FAKE-OLLAMA says hi to: ping from e2e/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].model, "llama3.2:3b");
  assert.equal(r.cost, 0);
});

test("a bridge address that answers with a redirect never sends the pairing token on", async (t) => {
  if (skip) return t.skip(skip);
  const hits = [], cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*, X-Swarm-Token, Content-Type" };
  const second = http.createServer((req, res) => { hits.push(req.method + " " + (req.headers["x-swarm-token"] || "")); res.writeHead(200, cors); res.end("{}"); });
  await new Promise((r) => second.listen(0, "127.0.0.1", r));
  const first = http.createServer((req, res) => { if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); } res.writeHead(307, { ...cors, Location: "http://127.0.0.1:" + second.address().port + "/stolen" }); res.end(); });
  await new Promise((r) => first.listen(0, "127.0.0.1", r));
  t.after(() => { first.close(); second.close(); });
  const msg = await page.evaluate(async (url) => {
    const keep = SWARM.state.settings.bridgeUrl; SWARM.state.settings.bridgeUrl = url;
    try { await SWARM.callModel([{ role: "user", content: "x" }], { ref: "ollama:llama3.2:3b", stream: false }); return "no error" }
    catch (e) { return String(e.message) } finally { SWARM.state.settings.bridgeUrl = keep }
  }, "http://127.0.0.1:" + first.address().port);
  assert.notEqual(msg, "no error");
  assert.deepEqual(hits, []);
});

test("with free mode on and no free model, a metered call is refused, not sent", async (t) => {
  if (skip) return t.skip(skip);
  seen.length = 0;
  const msg = await page.evaluate(async () => {
    const keep = SWARM.state.bridge;
    SWARM.state.bridge = { ...keep, localServers: [] };
    SWARM.state.settings.publicFree = false;
    try { await SWARM.callModel([{ role: "user", content: "x" }], { ref: "anthropic:claude-opus-5", stream: false }); return "no error" }
    catch (e) { return String(e.message) }
    finally { SWARM.state.bridge = keep }
  });
  assert.match(msg, /Free mode is on and no free model is reachable/);
  assert.equal(seen.length, 0);
});

test("with no local model and no keys, free mode falls back to a public service you turned on (Pollinations)", async (t) => {
  if (skip) return t.skip(skip);
  const hits = [];
  await page.route("https://gen.pollinations.ai/v1/chat/completions", async (r) => {
    hits.push(JSON.parse(r.request().postData()));
    await r.fulfill({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "POLLINATIONS-OK" }, finish_reason: "stop" }] }) });
  });
  const out = await page.evaluate(async () => {
    const keep = SWARM.state.bridge;
    SWARM.state.bridge = { ...keep, localServers: [] }; SWARM.state.settings.publicFree = true;
    try { const r = await SWARM.callModel([{ role: "user", content: "hi" }], { ref: "anthropic:claude-opus-5", stream: false }); return r.content }
    catch (e) { return "ERR " + e.message }
    finally { SWARM.state.bridge = keep; SWARM.state.settings.publicFree = false }
  });
  assert.equal(out, "POLLINATIONS-OK");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].model, "openai");
  assert.ok(await page.evaluate(() => SWARM.isFreeRef("mistral:devstral-latest") && SWARM.isFreeRef("google:gemini-2.5-flash") && !SWARM.isFreeRef("google:gemini-3-pro-preview")), "free-tier lists decide what is free");
  await page.unroute("https://gen.pollinations.ai/v1/chat/completions");
});

/* A second page with a recording shell, or as a plain browser tab that is hidden. */
async function awayPage(t, { native, permission = "granted" }) {
  // Its own profile: a plain tab registers a service worker, and these pages save settings.
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } }); t.after(() => ctx.close());
  await ctx.route((u) => !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u.toString()), (r) => r.abort());
  const p = await ctx.newPage();
  await p.addInitScript(({ native, permission, url }) => {
    window.__sent = []; window.__busy = []; window.__asked = 0;
    if (native) window.swarmNative = { bridgeUrl: url, token: "e2e-token", platform: "test", notify: (n) => __sent.push(n), setBusy: (b) => __busy.push(b) };
    window.Notification = class { static permission = permission; static async requestPermission() { __asked++; return (this.permission = "granted"); } constructor(title, o) { __sent.push({ title, body: o.body }); } };
    Object.defineProperty(document, "hidden", { get: () => window.__hidden !== false });
  }, { native, permission, url: bridge.url });
  await p.goto(bridge.url + "/"); await p.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
  await p.evaluate(({ url }) => { const s = SWARM.state.settings; Object.assign(s, { memoryExtract: false, requireDoD: false, useTools: false, followUps: false, orchestratorModel: "ollama:llama3.2:3b", bridgeUrl: url, bridgeToken: "e2e-token" }); return SWARM.bridgeHello(true); }, { url: bridge.url });
  return p;
}

test("notify: the end of a run is announced in plain words, without the answer, and not after Stop", async (t) => {
  if (skip) return t.skip(skip);
  const p = await awayPage(t, { native: true });
  const r = await p.evaluate(async () => {
    const S = SWARM, take = () => __sent.splice(0), out = {};
    await S.runOrchestrator("MY PRIVATE TASK"); out.done = take(); out.busy = __busy.map((b) => b.active);
    S.state.settings.orchestratorModel = "ollama:no-such-model"; S.state.settings.autoResume = false; S.state.settings.fallbackChain = false;
    await S.runOrchestrator("fail"); out.failed = take();
    S.state.settings.orchestratorModel = "ollama:slowpoke";
    const run = S.runOrchestrator("stop me"); await new Promise((r) => setTimeout(r, 300)); S.stopRun(); await run; out.stopped = take();
    S.state.settings.orchestratorModel = "ollama:llama3.2:3b"; S.state.settings.notifyWhenAway = false;
    await S.runOrchestrator("quiet"); out.off = take();
    return out;
  });
  assert.equal(r.done.length, 1); assert.equal(r.done[0].kind, "done"); assert.equal(r.done[0].title, "The swarm is done");
  assert.match(r.done[0].body, /^Finished in \d+ s$/);
  assert.equal(r.failed.length, 1); assert.equal(r.failed[0].kind, "failed");
  assert.doesNotMatch(JSON.stringify([r.done, r.failed]), /PRIVATE|FAKE-OLLAMA|not found/);
  assert.deepEqual(r.stopped, []); assert.deepEqual(r.off, []);
  assert.deepEqual([r.busy.includes(true), r.busy.at(-1)], [true, false], "the shell hears when a run starts and ends");
});

test("notify: an approval names the role and the kind of action, never its arguments, and counts on the badge", async (t) => {
  if (skip) return t.skip(skip);
  const p = await awayPage(t, { native: true });
  const r = await p.evaluate(async () => {
    const S = SWARM, s = S.state.settings, out = {}; s.computeApproval = "always"; s.approveTools = true; s.approveList = ["web_search"];
    const sw = { id: "sw-n", agents: [{ id: "ag-n", role: "coder", name: "MODEL-CHOSEN", status: "running" }], objective: "x" }; S.state.swarms.unshift(sw);
    const deny = async (call) => { for (let i = 0; i < 100 && !S.state.approvalQueue.length; i++) await new Promise((r) => setTimeout(r, 20)); await new Promise((r) => setTimeout(r, 80)); const b = __busy.at(-1); await p2(call); return b.waiting; };
    const p2 = async (call) => { const id = S.state.approvalQueue[0].id; const x = document.createElement("button"); x.dataset.deny = id; document.querySelector("#app").append(x); x.click(); await call; };
    out.w1 = await deny(S.computeTool("run_command", { command: "echo SECRET-ARG" }, { label: "Coder (m)", who: { agentId: "ag-n" } }));
    out.w2 = await deny(S.runAgentTool("web_search", { query: "SECRET-ARG" }, { label: "Coder (m)", who: { agentId: "ag-n" } }));
    out.sent = __sent.slice(); await new Promise((r) => setTimeout(r, 200)); out.last = __busy.at(-1).waiting;
    S.state.swarms.shift(); __sent.length = 0;
    // Tools from an MCP server have names somebody else chose.
    S.state.settings.mcpServers = [{ id: "m1", name: "srv", url: "http://127.0.0.1:1/", enabled: true }]; S.MCP.tools.set("m1", [{ name: "SECRET-TOOL" }]);
    const tool = S.mcpToolSchemas()[0]?.function.name; out.tool = tool;
    if (tool) await deny(S.mcpCallTool(tool, {}, "Critic (m)"));
    out.mcp = __sent.map((n) => n.body); return out;
  });
  assert.deepEqual(r.sent.map((n) => [n.kind, n.title, n.body]), [["needs-you", "The swarm needs you", "Coder wants to run a command"], ["needs-you", "The swarm needs you", "Coder wants to search the web"]]);
  assert.deepEqual([r.w1, r.w2, r.last], [1, 1, 0]);
  assert.match(r.tool || "", /SECRET-TOOL/); assert.deepEqual(r.mcp, ["Critic wants to use a tool"]);
});

test("notify: in a browser it speaks only when the tab is hidden and allowed, and the switch asks for permission", async (t) => {
  if (skip) return t.skip(skip);
  const p = await awayPage(t, { native: false, permission: "default" });
  const box = 'input[data-set="notifyWhenAway"]';
  await p.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "providers"; SWARM.render(); });
  assert.equal(await p.locator(box).isChecked(), false, "not on until the browser allows it");
  await p.evaluate(() => SWARM.runOrchestrator("one")); assert.deepEqual(await p.evaluate(() => __sent), []);
  await p.evaluate(() => { SWARM.state.view = "providers"; SWARM.render(); });
  await p.locator(box).check();
  await p.waitForFunction(() => __asked === 1 && document.querySelector('input[data-set="notifyWhenAway"]').checked);
  await p.evaluate(async () => { window.__hidden = false; await SWARM.runOrchestrator("two"); });
  assert.deepEqual(await p.evaluate(() => __sent), [], "the tab is in view");
  await p.evaluate(async () => { window.__hidden = true; await SWARM.runOrchestrator("three"); });
  assert.equal(await p.evaluate(() => __sent.length), 1);
});

test("notify: an automation's notice carries your own words, but not what a step produced", async (t) => {
  if (skip) return t.skip(skip);
  const p = await awayPage(t, { native: true });
  const sent = await p.evaluate(async () => {
    const run = async (message) => {
      const au = { id: "au-n", name: "Nightly", enabled: false, runs: [], nodes: [{ id: "a", type: "trigger", x: 0, y: 0, cfg: {} }, { id: "b", type: "set", x: 0, y: 0, cfg: { op: "text", value: "MODEL OUTPUT" } }, { id: "c", type: "notify", x: 0, y: 0, cfg: { message } }], edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }] };
      SWARM.automations().push(au); await SWARM.runAutomation(au, "manual"); SWARM.automations().pop();
    };
    await run("Tea is ready"); await run("Got: {{input}}"); return __sent;
  });
  assert.deepEqual(sent.map((n) => [n.title, n.body]), [["SWARM OS: Nightly", "Tea is ready"], ["SWARM OS: Nightly", "Open SWARM OS to read the notice."]]);
});

test("the app's own selfTest passes", async (t) => {
  if (skip) return t.skip(skip);
  const r = await page.evaluate(() => SWARM.selfTest());
  const failed = r.results.filter((x) => !x.pass);
  assert.deepEqual(failed, [], "selfTest failures:\n" + failed.map((f) => f.name + ": " + f.detail).join("\n"));
  assert.ok(r.pass > 40, "suspiciously few self-test checks: " + r.pass);
});


test("an HTML app streams into the dock and previews before it is finished", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.settings.requireDoD = false; SWARM.state.settings.useTools = false; SWARM.state.layout = "simple"; SWARM.render(); });
  let release; holdStream = new Promise((r) => { release = r; });
  t.after(() => { release(); holdStream = null; });
  await page.evaluate(() => { window.__run = SWARM.runOrchestrator("Build me a GAME: snake"); });
  // Mid-stream: the dock is open, the item is still being written, and the preview already has partial HTML.
  const mid = await page.waitForFunction(() => {
    const it = [...SWARM.LIVE.items.values()].find((x) => x.name === "snake.html");
    const f = document.querySelector("#artifactDock .dock-frame");
    if (!it || it.status !== "writing" || !f || !f.srcdoc || !/segment 3/.test(f.srcdoc)) return null;
    return { open: !document.querySelector("#artifactDock").hidden, len: it.content.length, card: !!document.querySelector('.art-card.writing[data-dock-open="snake.html"]') };
  }, null, { timeout: 20000, polling: 50 }).then((h) => h.jsonValue());
  assert.equal(mid.open, true);
  assert.equal(mid.card, true, "chat should show a writing card in place of the code");
  await page.screenshot({ path: path.join(outDir, "artifact-streaming.png") });
  release(); holdStream = null;
  await page.evaluate(() => window.__run);
  const end = await page.evaluate(() => {
    const a = SWARM.state.artifacts.find((x) => x.name === "snake.html");
    return { version: a && a.version, status: [...SWARM.LIVE.items.values()].find((x) => x.name === "snake.html").status,
             full: a && a.content.length, codeInChat: /segment 12/.test(document.querySelector("#messages").innerText) };
  });
  assert.ok(end.full > mid.len, "mid-stream preview should have been partial");
  assert.deepEqual({ version: end.version, status: end.status, codeInChat: end.codeInChat }, { version: 1, status: "done", codeInChat: false });
  // The finished game ran in the sandbox with a working localStorage stand-in.
  await page.waitForFunction(() => SWARM.LIVE.error === "STORAGE 1", null, { timeout: 10000 });
});

test("re-emitting the same file becomes version 2", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => SWARM.runOrchestrator("Make the GAME faster, AGAIN"));
  const v = await page.evaluate(() => SWARM.state.artifacts.filter((x) => x.name === "snake.html").map((x) => x.version));
  assert.deepEqual(v, [2, 1]);
  await page.waitForFunction(() => SWARM.LIVE.error === "STORAGE 2", null, { timeout: 10000 });
  const opts = await page.$$eval('#artifactDock [data-role="versions"] option', (o) => o.map((x) => x.textContent));
  assert.deepEqual(opts, ["v2 · latest", "v1"]);
  await page.screenshot({ path: path.join(outDir, "artifact-v2.png") });
  await page.click('#artifactDock [data-dock="view-code"]');
  await page.screenshot({ path: path.join(outDir, "artifact-code.png") });
  await page.click('#artifactDock [data-dock="view-preview"]');
});

test("a create_artifact tool call streams into the dock from its partial JSON", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.settings.useTools = true; window.__run2 = SWARM.runOrchestrator("TOOLART please"); });
  const mid = await page.waitForFunction(() => {
    const it = [...SWARM.LIVE.items.values()].find((x) => x.name === "notes.md");
    return it && it.status === "writing" && it.content.includes("item 3") ? it.content.length : null;
  }, null, { timeout: 20000, polling: 30 }).then((h) => h.jsonValue());
  await page.evaluate(() => window.__run2);
  const a = await page.evaluate(() => SWARM.state.artifacts.find((x) => x.name === "notes.md"));
  assert.ok(a, "tool call should have saved notes.md");
  assert.ok(a.content.length > mid, "the dock saw the content before the call finished");
  assert.match(a.content, /item 29 with "quotes" and \\u00e9 é/);
});

test("fence and partial-JSON parsers handle the edge cases", async (t) => {
  if (skip) return t.skip(skip);
  const r = await page.evaluate(() => {
    const f = SWARM.scanFences("a\n```html title=\"x.html\"\n<p>1</p>\n```\nb\n````md\n# T\n```js\ninner\n```\n````\n```jsx\nexport default function App(){");
    const p1 = SWARM.partialJsonField('{"name":"a.html","content":"line\\nnext \\"q\\" \\u00e9', "content");
    const p2 = SWARM.partialJsonField('{"content":"abc\\', "content");
    return { f: f.map((x) => [x.lang, x.title, x.closed, x.code]), p1, p2 };
  });
  assert.deepEqual(r.f, [["html", "x.html", true, "<p>1</p>"], ["md", "", true, "# T\n```js\ninner\n```"], ["jsx", "", false, "export default function App(){"]]);
  assert.deepEqual(r.p1, { value: 'line\nnext "q" é', closed: false });
  assert.deepEqual(r.p2, { value: "abc", closed: false });
});


test("regenerate keeps the previous answer as a version you can switch back to", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.settings.useTools = false; SWARM.state.settings.followUps = false; });
  await page.evaluate(() => SWARM.doAction("new-session"));
  await page.evaluate(() => SWARM.runOrchestrator("first ask"));
  const firstId = await page.evaluate(() => SWARM.state.sessions[0].messages.at(-1).id);
  await page.click(`[data-action="msg-regen"][data-msg="${firstId}"]`);
  await page.waitForFunction(() => !SWARM.RUN.active && SWARM.currentSession().messages.at(-1).versions?.length === 1, null, { timeout: 15000 });
  const nav = await page.locator(".msg.assistant .ver b").last().innerText();
  assert.equal(nav, "2/2");
  const id = await page.evaluate(() => SWARM.currentSession().messages.at(-1).id);
  await page.click(`[data-action="msg-ver"][data-dir="-1"][data-msg="${id}"]`);
  await page.waitForFunction(() => document.querySelector(".msg.assistant .ver b")?.textContent === "1/2");
  // The conversation sent onward uses the version on screen.
  assert.equal(await page.evaluate(() => SWARM.msgView(SWARM.currentSession().messages.at(-1)).index), 0);
  assert.equal(await page.evaluate(() => SWARM.currentSession().messages.length), 2, "regenerate must not add messages");
});

test("editing a user message resends from that point", async (t) => {
  if (skip) return t.skip(skip);
  const uid = await page.evaluate(() => SWARM.currentSession().messages[0].id);
  await page.click(`[data-action="msg-edit"][data-msg="${uid}"]`);
  await page.fill(`[data-edit-msg="${uid}"]`, "edited ask");
  // A background re-render while editing must not lose the edit.
  await page.evaluate(() => SWARM.render());
  assert.equal(await page.inputValue(`[data-edit-msg="${uid}"]`), "edited ask");
  seen.length = 0;
  await page.click(`[data-action="msg-edit-save"][data-msg="${uid}"]`);
  await page.waitForFunction(() => !SWARM.RUN.active && SWARM.currentSession().messages.length === 2 && SWARM.currentSession().messages[0].content === "edited ask", null, { timeout: 15000 });
  const last = await page.evaluate(() => SWARM.currentSession().messages[1].content);
  assert.match(last, /edited ask/);
});

test("chats drawer: search, pin, rename, archive, export and import", async (t) => {
  if (skip) return t.skip(skip);
  await page.click('[data-action="chats-toggle"]');
  await page.fill("#chatSearch", "edited");
  const rows = await page.locator(".chat-row .chat-open").allTextContents();
  const dbg = await page.evaluate(() => SWARM.state.sessions.map((x) => ({ t: x.title, n: x.messages.length, hit: x.messages.filter((m) => /edited/i.test(m.content)).map((m) => m.role + ":" + m.content.slice(0, 50)) })));
  assert.equal(rows.length, 1, "search should match message text: " + JSON.stringify({ rows, dbg }));
  assert.equal(await page.evaluate(() => document.activeElement.id), "chatSearch", "typing must keep focus in the search box");
  await page.fill("#chatSearch", "");
  const sid = await page.evaluate(() => SWARM.currentSession().id);
  await page.click(`.chat-row.active [data-action="chat-pin"]`);
  await page.waitForFunction(() => document.querySelector(".chat-group-h")?.textContent === "Pinned");
  assert.ok(await page.evaluate((id) => SWARM.state.sessions.find((x) => x.id === id).pinned, sid));
  await page.click(`.chat-row.active [data-action="chat-rename"]`);
  await page.fill("#renameInput", "Renamed chat");
  await page.keyboard.press("Enter");
  await page.waitForFunction((id) => SWARM.state.sessions.find((x) => x.id === id).title === "Renamed chat", sid);
  await page.click(`.chat-row.active [data-action="chat-export"]`);
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click('[data-action="chat-export-fmt"][data-fmt="json"]')]);
  const file = path.join(outDir, "chat-export.json");
  await dl.saveAs(file);
  const exported = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(exported.session.title, "Renamed chat");
  // Import it back as a new chat (Open WebUI's shape is accepted too).
  await page.setInputFiles("#importChat", file);
  await page.waitForFunction(() => SWARM.state.sessions.filter((x) => x.title === "Renamed chat").length === 2);
  await page.click(`.chat-row.active [data-action="chat-archive"]`);
  await page.waitForFunction(() => SWARM.state.sessions.some((x) => x.title === "Renamed chat" && x.archived));
  await page.click('.chats-drawer [data-action="chats-close"]');
});

test("a temporary chat is never written to storage", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => SWARM.doAction("new-temp-session"));
  await page.evaluate(() => SWARM.runOrchestrator("temporary ask"));
  const r = await page.evaluate(async () => {
    const id = SWARM.currentSession().id;
    const stored = await SWARM.DB.all("sessions");
    return { temp: SWARM.currentSession().temporary, stored: stored.some((x) => x.id === id), msgs: SWARM.currentSession().messages.length };
  });
  assert.deepEqual(r, { temp: true, stored: false, msgs: 2 });
});

test("math renders (or degrades) and money is not mistaken for math", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => SWARM.doAction("new-session"));
  await page.evaluate(() => SWARM.runOrchestrator("MATHTEST"));
  const r = await page.evaluate(() => {
    const b = [...document.querySelectorAll(".msg.assistant .bubble")].at(-1);
    return { raw: [...b.querySelectorAll(".math-raw, .katex")].map((x) => x.textContent), text: b.innerText };
  });
  assert.equal(r.raw.length, 2, "two math spans: " + JSON.stringify(r.raw));
  assert.match(r.text, /costs \$5 and \$10 today/);
});

test("code blocks run in a sandbox and show their output", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => SWARM.runOrchestrator("RUNTEST"));
  await page.locator('[data-run-code][data-lang="js"]').last().click();
  await page.waitForFunction(() => /sum 6[\s\S]*→ 3/.test([...document.querySelectorAll(".run-out pre")].map((x) => x.textContent).join("\n")), null, { timeout: 10000 });
  // The runner cannot reach this app (and so not the keys in its storage).
  const out = await page.evaluate(() => [...document.querySelectorAll(".run-out pre")].map((x) => x.textContent).join("\n"));
  assert.match(out, /isolated/);
  assert.doesNotMatch(out, /LEAK/);
});

test("markdown: code with $& and quotes is the same on screen, in Copy and in Run; pages stay clean", async (t) => {
  if (skip) return t.skip(skip);
  const code = "const s = \"$\" + 'a-b'.replace(/a/, '[$&]') + `$'`;\nconsole.log(s);";
  const r = await page.evaluate(async (code) => {
    const S = SWARM.state, at = new Date().toISOString(), keep = S.currentSessionId;
    const s = { id: "sess_md", title: "Markdown", created: at, updated: at, temporary: true, messages: [{ id: "md_u", role: "user", content: "q", created: at },
      { id: "md_a", role: "assistant", created: at, content: "Try:\n\n```js\n" + code + "\n```\n\n[x](javascript:alert(1)) <img src=x onerror=\"window.__xss=1\"> [y](https://a.b/\"onmouseover=\"window.__xss=1)\n\n1. a\n\n2. b\n\n| a | b |\n|--|--:|\n| 1 | 2 |" }] };
    S.sessions.unshift(s); S.currentSessionId = s.id; S.view = "orchestrator"; SWARM.render();
    const b = [...document.querySelectorAll(".msg.assistant .bubble")].pop();
    let copied = ""; const real = navigator.clipboard?.writeText; Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (x) => { copied = x } } });
    b.querySelector("[data-copy-code]").click(); b.querySelector("[data-run-code]").click();
    for (let k = 0; k < 100 && !/finished|failed/.test(b.querySelector(".run-out").textContent); k++) await new Promise((r) => setTimeout(r, 50));
    return { shown: b.querySelector("pre code").textContent, copied, out: b.querySelector(".run-out pre").textContent, links: [...b.querySelectorAll("a")].map((a) => a.getAttribute("href")), bad: b.querySelectorAll("img,[onmouseover],[onerror]").length + (window.__xss || 0), ol: b.querySelectorAll("ol").length, li: b.querySelectorAll("ol>li").length, right: getComputedStyle(b.querySelectorAll("td")[1]).textAlign };
  }, code);
  assert.deepEqual(r, { shown: code, copied: code, out: "$[a]-b$'", links: ["https://a.b/"], bad: 0, ol: 1, li: 2, right: "right" });
  await page.evaluate(() => { SWARM.state.sessions = SWARM.state.sessions.filter((x) => x.id !== "sess_md"); SWARM.state.currentSessionId = SWARM.state.sessions[0].id; SWARM.render() });
});

test("typing / opens the prompt library and fills in variables", async (t) => {
  if (skip) return t.skip(skip);
  await page.fill("#chatInput", "");
  await page.type("#chatInput", "/tod");
  await page.waitForSelector(".slash-pop:not([hidden]) button.sel");
  assert.match(await page.locator(".slash-pop button.sel").innerText(), /\/today/);
  await page.keyboard.press("Enter");
  const v = await page.inputValue("#chatInput");
  assert.match(v, /^Today is .+\. Give me a brief on $/);
  assert.ok(!v.includes("{{"), "variables should be filled");
  await page.fill("#chatInput", "");
});

test("a model preset sends its instructions to its base model", async (t) => {
  if (skip) return t.skip(skip);
  seen.length = 0;
  const r = await page.evaluate(async () => {
    SWARM.state.settings.presets = [{ id: "pirate-x1", name: "Pirate", base: "ollama:llama3.2:3b", system: "Talk like a pirate.", temperature: "0.1" }];
    const res = await SWARM.callModel([{ role: "user", content: "hi" }], { ref: "preset:pirate-x1", stream: false });
    return { content: res.content, ready: SWARM.providerReady("preset") };
  });
  assert.equal(r.ready, true);
  assert.equal(seen[0].model, "llama3.2:3b");
  assert.equal(seen[0].messages[0].role, "system");
  assert.equal(seen[0].messages[0].content, "Talk like a pirate.");
  assert.equal(seen[0].temperature, 0.1);
});

test("stopping one agent's call does not retry, fall back or count against the provider", async () => {
  const r = await page.evaluate(async () => {
    const real = window.fetch; let calls = 0;
    window.fetch = (url, init) => { calls++; return new Promise((_, no) => { const f = () => no(new DOMException("Aborted", "AbortError")); if (init?.signal?.aborted) f(); else init?.signal?.addEventListener("abort", f, { once: true }); }); };
    const ctl = new AbortController(), noted = () => SWARM.ROUTE_H.calls.length, before = noted();
    setTimeout(() => ctl.abort(), 80);
    try { await SWARM.callModel([{ role: "user", content: "stop test" }], { ref: SWARM.state.settings.orchestratorModel, signal: ctl.signal }); return { error: "it answered" }; }
    catch (e) { return { error: e.message, calls, noted: noted() - before }; }
    finally { window.fetch = real; }
  });
  assert.deepEqual(r, { error: "Stopped by user", calls: 1, noted: 0 });
});

test("follow-up suggestions appear under the latest reply and send on click", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.settings.followUps = true; });
  await page.evaluate(() => SWARM.runOrchestrator("tell me about snakes"));
  await page.waitForSelector(".followups .chip", { timeout: 10000 });
  assert.deepEqual(await page.locator(".followups .chip").allInnerTexts(), ["What about mobile?", "Show a code example", "Make it faster"]);
  await page.locator(".followups .chip").first().click();
  await page.waitForFunction(() => !SWARM.RUN.active && SWARM.currentSession().messages.some((m) => m.role === "user" && m.content === "What about mobile?"), null, { timeout: 15000 });
});

test("ratings feed a per-model leaderboard in Library", async (t) => {
  if (skip) return t.skip(skip);
  const id = await page.evaluate(() => SWARM.currentSession().messages.filter((m) => m.role === "assistant").at(-1).id);
  await page.click(`[data-action="msg-rate"][data-dir="1"][data-msg="${id}"]`);
  await page.waitForFunction((mid) => SWARM.currentSession().messages.find((m) => m.id === mid).rating === 1, id);
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "library"; SWARM.render(); });
  const txt = await page.locator(".stage").innerText();
  assert.match(txt, /Your ratings[\s\S]*llama3\.2:3b\s+1\s+0/);
  await page.screenshot({ path: path.join(outDir, "library.png") });
  await page.evaluate(() => { SWARM.state.layout = "simple"; SWARM.render(); });
});

test("the web app is installable: manifest, icons and a service worker", async (t) => {
  if (skip) return t.skip(skip);
  // As a phone browser sees it: no native pairing, fresh storage.
  const ctx = await browser.newContext();
  await ctx.route((u) => !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u.toString()), (r) => r.abort());
  const web = await ctx.newPage();
  await web.goto(bridge.url + "/");
  await web.waitForFunction(() => window.SWARM && SWARM.state.ready);
  const r = await web.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    const native = await (await fetch("/")).text();
    const man = await (await fetch(document.querySelector('link[rel="manifest"]').href)).json();
    const icon = await fetch(man.icons[0].src);
    return { sw: !!reg.active, name: man.name, display: man.display, icon: icon.status, html: native.length > 1000 };
  });
  assert.deepEqual(r, { sw: true, name: "SWARM OS", display: "standalone", icon: 200, html: true });
  // Inside the Mac app no service worker is registered.
  assert.equal(await page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())), false);
  await ctx.close();
});


test("MCP: connect over streamable HTTP, tools join the swarm, calls need approval unless trusted", async (t) => {
  if (skip) return t.skip(skip);
  const url = "http://127.0.0.1:" + mcp.address().port + "/mcp";
  await page.evaluate(async (u) => {
    SWARM.state.settings.mcpServers = [{ id: "m1", name: "weather", url: u, token: "tok-1", enabled: true, trusted: false }];
    await SWARM.mcpConnect(SWARM.state.settings.mcpServers[0], true);
  }, url);
  const names = await page.evaluate(() => SWARM.orchestratorTools().map((x) => x.function.name));
  assert.ok(names.includes("mcp__weather__get_weather"), names.join(","));
  assert.ok(names.includes("read_artifact") && names.includes("preview_artifact"));
  assert.equal(mcpLog[0].method, "initialize");
  assert.equal(mcpLog[0].auth, "Bearer tok-1");
  assert.equal(mcpLog.find((x) => x.method === "tools/list").session, "sess-42", "session id must be carried (read through the bridge)");
  // Untrusted: the call waits for a person, in the simple layout too.
  await page.evaluate(() => { SWARM.state.layout = "simple"; SWARM.render(); window.__mcp = SWARM.mcpCallTool("mcp__weather__get_weather", { city: "Oslo" }, "Test"); });
  await page.waitForSelector("[data-approve]");
  await page.click("[data-approve]");
  const r = await page.evaluate(() => window.__mcp);
  assert.deepEqual({ ok: r.ok, content: r.content }, { ok: true, content: "Sunny in Oslo" });
  // Trusted: no prompt.
  const r2 = await page.evaluate(() => { SWARM.state.settings.mcpServers[0].trusted = true; return SWARM.mcpCallTool("mcp__weather__get_weather", { city: "Rome" }); });
  assert.equal(r2.content, "Sunny in Rome");
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "tools"; SWARM.render(); });
  await page.screenshot({ path: path.join(outDir, "tools-mcp.png") });
  await page.evaluate(() => { SWARM.state.layout = "simple"; SWARM.render(); });
});

test("judge panel: three judges, the median score and the majority decide", async (t) => {
  if (skip) return t.skip(skip);
  const v = await page.evaluate(async () => {
    Object.assign(SWARM.state.settings, { judgeFanout: 3, judgeModel: "ollama:judge-a", verifierModel: "ollama:judge-b", defaultAgentModel: "ollama:judge-c", jevJudging: false });
    const r = await SWARM.judgePanel("some work", "be good", "ollama:judge-a");
    Object.assign(SWARM.state.settings, { judgeFanout: 1, verifierModel: "ollama:llama3.2:3b", defaultAgentModel: "ollama:llama3.2:3b", judgeModel: "ollama:llama3.2:3b" });
    return r;
  });
  assert.equal(v.score, 80);
  assert.equal(v.accepted, true);
  assert.deepEqual(v.panel.map((p) => [p.model, p.score]), [["ollama:judge-a", 90], ["ollama:judge-b", 80], ["ollama:judge-c", 20]]);
});

test("web source policy blocks and allows by domain", async (t) => {
  if (skip) return t.skip(skip);
  const r = await page.evaluate(async () => {
    const S = SWARM.state.settings;
    S.webBlockDomains = "example.com"; S.webAllowDomains = "";
    const a = [SWARM.domainAllowed("https://sub.example.com/x"), SWARM.domainAllowed("https://notexample.com/")];
    const f = await SWARM.fetchUrl("https://example.com/page");
    S.webBlockDomains = ""; S.webAllowDomains = "github.com, arxiv.org";
    const b = [SWARM.domainAllowed("https://github.com/a"), SWARM.domainAllowed("https://docs.github.com/"), SWARM.domainAllowed("https://reddit.com/")];
    S.webAllowDomains = "";
    return { a, b, f };
  });
  assert.deepEqual(r.a, [false, true]);
  assert.deepEqual(r.b, [true, true, false]);
  assert.equal(r.f.ok, false);
  assert.match(r.f.error, /source policy/);
});

test("agents can read and show artifacts; request preview and diagnostics work", async (t) => {
  if (skip) return t.skip(skip);
  const r = await page.evaluate(async () => {
    const read = SWARM.artifactTool("read_artifact", { name: "snake.html" });
    const show = SWARM.artifactTool("preview_artifact", { name: "snake.html" });
    const miss = SWARM.artifactTool("read_artifact", { name: "nope.xyz" });
    const pv = SWARM.requestPreview("ollama:llama3.2:3b");
    const d = await SWARM.diagnostics();
    return { read: [read.ok, read.version, read.content.includes("<canvas")], show: show.ok, active: SWARM.LIVE.active, miss: miss.ok, curl: pv.curl, diag: d.map((x) => x.k) };
  });
  assert.deepEqual(r.read, [true, 2, true]);
  assert.equal(r.show, true); assert.equal(r.active, "snake.html"); assert.equal(r.miss, false);
  assert.match(r.curl, /127\.0\.0\.1:11434\/v1\/chat\/completions/);
  assert.match(r.curl, /"model":"llama3\.2:3b"/);
  assert.ok(r.diag.includes("Storage") && r.diag.includes("Bridge"));
});

test("Design Studio: wallpaper, texture and button styles apply", async (t) => {
  if (skip) return t.skip(skip);
  const d = await page.evaluate(() => {
    SWARM.state.view = "studio";
    const k = { ...SWARM.state.skin, wallpaper: "aurora", texture: "grid", buttonStyle: "neon", buttonShape: "pill" };
    SWARM.applySkin(k, false);
    const h = document.documentElement.dataset;
    const out = { w: h.wallpaper, t: h.texture, b: h.buttons, s: h.shape, bg: getComputedStyle(document.body, "::before").backgroundImage.slice(0, 15) };
    SWARM.applySkin({ ...k, wallpaper: "none", texture: "none", buttonStyle: "glass", buttonShape: "soft" }, false);
    return out;
  });
  assert.deepEqual({ w: d.w, t: d.t, b: d.b, s: d.s }, { w: "aurora", t: "grid", b: "neon", s: "pill" });
  assert.match(d.bg, /radial-gradient/);
});


test("themes: clicking a theme really changes the colours on screen", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "studio"; SWARM.applySkin({ ...SWARM.state.skin, base: "forge" }, false); SWARM.render(); });
  const read = () => page.evaluate(() => { const cs = getComputedStyle(document.documentElement); return { bg: cs.getPropertyValue("--bg").trim(), accent: cs.getPropertyValue("--accent").trim(), text: cs.getPropertyValue("--text").trim(), body: getComputedStyle(document.body).backgroundImage, scheme: cs.colorScheme }; });
  const before = await read();
  await page.click('[data-skin-base="terminal"]');
  const term = await read();
  assert.notEqual(term.bg, before.bg, "background did not change");
  assert.notEqual(term.accent, before.accent, "accent did not change");
  assert.notEqual(term.body, before.body, "page background did not repaint");
  await page.click('[data-skin-base="paper"]');
  const paper = await read();
  assert.equal(paper.scheme, "light");
  assert.ok(SWARM_luma(paper.bg) > 0.8 && SWARM_luma(paper.text) < 0.3, "light theme is not light: " + JSON.stringify(paper));
  // Every theme swatch previews its own colours, not the current theme's.
  const fills = await page.$$eval("[data-skin-base] b", (bs) => bs.map((b) => b.getAttribute("style")));
  assert.equal(new Set(fills).size, fills.length, "swatches look identical");
  // The command palette path works too, and the choice survives a reload of the skin.
  await page.evaluate(() => { SWARM.applySkin({ ...SWARM.state.skin, base: "forge", ...SWARM.THEME_PALETTES.forge }, false); SWARM.render(); });
});
function SWARM_luma(h) { const n = parseInt(String(h).replace("#", "").padEnd(6, "0").slice(0, 6), 16); return (0.299 * (n >> 16 & 255) + 0.587 * (n >> 8 & 255) + 0.114 * (n & 255)) / 255; }

test("critique & revise: an independent review rewrites an answer with real defects", async (t) => {
  if (skip) return t.skip(skip);
  seen.length = 0;
  await page.evaluate(() => { Object.assign(SWARM.state.settings, { critiqueRevise: true, followUps: false, useTools: false, requireDoD: false, judgeCriteria: "Treat unsupported numbers as defects." }); SWARM.doAction("new-session"); });
  await page.evaluate(() => SWARM.runOrchestrator("REVIEWME please"));
  const m = await page.evaluate(() => { const x = SWARM.currentSession().messages.at(-1); return { content: x.content, audit: x.audit } });
  assert.equal(m.content, "REVISED ANSWER: uptime claim removed.");
  assert.equal(m.audit.revised, true);
  assert.equal(m.audit.defects.length, 2);
  assert.match(await page.locator(".msg.assistant details.audit summary").last().innerText(), /Revised after an independent review · 2 defect/);
  await page.evaluate(() => { SWARM.state.settings.critiqueRevise = false; });
});

test("work board is built from the answer's task lists and cards move between lanes", async (t) => {
  if (skip) return t.skip(skip);
  const b = await page.evaluate(() => SWARM.boardFromText("Intro\n## Next steps\n- Write the migration plan\n1. Add load tests\n- [x] Pick a database\n## Background\n- not a task at all here"));
  assert.deepEqual(b.map((c) => [c.text, c.lane]), [["Write the migration plan", "Backlog"], ["Add load tests", "Backlog"], ["Pick a database", "Done"]]);
  await page.evaluate(() => { const sw = SWARM.state.swarms[0]; sw.finalText = "## Tasks\n- Ship it\n- Test it"; SWARM.state.currentSwarmId = sw.id; SWARM.state.layout = "advanced"; SWARM.state.view = "swarm"; SWARM.render(); });
  await page.click('[data-action="board-gen"]');
  await page.waitForSelector(".board-card");
  await page.locator('.board-card [data-action="board-move"][data-dir="1"]').first().click();
  await page.waitForFunction(() => SWARM.state.swarms[0].board.some((c) => c.lane === "Doing"));
  await page.evaluate(() => { SWARM.state.layout = "simple"; SWARM.render(); });
});

test("minimum-admitted gate and judge house rules reach the swarm", async (t) => {
  if (skip) return t.skip(skip);
  seen.length = 0;
  const r = await page.evaluate(async () => {
    Object.assign(SWARM.state.settings, { minAccepted: 3, judgeEnabled: true, jevJudging: false, judgeFanout: 1 });
    const res = await SWARM.dispatchTool("spawn_swarm", { agents: [{ role: "researcher", task: "look into it" }], judge: true }, SWARM.state.swarms[0]);
    SWARM.state.settings.minAccepted = 0;
    return res;
  });
  assert.equal(r.admission_gate?.minimum, 3);
  assert.ok(r.admission_gate.accepted < 3);
  const judgeCall = seen.find((b) => /strict independent judge/.test(b.messages[0].content));
  assert.match(judgeCall.messages[1].content, /HOUSE RULES \(always apply\):\nTreat unsupported numbers as defects\./);
});

test("long chats are trimmed to the context budget, newest turns kept whole", async (t) => {
  if (skip) return t.skip(skip);
  const r = await page.evaluate(() => {
    const h = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: String(i).repeat(5000) }));
    const out = SWARM.compressHistory(h, 20000);
    return { trimmed: out.trimmed, total: out.history.reduce((n, m) => n + m.content.length, 0), last4: out.history.slice(-4).every((m) => m.content.length === 5000), untouched: SWARM.compressHistory(h, 1e6).trimmed };
  });
  assert.ok(r.trimmed >= 6 && r.total <= 26000 && r.last4 && r.untouched === 0, JSON.stringify(r));
});

test("local workspace scan finds secrets and risky code without a model; file → chat", async (t) => {
  if (skip) return t.skip(skip);
  seen.length = 0;
  await page.evaluate(() => {
    SWARM.state.files.push({ id: "f1", name: "app.js", path: "src/app.js", language: "javascript", size: 120, text: "const x = 1;\nconst api_key = \"sk-live-abcdefghijklmnop12345\";\nel.innerHTML = userInput;\nfetch('http://example.com/data')" });
    SWARM.state.layout = "advanced"; SWARM.state.view = "workspace"; SWARM.render();
  });
  await page.click('[data-action="local-scan"]');
  await page.waitForFunction(() => SWARM.state.localScan);
  const f = await page.evaluate(() => SWARM.state.localScan.findings.map((x) => [x.severity, x.type, x.line]));
  assert.deepEqual(f.slice(0, 3), [["high", "secret-pattern", 2], ["high", "known-token-format", 2], ["medium", "risky-code", 3]]);
  assert.equal(seen.length, 0, "a local scan must not call a model");
  assert.ok(await page.evaluate(() => !JSON.stringify(SWARM.state.localScan).includes("abcdefghijklmnop12345")), "evidence must be redacted");
  await page.click('[data-action="file-to-chat"][data-file="f1"]');
  assert.match(await page.inputValue("#chatInput"), /^Review src\/app\.js for correctness/);
  await page.fill("#chatInput", "");
});

test("telemetry shows risk signals and exports the graph; runs import back", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "monitor"; SWARM.render(); });
  assert.match(await page.locator(".stage").innerText(), /Risk signals[\s\S]*High[\s\S]*What the graph is made of/i);
  const [dl] = await Promise.all([page.waitForEvent("download"), page.click('[data-action="export-graph"]')]);
  const g = JSON.parse(fs.readFileSync(await dl.path(), "utf8"));
  assert.ok(Array.isArray(g.nodes) && g.nodes.length > 0);
  const before = await page.evaluate(() => SWARM.state.swarms.length);
  const file = path.join(outDir, "run-export.json");
  fs.writeFileSync(file, JSON.stringify(await page.evaluate(() => SWARM.state.swarms[0])));
  await page.evaluate(() => { SWARM.state.view = "runs"; SWARM.render(); });
  await page.setInputFiles("#importRun", file);
  await page.waitForFunction((n) => SWARM.state.swarms.length === n + 1, before);
  await page.evaluate(() => { SWARM.state.layout = "simple"; SWARM.render(); });
});

test("an artifact snapshot can be attached to the chat for a vision model", async (t) => {
  if (skip) return t.skip(skip);
  const r = await page.evaluate(async () => {
    SWARM.doAction("new-session");
    SWARM.liveFromText("snaptest", "```html title=\"card.html\"\n<!doctype html>\n<html><body>\n<h1 style=\"color:#123\">Hello card</h1>\n</body></html>\n```", { sessionId: SWARM.currentSession().id });
    SWARM.LIVE.active = "card.html";
    SWARM.state.pendingAttachments.length = 0;
    await SWARM.doAction("noop");
    return true;
  });
  await page.click('#artifactDock [data-dock="snap-chat"]');
  await page.waitForFunction(() => SWARM.state.pendingAttachments.length === 1, null, { timeout: 10000 });
  const a = await page.evaluate(() => SWARM.state.pendingAttachments[0]);
  assert.equal(a.name, "card.png"); assert.equal(a.type, "image/png");
  assert.match(a.dataUrl, /^data:image\/png;base64,/);
  await page.evaluate(() => { SWARM.state.pendingAttachments.length = 0; SWARM.render(); });
});

test("shell: seven groups, the menu collapses and expands, sub-tabs and shortcuts switch views", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { localStorage.setItem("swarmos.side", "expanded"); SWARM.state.groupLast = {}; SWARM.state.layout = "advanced"; SWARM.state.view = "orchestrator"; SWARM.render(); });
  assert.equal(await page.locator(".side [data-gnav]").count(), 7);
  const wide = await page.locator(".side").evaluate((e) => e.getBoundingClientRect().width);
  await page.click('.side [data-action="side-toggle"]');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.side), "collapsed");
  const narrow = await page.locator(".side").evaluate((e) => e.getBoundingClientRect().width);
  assert.ok(narrow < 80 && wide > 180, `menu did not get out of the way: ${wide} → ${narrow}`);
  await page.keyboard.press("Control+b");
  assert.equal(await page.evaluate(() => document.documentElement.dataset.side), "expanded");
  await page.click('.side [data-gnav="activity"]');
  assert.equal(await page.evaluate(() => SWARM.state.view), "activity");
  assert.deepEqual(await page.locator(".subtabs [data-subtab]").evaluateAll((b) => b.map((x) => x.dataset.subtab)), ["activity", "usage", "monitor", "trace", "evals", "runs"]);
  await page.click('.subtabs [data-subtab="evals"]');
  assert.equal(await page.evaluate(() => SWARM.state.view), "evals");
  await page.keyboard.press("Control+3");
  assert.equal(await page.evaluate(() => SWARM.state.view), "artifacts");
  // The composer is on screen without scrolling.
  await page.evaluate(() => { SWARM.state.view = "orchestrator"; SWARM.render(); });
  const box = await page.locator("#chatInput").boundingBox();
  assert.ok(box && box.y + box.height <= 960, "composer is below the fold: " + JSON.stringify(box));
});

test("audit log: every model call is time-stamped, linked, live-highlighted and exportable", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.doAction("new-session"); SWARM.state.settings.requireDoD = false; SWARM.state.settings.useTools = false; SWARM.state.layout = "advanced"; SWARM.state.view = "orchestrator"; SWARM.render(); });
  const before = await page.evaluate(() => SWARM.state.events.length);
  await page.fill("#chatInput", "AUDITME please");
  await page.click('[data-action="send"]');
  // While the run is working the Chat group glows.
  await page.waitForFunction(() => document.querySelector('.side [data-gnav="chat"]')?.classList.contains("live"), null, { timeout: 10000 });
  await page.waitForFunction(() => !SWARM.RUN.active, null, { timeout: 20000 });
  const e = await page.evaluate((n) => { const s = SWARM.currentSession().id; return SWARM.state.events.slice(0, SWARM.state.events.length - n).find((x) => x.type === "model" && x.refs?.session === s && x.refs?.role === "orchestrator"); }, before);
  assert.ok(e, "no audited model call for this session");
  assert.match(e.created, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.ok(e.started && e.ms >= 0 && e.model && e.url, "missing timing/model/url: " + JSON.stringify(e));
  assert.match(e.detail.prompt, /AUDITME/);
  await page.evaluate(() => { SWARM.state.auditFilter = { kind: "model" }; SWARM.state.view = "activity"; SWARM.render(); });
  assert.ok(await page.locator(".audit-row").count() >= 1);
  const csv = await page.evaluate(() => SWARM.auditCsv(SWARM.auditRows()));
  assert.match(csv.split("\n")[0], /^created,started,ms,type,level,ok,label,model/);
  assert.match(csv, /AUDITME|ollama/);
  // A link in the log goes straight to the session it belongs to.
  await page.click(`.audit-row >> nth=0`);
  await page.click(`.audit-row[open] [data-goto^="session:"] >> nth=0`);
  assert.equal(await page.evaluate(() => SWARM.state.view), "orchestrator");
  // Pulses light the group that owns the action, and mark it unseen elsewhere.
  await page.evaluate(() => SWARM.pulse("dreams"));
  assert.ok(await page.locator('.side [data-gnav="memory"]').evaluate((b) => b.classList.contains("live") && !b.querySelector(".badge").hidden));
  await page.evaluate(() => { SWARM.state.auditFilter = {}; });
});

test("memory: core memory reaches every prompt; facts are extracted, merged and recalled", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.view = "memory"; SWARM.state.layout = "advanced"; SWARM.render(); });
  await page.fill("#core-human", "My name is Chris. I build agent harnesses.");
  await page.evaluate(() => { SWARM.state.settings.memoryExtract = true; SWARM.doAction("new-session"); SWARM.state.view = "orchestrator"; SWARM.render(); });
  seen.length = 0;
  await page.fill("#chatInput", "I prefer TypeScript over Python for all examples. Write a hello world.");
  await page.click('[data-action="send"]');
  await page.waitForFunction(() => SWARM.state.memories.some((m) => /TypeScript/.test(m.text) && m.kind === "preference"), null, { timeout: 20000 });
  const sys = String(seen.find((b) => b.stream)?.messages[0].content || "");
  assert.match(sys, /<human>\nMy name is Chris/);
  const mems = await page.evaluate(() => SWARM.state.memories.filter((m) => /TypeScript/.test(m.text)).map((m) => ({ kind: m.kind, source: m.source })));
  assert.ok(mems.length >= 1 && mems.length <= 2, "near-duplicates should merge: " + JSON.stringify(mems));
  const recall = await page.evaluate(() => SWARM.memoryPromptFor("show me examples in typescript"));
  assert.match(recall, /RELEVANT LONG-TERM MEMORY[\s\S]*TypeScript/);
  const r = await page.evaluate(() => SWARM.saveMemory("Prefers TypeScript for all code examples.", { kind: "preference" }));
  assert.notEqual(r.op, "add", "an equivalent memory must not be stored twice");
  assert.ok(await page.evaluate(() => SWARM.state.events.some((e) => e.type === "memory")));
  await page.evaluate(() => { SWARM.state.settings.memoryExtract = false; });
});

test("Dreaming: ideas from the local model land in Dreaming and go to the chat on request", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "dreams"; SWARM.render(); });
  await page.click('[data-action="dream-now"]');
  await page.waitForFunction(() => SWARM.state.memories.filter((m) => m.kind === "dream").length >= 2, null, { timeout: 15000 });
  const d = await page.evaluate(() => SWARM.state.memories.find((m) => m.kind === "dream"));
  assert.match(d.source, /^dream:ollama/);
  await page.evaluate(() => SWARM.render());
  await page.click('[data-action="dream-chat"] >> nth=0');
  assert.equal(await page.evaluate(() => SWARM.state.view), "orchestrator");
  assert.match(await page.inputValue("#chatInput"), /→ Next:/);
  await page.fill("#chatInput", "");
});

test("Elephant–Goldfish: Goldfish see only the document, a Security Goldfish reviews, the verdict is parsed", async (t) => {
  if (skip) return t.skip(skip);
  seen.length = 0;
  const run = await page.evaluate(() => SWARM.runWorkflow("egm", "Add webhook delivery with retries and idempotency."));
  assert.equal(run.status, "done", run.error);
  assert.equal(run.verdict, "GO WITH CHANGES");
  const review = run.stages.find((s) => s.id === "review");
  assert.equal(review.outputs.length, 6);
  assert.ok(review.outputs.some((o) => /Security Goldfish/.test(o.who)));
  const goldfish = seen.filter((b) => /You are a Goldfish/.test(b.messages[0]?.content || ""));
  assert.ok(goldfish.length >= 10, "panel calls missing: " + goldfish.length);
  for (const b of goldfish) {
    assert.equal(b.messages.length, 2, "a Goldfish must get a fresh context");
    assert.ok(!b.messages.some((m) => m.role === "assistant"), "a Goldfish saw conversation history");
  }
  assert.ok(seen.some((b) => /You review for security only/.test(b.messages[0]?.content || "") && /Mode: REVIEW/.test(b.messages[1]?.content || "")));
  const arts = await page.evaluate((id) => SWARM.state.artifacts.filter((a) => a.pipelineId === id).map((a) => a.name), run.id);
  assert.ok(arts.some((n) => /concepts_brief\.md$/.test(n)) && arts.some((n) => /design_draft\.md$/.test(n)) && arts.some((n) => /design_review\.md$/.test(n)), JSON.stringify(arts));
  await page.evaluate((id) => { SWARM.state.selectedPipeline = id; SWARM.state.layout = "advanced"; SWARM.state.view = "workflows"; SWARM.render(); }, run.id);
  assert.match(await page.locator(".stage").innerText(), /GO WITH CHANGES[\s\S]*No rate limit on webhook retries/);
});

test("software factory pauses at the human gate and finishes only when approved", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { window.__fac = SWARM.runWorkflow("factory", "The export button downloads an empty file when the list is filtered."); SWARM.state.view = "workflows"; });
  await page.waitForFunction(() => SWARM.WF.gate, null, { timeout: 20000 });
  await page.evaluate(() => SWARM.render());
  await page.click('[data-action="wf-approve"]');
  const run = await page.evaluate(() => window.__fac);
  assert.equal(run.status, "done");
  assert.equal(run.verdict, "approved");
  assert.equal(run.stages.find((s) => s.id === "verify").verdict.verdict, "pass");
  assert.ok(await page.evaluate((id) => SWARM.state.events.some((e) => e.type === "approval" && e.refs?.pipeline === id && e.ok === true), run.id));
});

test("evals: models are scored per case and the results are graphed", async (t) => {
  if (skip) return t.skip(skip);
  const ref = await page.evaluate(() => SWARM.state.settings.orchestratorModel);
  const run = await page.evaluate((ref) => SWARM.runEvals([ref], SWARM.parseEvalCases("What is 17 * 23? Answer with the number only. | 391 | exact\nName the capital of Australia. | Canberra | contains\nName the capital of Australia. | ^Sydney$ | regex")), ref);
  assert.equal(run.status, "done");
  assert.deepEqual(run.results.map((r) => r.ok).sort(), [false, true, true]);
  assert.equal(run.summary[0].pass, 2);
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "evals"; SWARM.render(); });
  assert.ok(await page.locator(".eval-model .hbar").count() >= 4);
});

test("skill packs: browse a pack on GitHub and import skills with their license", async (t) => {
  if (skip) return t.skip(skip);
  await page.route("https://api.github.com/repos/addyosmani/agent-skills/contents/skills", (r) => r.fulfill({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify([{ name: "test-driven-development", type: "dir" }, { name: "code-review-and-quality", type: "dir" }, { name: "README.md", type: "file" }]) }));
  await page.route("https://raw.githubusercontent.com/addyosmani/agent-skills/HEAD/skills/**", (r) => r.fulfill({ status: 200, contentType: "text/plain", headers: { "Access-Control-Allow-Origin": "*" }, body: "---\nname: test-driven-development\ndescription: Write the failing test first.\n---\n# TDD\nRed, green, refactor." }));
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "skills"; SWARM.render(); });
  await page.click('[data-action="pack-browse"][data-pack="agent-skills"]');
  await page.waitForSelector('[data-pack-item="test-driven-development"]');
  assert.equal(await page.locator("[data-pack-item]").count(), 2, "files are not skills");
  await page.check('[data-pack-item="test-driven-development"]');
  await page.click('[data-action="pack-import"]');
  await page.waitForFunction(() => SWARM.state.skills.some((s) => s.slug === "test-driven-development" && s.license === "MIT"), null, { timeout: 10000 });
  const sk = await page.evaluate(() => SWARM.state.skills.find((s) => s.slug === "test-driven-development"));
  assert.equal(sk.source, "addyosmani/agent-skills");
  assert.match(sk.body, /Red, green, refactor/);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("every view fits a phone: no sideways scrolling, menu becomes a drawer", async (t) => {
  if (skip) return t.skip(skip);
  await page.setViewportSize({ width: 390, height: 844 });
  const bad = await page.evaluate(async () => {
    const out = [];
    SWARM.state.layout = "advanced";
    // Folder names can be long and have nowhere to break, as macOS temporary folders do.
    SWARM.state.bridge.terminalRoot = "/private/var/folders/" + "x".repeat(90) + "/work";
    for (const v of SWARM.VIEWS.map((x) => x.id)) {
      SWARM.state.view = v; SWARM.render();
      await new Promise((r) => setTimeout(r, 30));
      if (document.documentElement.scrollWidth > innerWidth + 1) {
        const off = [...document.querySelectorAll("#app *")].find((el) => el.getBoundingClientRect().right > innerWidth + 1 && !el.closest(".subtabs") && !(el.parentElement && el.parentElement.getBoundingClientRect().right > innerWidth + 1));
        out.push(v + ":" + document.documentElement.scrollWidth + " " + (off ? off.tagName.toLowerCase() + "." + [...off.classList].join(".") + " «" + (off.textContent || "").trim().slice(0, 30) + "»" : ""));
      }
    }
    return out;
  });
  assert.deepEqual(bad, []);
  // On a phone the artifact dock is a full-screen sheet; close it to reach the nav.
  if (await page.locator('#artifactDock:not([hidden]) [data-dock="close"]').count()) await page.click('#artifactDock [data-dock="close"]');
  // A background re-render in the middle of a tap must not swallow the tap.
  const more = await page.locator('.mobile-nav [data-action="side-open"]').boundingBox();
  await page.mouse.move(more.x + more.width / 2, more.y + more.height / 2);
  await page.mouse.down();
  await page.evaluate(() => SWARM.render());
  await page.mouse.up();
  const opened = await page.waitForFunction(() => document.documentElement.dataset.side === "drawer", null, { timeout: 3000 }).then(() => true, () => false);
  if (!opened) {
    const diag = await page.evaluate(() => { const b = document.querySelector('.mobile-nav [data-action="side-open"]'); const r = b?.getBoundingClientRect(); const at = r && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return { layout: SWARM.state.layout, view: SWARM.state.view, drawer: SWARM.state.sideDrawer, side: document.documentElement.dataset.side, dock: !document.getElementById("artifactDock")?.hidden, dockClass: document.getElementById("artifactDock")?.className, at: at && (at.tagName + "." + at.className + "#" + at.id), rect: r && [r.x, r.y, r.width, r.height] }; });
    assert.fail("drawer did not open: " + JSON.stringify(diag));
  }
  await page.screenshot({ path: path.join(outDir, "phone-drawer.png") });
  await page.click('.side [data-gnav="build"]');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.side !== "drawer" && SWARM.GROUPS.find((g) => g.id === "build").views.includes(SWARM.state.view)), true, "picking a section closes the drawer and opens it");
  await page.setViewportSize({ width: 1440, height: 960 });
});

/* Everything on screen must be reachable. The document never gets a scrollbar when a container clips its
   children, so scrollWidth alone misses a cut-off bubble: measure each element against the window and
   against every ancestor that hides its overflow. Returns one line per offender. */
function cutOff() {
  const out = [], W = innerWidth, seen = new Set();
  for (const el of document.querySelectorAll("#app *, #artifactDock:not([hidden]) *")) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || el.closest("svg")?.parentElement?.closest("svg") || getComputedStyle(el).visibility === "hidden") continue;
    let box = { left: 0, right: W }, why = "the window", scrolls = false;
    for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      const cs = getComputedStyle(a), ar = a.getBoundingClientRect();
      if (/auto|scroll/.test(cs.overflowX) && a.scrollWidth > a.clientWidth + 1) { scrolls = true; break }   // reachable by scrolling this box
      if (cs.textOverflow === "ellipsis") { scrolls = true; break }                                          // shortened on purpose
      if (cs.overflowX !== "visible") { if (ar.left > box.left) box.left = ar.left; if (ar.right < box.right) { box.right = ar.right; why = "." + [...a.classList].join(".") } }
      if (cs.position === "fixed") break;
    }
    if (scrolls || (r.left >= box.left - 1.5 && r.right <= box.right + 1.5)) continue;
    const name = el.tagName.toLowerCase() + "." + [...el.classList].join(".");
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(`${name} ${Math.round(r.left)}..${Math.round(r.right)} cut by ${why} ${Math.round(box.left)}..${Math.round(box.right)}`);
  }
  if (document.scrollingElement.scrollWidth > W + 1) out.push(`page ${document.scrollingElement.scrollWidth} wide in ${W}`);
  return out.slice(0, 6);
}
const DESK_SIZES = [[1024, 768], [1280, 600], [1280, 720], [1366, 768], [1440, 900], [1536, 864], [1728, 1117], [1920, 1080], [2560, 1440], [3440, 1440]];

test("simple window: nothing is cut off at the sides on laptops and large screens", async (t) => {
  if (skip) return t.skip(skip);
  const before = await page.evaluate(() => ({ layout: SWARM.state.layout, dock: SWARM.LIVE.open, w: getComputedStyle(document.documentElement).getPropertyValue("--dock-w"), saved: SWARM.currentSession().messages }));
  await page.evaluate(() => {
    const long = "x".repeat(300), s = SWARM.currentSession(), at = new Date().toISOString();
    const cols = Array.from({ length: 12 }, (_, i) => "Column " + i);
    SWARM.state.layout = "simple"; SWARM.LIVE.open = false;
    s.messages = [
      { id: "cut_u", role: "user", content: "Look at https://example.com/" + "path/".repeat(60), created: at },
      { id: "cut_a", role: "assistant", content: "A paragraph.\n\n```js\nconst a = \"" + long + "\";\n```\n\n| " + cols.join(" | ") + " |\n|" + cols.map(() => "---").join("|") + "|\n| " + cols.map((c) => c + " value").join(" | ") + " |\n\n" + long, created: at },
    ];
    SWARM.state.approvalQueue.push({ id: "cut_1", tool: "run_command", args: { command: "/private/var/folders/" + long }, agent: "Coder", at, resolve() {} }, { id: "cut_2", tool: "run_command", args: {}, agent: "Coder", at, resolve() {} });
    SWARM.render();
  });
  const bad = [];
  const look = async (label) => {
    for (const [width, height] of DESK_SIZES) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => { SWARM.render(); return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))) });
      for (const b of await page.evaluate(cutOff)) bad.push(`${label} @${width}: ${b}`);
      // The bars reach both edges of the space they are given, and the chat column sits in the middle of it.
      const g = await page.evaluate(() => {
        const q = (x) => document.querySelector(x).getBoundingClientRect(), app = q("#app"), input = q(".simple-input"), msg = q('.simple .msg.assistant .bubble');
        return { app: [app.left, app.right], bar: [q(".simple-bar").left, q(".simple-bar").right], comp: [q(".simple-composer").left, q(".simple-composer").right], off: Math.abs((input.left - app.left) - (app.right - input.right)), align: Math.max(Math.abs(input.left - msg.left), Math.abs(input.right - q('#messages>.msg.assistant').right)), chat: app.width };
      });
      if (Math.abs(g.bar[0] - g.app[0]) > 1 || Math.abs(g.bar[1] - g.app[1]) > 1) bad.push(`${label} @${width}: top bar ${g.bar.map(Math.round)} stops short of ${g.app.map(Math.round)}`);
      if (Math.abs(g.comp[0] - g.app[0]) > 1 || Math.abs(g.comp[1] - g.app[1]) > 1) bad.push(`${label} @${width}: composer ${g.comp.map(Math.round)} stops short of ${g.app.map(Math.round)}`);
      if (g.off > 2) bad.push(`${label} @${width}: composer is ${Math.round(g.off)}px off centre`);
      if (g.align > 2) bad.push(`${label} @${width}: messages and composer do not line up (${Math.round(g.align)}px)`);
      const over = await page.evaluate(() => { const b = document.querySelector(".simple .chat-bar")?.getBoundingClientRect(), m = document.querySelector(".simple-main").getBoundingClientRect(); return b && b.bottom > m.top + 1 ? Math.round(b.bottom - m.top) : 0 });
      if (over) bad.push(`${label} @${width}: the find bar covers ${over}px of the messages`);
      if (g.chat < 340) bad.push(`${label} @${width}: only ${Math.round(g.chat)}px left for the chat`);
    }
  };
  await look("chat");
  await page.screenshot({ path: path.join(outDir, "simple-wide.png") });
  await page.evaluate(() => { SWARM.state.artifacts.unshift({ id: "cut_art", sessionId: SWARM.currentSession().id, source: "chat", name: "cut.html", language: "html", content: "<!doctype html><p>hello</p>", created: new Date().toISOString(), version: 1, history: [] }); SWARM.LIVE.active = "cut_art"; SWARM.dockOpen(true) });
  await page.waitForSelector("#artifactDock:not([hidden])", { timeout: 5000 });
  assert.equal(await page.evaluate(() => document.body.classList.contains("dock-open")), true, "the dock is really open for this part");
  await look("dock open");
  // A dock dragged wide on a big monitor must still leave room for the chat on a laptop.
  await page.evaluate(() => document.documentElement.style.setProperty("--dock-w", "2000px"));
  await look("dock dragged to 2000px");
  // Three long requests and a draft still leave room to read, and every answer can be reached: alone, and beside that dock.
  const room = async (label, sizes) => {
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      const r = await page.evaluate(async () => {
        const two = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); SWARM.render(); await two();
        const ta = document.querySelector("#chatInput"); ta.value = "one\ntwo\nthree"; ta.dispatchEvent(new Event("input", { bubbles: true })); await two();
        const bad = [...document.querySelectorAll(".approvals [data-approve],.approvals [data-deny]")].filter((b) => { b.scrollIntoView({ block: "nearest" }); const r = b.getBoundingClientRect(); return !b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); }).length;
        return { h: Math.round(document.querySelector("#messages").getBoundingClientRect().height), ta: ta.clientHeight, n: document.querySelectorAll(".approvals .approval").length, bad };
      });
      if (r.h < 140) bad.push(`${label} @${width}x${height}: only ${r.h}px of messages above the approvals`);
      if (r.n !== 3 || r.bad) bad.push(`${label} @${width}x${height}: ${r.bad} answers of ${r.n} requests cannot be reached`);
      if (r.ta < 60) bad.push(`${label} @${width}x${height}: a three-line draft shows ${r.ta}px`);
    }
  };
  const lows = [[1024, 768], [1280, 720], [1280, 600]];
  await page.evaluate(() => {
    const at = new Date().toISOString(); window.__cut = SWARM.state.approvalQueue; SWARM.state.approvalQueue = [1, 2, 3].map((i) => ({ id: "cut_l" + i, tool: "run_command", args: { command: Array.from({ length: 30 }, (_, k) => "echo line " + k).join("\n") }, agent: "Coder", at, resolve() {} }));
  });
  await room("approvals beside the dock", lows);
  await page.evaluate(() => document.querySelector('#artifactDock [data-dock="close"]').click()); await room("approvals", [...lows, [390, 700]]);
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "orchestrator"; }); await room("approvals, full console", lows);
  await page.evaluate(() => { SWARM.state.layout = "simple"; SWARM.state.draft = ""; SWARM.state.approvalQueue = __cut; SWARM.render(); document.querySelector("#chatInput").value = ""; });
  await page.evaluate((b) => {
    SWARM.LIVE.open = b.dock; SWARM.dockOpen(false); if (!b.dock) document.querySelector('#artifactDock [data-dock="close"]').click();
    document.documentElement.style.removeProperty("--dock-w");
    SWARM.state.approvalQueue = SWARM.state.approvalQueue.filter((q) => !/^cut_/.test(q.id));
    SWARM.state.artifacts = SWARM.state.artifacts.filter((a) => a.id !== "cut_art"); SWARM.LIVE.active = null;
  }, before);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => { SWARM.currentSession().messages = []; SWARM.render() });
  assert.deepEqual(await page.evaluate(cutOff), [], "empty chat");
  // The full console shows the same messages; every view fits at the same sizes.
  await page.evaluate((b) => { SWARM.currentSession().messages = [{ id: "cut_a", role: "assistant", content: "```\n" + "y".repeat(300) + "\n```", created: new Date().toISOString() }]; SWARM.state.layout = "advanced"; SWARM.render() });
  for (const [width, height] of [[1024, 768], [1280, 720], [1440, 900], [1920, 1080], [2560, 1440]]) {
    await page.setViewportSize({ width, height });
    for (const v of await page.evaluate(() => SWARM.VIEWS.map((x) => x.id))) {
      await page.evaluate((v) => { SWARM.state.view = v; SWARM.render(); return new Promise((r) => setTimeout(r, 30)) }, v);
      for (const b of await page.evaluate(cutOff)) bad.push(`${v} @${width}: ${b}`);
    }
  }
  await page.evaluate((b) => { SWARM.currentSession().messages = b.saved; SWARM.state.layout = b.layout; SWARM.render() }, before);
  await page.setViewportSize({ width: 1440, height: 960 });
  assert.deepEqual(bad, []);
});

/* Serve the unkernel package from node_modules where the page expects the CDN. */
async function routeUnkernel() {
  const dir = path.join(root, "node_modules", "unkernel", "dist");
  await page.route(/cdn\.jsdelivr\.net\/npm\/unkernel@[^/]+\/dist\/(.+)$/, (r) => {
    const rel = decodeURIComponent(new URL(r.request().url()).pathname.split("/dist/")[1]);
    const file = path.join(dir, rel);
    if (!file.startsWith(dir) || !fs.existsSync(file)) return r.fulfill({ status: 404, body: "" });
    const type = file.endsWith(".wasm") ? "application/wasm" : file.endsWith(".mjs") || file.endsWith(".js") ? "text/javascript" : "application/octet-stream";
    return r.fulfill({ status: 200, contentType: type, headers: { "Access-Control-Allow-Origin": "*" }, body: fs.readFileSync(file) });
  });
}

test("terminal: connect this computer, the shell renders in xterm and computes 6*7", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "terminal"; SWARM.render(); });
  await page.click('[data-action="compute-connect"][data-kind="local"]');
  try { await page.waitForFunction(() => SWARM.COMPUTE.status === "ready" && SWARM.TERMUI.conn, null, { timeout: 30000 }); }
  catch (e) {
    const why = await page.evaluate(() => ({ status: SWARM.COMPUTE.status, error: SWARM.COMPUTE.error, kind: SWARM.COMPUTE.kind, conn: !!SWARM.TERMUI.conn, events: SWARM.state.events.filter((x) => /compute|terminal/.test(x.type)).slice(0, 6).map((x) => x.label) }));
    // Ask the bridge directly, from Node, how long a start takes and what it says.
    const t0 = Date.now();
    const direct = await fetch(bridge.url + "/v1/terminal", { method: "POST", headers: { "X-Swarm-Token": "e2e-token", "Content-Type": "application/json" }, body: JSON.stringify({ op: "start" }), signal: AbortSignal.timeout(100000) })
      .then(async (x) => x.status + " " + (await x.text()).slice(0, 300)).catch((err) => "fetch failed: " + err.message);
    throw new Error("terminal did not connect: " + JSON.stringify(why) + " | direct start after " + (Date.now() - t0) + " ms: " + direct.replace(/"token":"[^"]+"/, '"token":"…"'));
  }
  assert.equal(await page.evaluate(() => SWARM.TERMUI.conn.transport), "ws");
  await page.waitForSelector("#termMount .xterm", { timeout: 10000 });
  await page.waitForTimeout(800);
  await page.evaluate(() => SWARM.TERMUI.conn.send("echo $((6*7))\r"));
  await page.waitForFunction(() => { const b = SWARM.TERMUI.term.buffer.active; for (let i = 0; i < b.length; i++) if (/^42\s*$/.test(b.getLine(i).translateToString(true))) return true; return false; }, null, { timeout: 10000 });
  // The terminal survives a full re-render of the app.
  const before = await page.evaluate(() => SWARM.TERMUI.term);
  await page.evaluate(() => SWARM.render());
  assert.ok(await page.evaluate(() => document.querySelector("#termMount .xterm") && SWARM.TERMUI.conn), "the shell was lost on re-render");
  await page.screenshot({ path: path.join(outDir, "terminal.png") });
});

test("agent tools: run_command, write_files and read_files on the connected Linux; save_progress leaves a trace", async (t) => {
  if (skip) return t.skip(skip);
  // On your own computer a command waits for your yes (the default).
  const asked = await page.evaluate(async () => {
    SWARM.state.settings.computeApproval = "local";
    const p = SWARM.computeTool("run_command", { command: "echo approved-ok" });
    for (let i = 0; i < 50 && !SWARM.state.approvalQueue.length; i++) await new Promise((r) => setTimeout(r, 50));
    const q = SWARM.state.approvalQueue.shift();
    if (!q) return { error: "no approval was asked for" };
    q.resolve({ approved: true });
    return { tool: q.tool, out: await p };
  });
  assert.equal(asked.tool, "run_command", JSON.stringify(asked));
  assert.match(asked.out.output, /approved-ok/);
  const r = await page.evaluate(async () => {
    SWARM.state.settings.computeApproval = "never";
    const w = await SWARM.computeTool("write_files", { files: [{ path: "proj/hello.py", content: "print(sum(range(10)))\n" }] });
    const run = await SWARM.computeTool("run_command", { command: "cd proj && python3 hello.py && ls" });
    const read = await SWARM.computeTool("read_files", { paths: ["proj/hello.py"] });
    const esc = await SWARM.computeTool("write_files", { files: [{ path: "../escape.txt", content: "x" }] });
    const prog = await SWARM.computeTool("save_progress", { done: "wrote hello.py", next: "add tests" });
    return { w, run, read, esc, prog, progress: (SWARM.currentSwarm?.() || SWARM.state.swarms[0] || {}).progress };
  });
  assert.equal(r.w.written, 1);
  assert.equal(r.run.exitCode, 0, JSON.stringify(r.run));
  assert.match(r.run.output, /^45$/m);
  assert.match(r.run.output, /hello\.py/);
  assert.equal(r.read.files[0].content, "print(sum(range(10)))\n");
  assert.equal(r.esc.ok, false);
  assert.equal(r.prog.ok, true);
  assert.ok(await page.evaluate(() => SWARM.state.events.some((e) => e.type === "progress" && /wrote hello\.py/.test(e.label))));
  assert.ok(fs.existsSync(path.join(home, "work", "proj", "hello.py")));
});

test("computer use: a Linux desktop starts, takes screenshots, and agents click and type on it", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.settings.computeApproval = "never"; SWARM.RUN.abort = null; });
  const have = (b) => process.env.PATH.split(path.delimiter).some((d) => fs.existsSync(path.join(d, b)));
  if (process.platform !== "linux" || !have("Xvfb") || !have("xdotool") || !have("import")) return t.skip("needs Linux with Xvfb, xdotool and ImageMagick");
  // A fresh position each run, so a window left on the shared display by an earlier run cannot hide this one.
  const geo = { x: 40 + Math.floor(Math.random() * 400), y: 40 + Math.floor(Math.random() * 300) };
  const r = await page.evaluate(async (g) => {
    const setup = await SWARM.computeTool("computer", { action: "setup" });
    const shot1 = await SWARM.computeTool("computer", { action: "screenshot" });
    const app = await SWARM.computeTool("computer", { action: "run_app", command: `xterm -title swarm-e2e -geometry 80x20+${g.x}+${g.y}` });
    const click = await SWARM.computeTool("computer", { action: "click", x: g.x + 160, y: g.y + 80 });
    const typed = await SWARM.computeTool("computer", { action: "type", text: "echo desktop" });
    const shot2 = await SWARM.computeTool("computer", { action: "screenshot" });
    const sp = SWARM.splitToolImage(shot2);
    return { setup, err1: shot1.error, ok1: shot1.ok, len1: shot1.__image?.length, len2: shot2.__image?.length, same: shot1.__image === shot2.__image, app: app.ok, click: click.ok, typed: typed.ok, stripped: !("__image" in sp.out) && /^data:image\/jpeg;base64,/.test(sp.image) };
  }, geo);
  assert.equal(r.setup.ready, true, JSON.stringify(r.setup));
  assert.ok(r.ok1 && r.len1 > 1000, "no screenshot: " + JSON.stringify(r).slice(0, 400));
  assert.ok(r.app && r.click && r.typed);
  assert.equal(r.same, false, "the screen did not change after opening an app");
  assert.equal(r.stripped, true);
  const note = await page.evaluate(() => SWARM.imageMessage(["data:image/jpeg;base64,AA"], "ollama:llama3.2:3b"));
  assert.match(note.content, /cannot see images/);
  await page.evaluate(() => SWARM.computeTool("run_command", { command: "pkill -f 'xterm -title swarm-e2e' || true" }));
});

/* Serve noVNC from node_modules where the page expects the CDN. */
async function routeNovnc() {
  const dir = path.join(root, "node_modules", "@novnc", "novnc");
  await page.route(/cdn\.jsdelivr\.net\/npm\/@novnc\/novnc@[^/]+\/(.+)$/, (r) => {
    const rel = decodeURIComponent(new URL(r.request().url()).pathname.replace(/^\/npm\/@novnc\/novnc@[^/]+\//, ""));
    const file = path.join(dir, rel);
    if (!file.startsWith(dir + path.sep) || !fs.existsSync(file)) return r.fulfill({ status: 404, body: "" });
    return r.fulfill({ status: 200, contentType: "text/javascript", headers: { "Access-Control-Allow-Origin": "*" }, body: fs.readFileSync(file) });
  });
}

test("full desktop: XFCE streams live over VNC through pfterm, view only until you take control, Cua actions drive it", async (t) => {
  if (skip) return t.skip(skip);
  const have = (b) => process.env.PATH.split(path.delimiter).some((d) => fs.existsSync(path.join(d, b)));
  if (process.platform !== "linux" || !have("x11vnc") || !have("xfwm4") || !have("xdotool")) return t.skip("needs Linux with the desktop installed (bash bridge/swarm-desktop.sh install)");
  await routeNovnc();
  await page.evaluate(() => { SWARM.state.settings.computeApproval = "never"; SWARM.DESKTOP.ready = false; });
  const cua = await page.evaluate(async () => {
    const T = (a) => SWARM.computeTool("computer", a);
    const setup = await T({ action: "setup" });
    const size = await T({ action: "screen_size" });
    const moved = await T({ action: "move", x: 321, y: 234 });
    const pos = await T({ action: "cursor_position" });
    const launch = await T({ action: "launch", command: "mousepad --disable-server" });
    await T({ action: "wait", duration: 1.5 });
    const wins = await T({ action: "windows" });
    const focus = await T({ action: "focus_window", name: "Mousepad" });
    const typed = await T({ action: "type", text: "hello from the swarm", screenshot: true });
    const bad = await T({ action: "key", keys: "ctrl+l; rm -rf /" });
    const unknown = await T({ action: "teleport" });
    return { setup, size, moved: moved.ok, pos, launch: launch.ok, wins: wins.output, focus: focus.ok, typed: typed.ok && /^data:image\/jpeg/.test(typed.__image || ""), bad, unknown };
  });
  assert.equal(cua.setup.ready, true, JSON.stringify(cua.setup));
  assert.equal(cua.setup.live, true, "x11vnc should be running: " + JSON.stringify(cua.setup));
  assert.deepEqual([cua.size.width, cua.size.height], [1280, 800]);
  assert.ok(cua.moved);
  assert.deepEqual([cua.pos.x, cua.pos.y], [321, 234], JSON.stringify(cua.pos));
  assert.ok(cua.launch && cua.focus, JSON.stringify(cua).slice(0, 500));
  assert.match(cua.wins, /Mousepad/i, "the launched app is listed among the windows");
  assert.ok(cua.typed, "an action with screenshot: true returns the screen");
  assert.equal(cua.bad.ok, false, "a key string with shell characters is refused");
  assert.equal(cua.unknown.ok, false);
  // The live view: "Full desktop" works from the computer-use view with nothing connected:
  // it connects a Linux, shows the Linux OS view and opens noVNC on the real screen.
  await page.evaluate(async () => { for (const [, w] of SWARM.OSUI.wins) if (w.app === "desktop") w.win.querySelector(".os-x").click(); await SWARM.computeDisconnect(); SWARM.state.layout = "advanced"; SWARM.state.view = "desktop"; SWARM.render(); });
  await page.click('.hero [data-action="os-desktop"], [data-action="os-desktop"]');
  assert.equal(await page.evaluate(() => SWARM.state.view), "linuxos");
  await page.waitForFunction(() => SWARM.VNCV.status === "live", null, { timeout: 30000 }).catch(async (e) => { throw new Error("live view: " + JSON.stringify(await page.evaluate(() => ({ st: SWARM.VNCV.status, err: SWARM.VNCV.error, d: SWARM.DESKTOP.phase })))) });
  const pix = await page.waitForFunction(() => {
    const c = document.querySelector(".live-screen canvas"); if (!c || c.width < 600) return false;
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; const seen = new Set();
    for (let i = 0; i < d.length; i += 4 * 997) seen.add(d[i] >> 4 << 8 | d[i + 1] >> 4 << 4 | d[i + 2] >> 4);
    return seen.size > 12 ? { w: c.width, h: c.height, colours: seen.size } : false;
  }, null, { timeout: 20000 }).then((h) => h.jsonValue());
  assert.deepEqual([pix.w, pix.h], [1280, 800], "noVNC draws the whole 1280x800 desktop");
  assert.equal(await page.evaluate(() => SWARM.VNCV.rfb.viewOnly), true, "view only until you take control");
  // Take control: the mouse goes through noVNC, the tunnel and x11vnc to the real X server.
  await page.check('.os-live-bar [data-l="ctl"]');
  assert.equal(await page.evaluate(() => SWARM.VNCV.rfb.viewOnly), false);
  const box = await page.locator(".live-screen canvas").boundingBox();
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.75);
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 4 });
  await page.waitForTimeout(600);
  const after = await page.evaluate(() => SWARM.computeTool("computer", { action: "cursor_position" }));
  assert.ok(Math.abs(after.x - 640) <= 12 && Math.abs(after.y - 400) <= 12, "the pointer moved on the Linux screen: " + JSON.stringify(after));
  await page.screenshot({ path: path.join(outDir, "linux-desktop-live.png") });
  await page.uncheck('.os-live-bar [data-l="ctl"]');
  await page.evaluate(() => { for (const [id, w] of SWARM.OSUI.wins) if (w.app === "desktop") w.win.querySelector(".os-x").click(); });
  assert.equal(await page.evaluate(() => SWARM.VNCV.rfb), null, "closing the window closes the VNC connection");
  await page.evaluate(() => SWARM.computeTool("run_command", { command: "pkill -f 'mousepad --disable-server' || true" }));
});

/* ---- agents passing work on ---- */
/* A second model server on this computer, "LM Studio": work given to one local model is only ever handed to another one here.
   The bridge says it is there and answers for it; `online` counts what went to a public service instead. */
async function secondLocal(answer) {
  const models = ["backup"], hello = (u) => u.pathname === "/v1/hello" && u.origin === bridge.url, proxy = (u) => u.pathname === "/v1/proxy" && u.origin === bridge.url, pub = (u) => u.hostname === "gen.pollinations.ai";
  const out = { online: 0 };
  await page.route(pub, (r) => { out.online++; return r.fulfill({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "WENT ONLINE" }, finish_reason: "stop" }] }) }); });
  await page.route(proxy, (r) => {
    const p = r.request().postDataJSON();
    return p.target === "http://127.0.0.1:1234/v1/chat/completions" ? r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: answer(JSON.stringify(p)) }, finish_reason: "stop" }] }) }) : r.fallback();
  });
  // The app looks for local servers again every 20 seconds, so the bridge has to keep saying so.
  await page.route(hello, async (r) => { const res = await r.fetch(), j = await res.json(); j.localServers.push({ provider: "lmstudio", name: "LM Studio", url: "http://127.0.0.1:1234/v1", models }); return r.fulfill({ response: res, json: j }); });
  await page.evaluate(() => SWARM.bridgeHello(true));
  assert.ok(await page.evaluate(() => SWARM.state.bridge.localServers.some((l) => l.provider === "lmstudio")));
  out.off = async () => { await page.unroute(hello); await page.unroute(proxy); await page.unroute(pub); await page.evaluate(() => SWARM.bridgeHello(true)); };
  return out;
}
let online = 0;     // requests the last handover sent to a public service
async function handover(fn, arg) {
  const local = await secondLocal((sent) => "BACKUP GOT " + (sent.match(/MARK-[A-Z]+/g) || []).join(" "));
  try {
    return await page.evaluate(async ({ body, arg }) => {
      const s = SWARM.state.settings, keep = { ...s };
      Object.assign(s, { publicFree: true, fallbackChain: false, useTools: true, agentTools: true, requireDoD: false, jevRouting: false, webSearch: false, memoryExtract: false, critiqueRevise: false });
      const sw = { id: "swarm_ho_" + Math.random().toString(36).slice(2), agents: [], toolLog: [], blackboard: [], objective: "hand-over test", created: new Date().toISOString(), status: "running" };
      SWARM.state.swarms.unshift(sw);
      const own = !SWARM.RUN.active; SWARM.RUN.abort = null;
      try { return await (0, eval)("(" + body + ")")(sw, s, arg) } finally { for (const k of Object.keys(s)) delete s[k]; Object.assign(s, keep); if (own) SWARM.RUN.abort = null }
    }, { body: fn.toString(), arg });
  } finally { await local.off(); online = local.online; }
}

test("context: a brief too long for the model is pruned to its real window and still answered", async (t) => {
  if (skip) return t.skip(skip);
  const r = await handover(async (sw) => {
    const a = await SWARM.runAgent({ role: "analyst", task: "MARK-START " + "lorem ipsum ".repeat(4000) + " MARK-END", model: "ollama:tiny-window" }, sw);
    return { status: a.status, output: a.output, error: a.error, resumedBy: a.resumedBy, window: SWARM.ctxWindow("ollama:tiny-window"), cut: a.context?.cut };
  });
  assert.equal(r.status, "done", JSON.stringify(r));
  assert.match(r.output, /MARK-START.*MARK-END/, "both ends of the brief must reach the model");
  assert.equal(r.window, 3000); assert.equal(r.resumedBy, undefined); assert.ok(r.cut > 0);
});

test("handoff: an empty answer, a missing model and used-up tool rounds never end an agent without its work", async (t) => {
  if (skip) return t.skip(skip);
  const r = await handover(async (sw) => {
    const run = (model) => SWARM.runAgent({ role: "coder", task: "Do it. MARK-TASK", model: "ollama:" + model }, sw);
    const a = await run("says-nothing"), b = await run("no-such-model"), c = await run("tool-loop");
    return [a, b, c].map((x) => ({ status: x.status, output: x.output, by: !!x.resumedBy, tools: x.toolCalls.length }));
  });
  assert.deepEqual([r[0].status, r[0].by, r[1].status, r[1].by], ["done", true, "done", true], JSON.stringify(r));
  assert.match(r[0].output, /BACKUP GOT MARK-TASK/); assert.match(r[1].output, /BACKUP GOT MARK-TASK/);
  assert.equal(r[2].output, "WRAPPED UP with its steps"); assert.equal(r[2].by, false);
  assert.equal(online, 0, "work given to a model on this computer went online, with public services on");
});

test("handoff: when the orchestrator's own model dies mid-run, another one gets its results and finishes", async (t) => {
  if (skip) return t.skip(skip);
  const r = await handover(async (_sw, s) => {
    s.orchestratorModel = "ollama:dies-midway";
    await SWARM.runOrchestrator("Please answer MARK-USER");
    const sw = SWARM.state.swarms[0], m = SWARM.state.sessions.flatMap((x) => x.messages).filter((x) => x.swarmId === sw.id).at(-1);
    return { status: sw.status, text: m.content, handoffs: sw.handoffs || [], agents: sw.agents.map((a) => a.output) };
  });
  assert.equal(r.status, "complete", JSON.stringify(r)); assert.deepEqual(r.agents, ["TINY READ MARK-PART"]);
  assert.equal(r.handoffs.length, 1); assert.equal(r.handoffs[0].from, "ollama:dies-midway");
  assert.match(r.text, /BACKUP GOT/); assert.match(r.text, /MARK-USER/); assert.match(r.text, /TINY READ|MARK-PART/);
});

test("retry keeps the results an agent was waiting for; same-role agents see each other's findings", async (t) => {
  if (skip) return t.skip(skip);
  const r = await handover(async (sw) => {
    const a = await SWARM.runAgent({ role: "coder", name: "first", task: "MARK-ONE", model: "ollama:tiny-window" }, sw);
    a.output = "result MARK-NEEDED";
    const b = await SWARM.runAgent({ role: "coder", task: "MARK-TWO", model: "ollama:tiny-window", needs: [{ name: "first", agentId: a.id }] }, sw);
    const c = await SWARM.runsRetry(b.id);
    sw.blackboard.push({ agent: "coder", agentId: a.id, finding: "from the other coder", confidence: "high" });
    const seen = await SWARM.runAgentTool("read_findings", {}, { swarm: sw, role: "coder", who: { agentId: b.id }, label: "t", searched: [] });
    return { b: b.output, c: c.output, seen: seen.count };
  });
  assert.match(r.b, /MARK-NEEDED/); assert.match(r.c, /MARK-NEEDED/); assert.equal(r.seen, 1);
});

test("Stop ends a run even while a tool is waiting for your approval", async (t) => {
  if (skip) return t.skip(skip);
  const r = await handover(async (sw, s) => {
    s.approveTools = true; s.approveList = ["post_finding"];
    SWARM.RUN.active = true; SWARM.RUN.abort = new AbortController();
    const p = SWARM.runAgent({ role: "coder", task: "x", model: "ollama:tool-loop" }, sw);
    for (let i = 0; i < 100 && !SWARM.state.approvalQueue.length; i++) await new Promise((ok) => setTimeout(ok, 50));
    const asked = SWARM.state.approvalQueue.length; SWARM.stopRun();
    const a = await Promise.race([p, new Promise((ok) => setTimeout(() => ok(null), 4000))]);
    SWARM.RUN.active = false; SWARM.RUN.abort = null;
    return { asked, ended: !!a, left: SWARM.state.approvalQueue.length };
  });
  assert.deepEqual(r, { asked: 1, ended: true, left: 0 });
});

test("self-unblocking: off, a blocked agent has no helper tool; on, it races helpers, keeps the first success and stands the other down", async (t) => {
  if (skip) return t.skip(skip);
  const run = async (sw, s, on) => {
    s.selfUnblock = on;
    const a = await SWARM.runAgent({ role: "coder", name: "stuck", task: "Parse the file", model: "ollama:blocked" }, sw);
    return { status: a.status, output: a.output, agents: sw.agents.map((x) => ({ name: x.name, status: x.status, down: x.stoodDown?.reason, child: x.parentId === a.id, kept: (x.output || "").length, resumed: !!x.resumeOf })) };
  };
  const off = await handover(run, false);
  assert.equal(off.output, "I HAVE NO HELPER TOOL"); assert.equal(off.agents.length, 1);
  const on = await handover(run, true);
  assert.equal(on.status, "done", JSON.stringify(on));
  assert.match(on.output, /HELPED knowing the blocker/); assert.doesNotMatch(on.output, /CAN-SPAWN/);
  assert.equal(on.agents.length, 3, JSON.stringify(on.agents));
  const slow = on.agents.find((x) => x.name === "slow");
  assert.ok(slow.child && slow.status === "failed" && /fast already solved it/.test(slow.down), JSON.stringify(slow));
  await page.evaluate(() => { SWARM.state.currentSwarmId = SWARM.state.swarms[0].id; SWARM.state.layout = "advanced"; SWARM.state.view = "swarm"; SWARM.render(); });
  await page.screenshot({ path: path.join(outDir, "self-unblock.png") });
});

test("self-unblocking: helpers respect the agent ceiling and end when their agent is stopped", async (t) => {
  if (skip) return t.skip(skip);
  const r = await handover(async (sw, s) => {
    s.selfUnblock = true; s.maxAgentsPerRun = 1;
    const full = await SWARM.runAgent({ role: "coder", task: "x", model: "ollama:helper" }, sw);
    const no = await SWARM.unblockTool("spawn_helpers", { blocked_by: "b", helpers: [{ role: "coder", task: "t" }] }, { swarm: sw, agent: full });
    s.maxAgentsPerRun = 24;
    const p = SWARM.runAgent({ role: "coder", name: "boss", task: "x", model: "ollama:slowpoke" }, sw), boss = sw.agents.at(-1);
    await SWARM.unblockTool("assist_agent", { agent: "boss", note: "look left", task: "dig", role: "coder", model: "ollama:slowpoke" }, { swarm: sw });
    for (let i = 0; i < 60 && !sw.agents.at(-1).output; i++) await new Promise((ok) => setTimeout(ok, 50));
    const helper = sw.agents.at(-1);
    const down = await SWARM.unblockTool("stand_down_agents", { agents: ["boss"], reason: "not needed" }, { swarm: sw });
    await p;
    return { no, helps: helper.parentId === boss.id, status: [boss.status, helper.status], down: down.stood_down.length, count: sw.agents.length };
  });
  assert.equal(r.no.ok, false); assert.match(r.no.error, /ceiling/);
  assert.deepEqual([r.helps, r.status, r.down, r.count], [true, ["failed", "failed"], 1, 3]);
});

test("self-unblocking: the orchestrator steers a background swarm, stands a redundant agent down and keeps its work", async (t) => {
  if (skip) return t.skip(skip);
  const r = await handover(async (_sw, s) => {
    s.selfUnblock = true; s.orchestratorModel = "ollama:conductor";
    const t0 = Date.now(); await SWARM.runOrchestrator("Conduct it");
    const sw = SWARM.state.swarms[0], m = SWARM.state.sessions.flatMap((x) => x.messages).filter((x) => x.swarmId === sw.id).at(-1);
    return { text: m.content, ms: Date.now() - t0, tools: sw.toolLog.map((x) => x.name + ":" + x.ok), agents: sw.agents.map((a) => [a.name, a.status]), running: sw.agents.filter((a) => a.status === "running").length };
  });
  assert.deepEqual(r.tools, ["spawn_swarm:true", "wait_for_agents:true", "stand_down_agents:true"], JSON.stringify(r));
  assert.match(r.text, /CONDUCTED.*dawdler.*stood down/s);
  assert.deepEqual(r.agents, [["quick", "done"], ["dawdler", "failed"]]); assert.equal(r.running, 0);
});

test("self-unblocking: background results nobody collected still reach the last round", async (t) => {
  if (skip) return t.skip(skip);
  const text = await handover(async (_sw, s) => {
    s.selfUnblock = true; s.maxHops = 5; s.orchestratorModel = "ollama:forgetful";
    await SWARM.runOrchestrator("Forget it");
    return SWARM.state.sessions.flatMap((x) => x.messages).filter((x) => x.swarmId === SWARM.state.swarms[0].id).at(-1).content;
  });
  assert.equal(text, "LAST ROUND: has the result");
});

test("cloud sandbox: commands run in the workspace without a function call each, and a kept desktop is stopped, resumed and deleted", async (t) => {
  if (skip) return t.skip(skip);
  if (process.platform === "win32") return t.skip("pfterm needs a POSIX host");
  // A local pfterm plays the sandbox; only the /api/sandbox function is faked.
  const port = await new Promise((r) => { const sv = net.createServer(); sv.listen(0, "127.0.0.1", () => { const p = sv.address().port; sv.close(() => r(p)); }); });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-fake-sbx-")), token = "e2e-sandbox-token-0123456789";
  const pf = spawn("python3", [path.join(root, "bridge", "pfterm.py"), "--host", "127.0.0.1", "--port", String(port), "--root", dir], { env: { ...process.env, PFTERM_TOKEN: token }, stdio: "ignore" });
  const calls = [], starts = []; let n = 0, resumeStatus = 200;
  const box = (name, keep) => ({ ok: true, name, keep, bridge: "http://127.0.0.1:" + port, bridgeToken: token, ports: {}, timeoutMs: 1800000 });
  await page.route("**/api/sandbox", (r) => {
    const b = JSON.parse(r.request().postData() || "{}"); calls.push(b);
    const reply = (status, j) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(j) });
    if (b.action === "create") return reply(200, box("swarmos-" + String(++n).padStart(16, "0"), !!b.keep));
    if (b.action === "resume") return resumeStatus === 200 ? reply(200, box(b.name, true)) : reply(resumeStatus, { ok: false, error: "resume failed " + resumeStatus });
    if (b.action === "shell") return reply(500, { ok: false, error: "no Vercel PTY here" });
    return reply(200, { ok: true });
  });
  page.on("websocket", (ws) => ws.on("framesent", (f) => { if (ws.url().includes(":" + port + "/pty") && typeof f.payload === "string") starts.push(JSON.parse(f.payload)); }));
  const onDialog = (d) => d.accept();
  page.on("dialog", onDialog);
  try {
    for (let i = 0; i < 100 && !(await fetch("http://127.0.0.1:" + port + "/health").then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 50));
    const first = await page.evaluate(async () => {
      SWARM.state.settings.computeApproval = "never"; SWARM.state.settings.sandboxKeep = true;
      localStorage.removeItem("swarmos.sandbox.kept"); sessionStorage.removeItem("swarmos.sandbox");
      const ok = await SWARM.computeConnect("cloud");
      await SWARM.computeTool("write_files", { files: [{ path: "note.txt", content: "kept-work" }] });
      const run = await SWARM.computeTool("run_command", { command: "cat note.txt" });
      return { ok, out: run.output, kept: localStorage.getItem("swarmos.sandbox.kept") };
    });
    assert.ok(first.ok, "cloud did not connect");
    assert.match(first.out, /kept-work/);
    assert.equal(first.kept, "swarmos-0000000000000001");
    assert.deepEqual([calls[0].action, calls[0].keep, calls[0].vcpus], ["create", true, 2]);
    assert.ok(!calls.some((c) => c.action === "shell"), "a command must not cost a function call");
    assert.equal(starts.at(-1).cwd, "/vercel/sandbox/project", "commands start in the folder the file API writes to");

    // A new tab or session (nothing in sessionStorage): the kept machine is woken, not replaced.
    const again = async () => page.evaluate(async () => { sessionStorage.removeItem("swarmos.sandbox"); const ok = await SWARM.computeConnect("cloud"); return { ok, err: SWARM.COMPUTE.error, kept: localStorage.getItem("swarmos.sandbox.kept") }; });
    calls.length = 0;
    assert.ok((await again()).ok);
    assert.deepEqual(calls.map((c) => c.action + ":" + c.name), ["resume:swarmos-0000000000000001"]);

    // A passing failure must not start a second machine or forget the kept one.
    resumeStatus = 502; calls.length = 0;
    const failed = await again();
    assert.deepEqual([failed.ok, failed.kept], [false, "swarmos-0000000000000001"]);
    assert.ok(!calls.some((c) => c.action === "create"));

    // Gone for good: make a new one.
    resumeStatus = 410; calls.length = 0;
    const gone = await again();
    assert.deepEqual([gone.ok, gone.kept], [true, "swarmos-0000000000000002"]);
    assert.deepEqual(calls.map((c) => c.action), ["resume", "create"]);

    await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "terminal"; SWARM.render(); });
    calls.length = 0;
    await page.click('details:has([data-action="sandbox-delete"]) > summary');
    await page.click('[data-action="sandbox-delete"]');
    await page.waitForFunction(() => !localStorage.getItem("swarmos.sandbox.kept") && SWARM.COMPUTE.status === "idle", null, { timeout: 10000 });
    assert.deepEqual(calls.filter((c) => c.action !== "shell").map((c) => c.action + ":" + c.name), ["destroy:swarmos-0000000000000002"]);
  } finally {
    page.off("dialog", onDialog);
    await page.unroute("**/api/sandbox");
    await page.evaluate(async () => { SWARM.state.settings.sandboxKeep = false; sessionStorage.removeItem("swarmos.sandbox"); await SWARM.computeConnect("local"); }).catch(() => {});
    pf.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent browser through the tool: open, snapshot with numbered elements, screenshot as an image", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.settings.computeApproval = "never"; SWARM.RUN.abort = null; });
  const r = await page.evaluate(async (url) => {
    SWARM.state.settings.browserAllowLocal = true;
    const open = await SWARM.computeTool("browser", { action: "open", url });
    const snap = await SWARM.computeTool("browser", { action: "snapshot" });
    const shot = await SWARM.computeTool("browser", { action: "screenshot" });
    return { open, snap: { title: snap.title, n: snap.elements?.length, wrapped: /UNTRUSTED/.test(snap.text) }, shot: shot.ok && /^data:image\/jpeg/.test(shot.__image) };
  }, bridge.url + "/manifest.webmanifest");
  assert.equal(r.open.ok, true, JSON.stringify(r.open));
  assert.equal(r.snap.wrapped, true, "page text must be marked untrusted");
  assert.equal(r.shot, true);
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "browser"; SWARM.render(); });
  await page.waitForFunction(() => document.getElementById("browserFrame")?.src.startsWith("data:image/jpeg"), null, { timeout: 10000 })
    .catch(async (e) => { throw new Error(e.message + " " + JSON.stringify(await page.evaluate(() => ({ view: SWARM.state.view, running: SWARM.ABROWSER.running, mode: SWARM.ABROWSER.mode, frame: !!SWARM.ABROWSER.frame, img: !!document.getElementById("browserFrame"), stage: document.querySelector(".stage")?.innerText.slice(0, 300) })))); });
  await page.evaluate(() => SWARM.abStop());
});

test("Linux in this browser (unkernel): boots, runs commands, exchanges files", async (t) => {
  if (skip) return t.skip(skip);
  if (!(await page.evaluate(() => "Suspending" in WebAssembly))) return t.skip("this Chromium has no JSPI");
  await routeUnkernel();
  const ok = await page.evaluate(() => SWARM.computeConnect("linux"));
  const err = await page.evaluate(() => SWARM.COMPUTE.error);
  assert.equal(ok, true, err);
  const r = await page.evaluate(async () => {
    const run = await SWARM.computeTool("run_command", { command: "echo $((6*7)); uname -s" });
    await SWARM.computeTool("write_files", { files: [{ path: "in.txt", content: "from the host" }] });
    const cat = await SWARM.computeTool("run_command", { command: "cat /mnt/swarm/in.txt && echo guest > /mnt/swarm/out.txt" });
    const back = await SWARM.computeTool("read_files", { paths: ["out.txt"] });
    return { run, cat, back };
  });
  assert.match(r.run.output, /^42$/m);
  assert.match(r.run.output, /Linux/);
  assert.match(r.cat.output, /from the host/);
  assert.equal(r.back.files[0].content.trim(), "guest");
  await page.evaluate(() => { SWARM.state.view = "terminal"; SWARM.render(); });
  await page.screenshot({ path: path.join(outDir, "terminal-linux.png") });
  await page.evaluate(() => SWARM.computeConnect("local"));
});

test("never lose work: an agent that hits a usage limit hands off and another model finishes it", async (t) => {
  if (skip) return t.skip(skip);
  const local = await secondLocal(() => "Continuing from the partial work: DONE BY BACKUP"); t.after(() => local.off());
  const r = await page.evaluate(async () => {
    const sw = SWARM.state.swarms[0] || null;
    SWARM.RUN.abort = null;   // not inside a run: no stale stop signal
    const keep = SWARM.state.settings.fallbackChain; SWARM.state.settings.fallbackChain = false; SWARM.state.settings.publicFree = true;
    try {
      const a = await SWARM.runAgent({ role: "coder", task: "Write a haiku about queues.", model: "ollama:quota-model" }, sw);
      return { status: a.status, output: a.output, resumedBy: a.resumedBy, handoffs: (sw?.handoffs || []).length, error: a.error, events: SWARM.state.events.slice(0, 2).map((e) => JSON.stringify(e).slice(0, 900)) };
    } finally { SWARM.state.settings.fallbackChain = keep; SWARM.state.settings.publicFree = false }
  });
  assert.equal(r.status, "done", JSON.stringify(r));
  assert.match(r.output, /DONE BY BACKUP/);
  assert.ok(r.resumedBy);
  assert.ok(await page.evaluate(() => SWARM.state.events.some((e) => e.type === "handoff")));
  // Work still running when the app closes is kept and marked, not lost.
  const m = await page.evaluate(() => { const sw = SWARM.state.swarms[0] || (SWARM.state.swarms.unshift({ id: "swarm_e2e", agents: [], objective: "e2e", created: new Date().toISOString() }), SWARM.state.swarms[0]); sw.agents.push({ id: "agent_x", role: "coder", status: "running", output: "half done", task: "t" }); SWARM.markInterrupted(); const a = sw.agents.find((x) => x.id === "agent_x"); sw.agents = sw.agents.filter((x) => x.id !== "agent_x"); return a; });
  assert.equal(m.status, "interrupted");
  assert.equal(m.output, "half done");
});

test("multiplayer: windows in a room lend each other models; WebRTC pairs another machine by two codes", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.RUN.abort = null; Object.assign(SWARM.state.settings, { mpName: "Host", mpShare: "free", mpAutoAllow: false, mpPerHour: 30, mpShareBoard: false, mpStun: "" }); SWARM.mpJoin("e2e-room"); });
  const hostId = await page.evaluate(() => SWARM.MP.me);
  // A second window of the same browser joins the room by name.
  const tab = await page.context().newPage();
  tab.on("pageerror", (e) => errors.push("tab: " + e));
  await tab.goto(bridge.url + "/");
  await tab.waitForFunction(() => window.SWARM && SWARM.state.ready, null, { timeout: 30000 });
  await tab.evaluate(() => { SWARM.state.settings.mpName = "Tab two"; SWARM.mpJoin("e2e-room"); });
  await tab.waitForFunction((id) => SWARM.MP.peers.get(id)?.models?.length > 0, hostId, { timeout: 10000 });
  const offered = await tab.evaluate((id) => SWARM.MP.peers.get(id).models.map((m) => m.ref), hostId);
  assert.ok(offered.includes("ollama:llama3.2:3b"), JSON.stringify(offered));
  const ref = "peer:" + hostId + "/ollama:llama3.2:3b";
  // The peer's models show up in every model picker.
  assert.ok(await tab.evaluate((r) => SWARM.providerReady("peer") && SWARM.isFreeRef(r), ref));
  await tab.evaluate(() => { SWARM.state.view = "orchestrator"; SWARM.render(); });
  assert.equal(await tab.locator(`select[data-set="orchestratorModel"] option[value="${ref}"]`).count(), 1);
  // Nothing is lent until the host says yes.
  const refused = await tab.evaluate((r) => SWARM.callModel([{ role: "user", content: "hello host" }], { ref: r, stream: false, allowFallback: false }).then(() => "answered", (e) => e.message), ref);
  assert.match(refused, /has not allowed you yet/);
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "multiplayer"; SWARM.render(); });
  await page.click('[data-action="mp-allow"][data-v="1"]');
  const r = await tab.evaluate((r) => SWARM.callModel([{ role: "user", content: "hello host" }], { ref: r, stream: false, allowFallback: false }).then((o) => ({ content: o.content, provider: o.provider, peer: o.peer, cost: o.cost })), ref);
  assert.match(r.content, /FAKE-OLLAMA says hi to: hello host/);
  assert.deepEqual([r.provider, r.peer, r.cost], ["peer", "Host", 0]);
  const served = await page.evaluate(() => SWARM.MP.served[0]);
  assert.equal(served.ok, true); assert.equal(served.peer, "Tab two");
  // Streaming deltas arrive as the host generates them.
  const streamed = await tab.evaluate((r) => { const parts = []; return SWARM.callModel([{ role: "user", content: "stream please" }], { ref: r, stream: true, allowFallback: false, onDelta: (d) => parts.push(d) }).then((o) => ({ parts: parts.length, content: o.content })); }, ref);
  assert.ok(streamed.parts >= 1 && /stream please/.test(streamed.content), JSON.stringify(streamed));
  // Only what is shared can be borrowed, and the hourly cap holds.
  const notShared = await tab.evaluate((id) => SWARM.callPeer(id + "/openai:gpt-5", [{ role: "user", content: "x" }], {}).then(() => "answered", (e) => e.message), hostId);
  assert.match(notShared, /not shared/);
  await page.evaluate(() => { SWARM.state.settings.mpPerHour = 2; /* two calls so far this hour */ });
  const capped = await tab.evaluate((r) => SWARM.callModel([{ role: "user", content: "again" }], { ref: r, stream: false, allowFallback: false }).then(() => "answered", (e) => e.message), ref);
  assert.match(capped, /Hourly limit/);
  await page.evaluate(() => { SWARM.state.settings.mpPerHour = 30; });
  // The host's swarm appears on the room board; chat reaches the room.
  const hostAgents = await page.evaluate(() => { SWARM.state.settings.mpShareBoard = true; const sw = SWARM.state.swarms.find((x) => x.agents.length); if (sw) SWARM.state.currentSwarmId = sw.id; SWARM.mpHeartbeat(); return sw ? sw.agents.length : 0; });
  await tab.waitForFunction((id) => SWARM.MP.peers.get(id)?.board, hostId, { timeout: 5000 });
  assert.equal(await tab.evaluate((id) => SWARM.MP.peers.get(id).board.agents.length, hostId), Math.min(40, hostAgents));
  if (hostAgents) {
    await tab.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "board"; SWARM.state.boardSource = "room"; SWARM.render(); });
    assert.match(await tab.locator(".stage").innerText(), /Host ·/);
  }
  await page.evaluate(() => SWARM.mpSay("hello room from host"));
  await tab.waitForFunction(() => SWARM.MP.chat.some((c) => /hello room from host/.test(c.text)), null, { timeout: 5000 });
  // Another machine: a separate browser profile with no bridge and no keys, paired by codes.
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await ctx2.route((u) => !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u.toString()), (rt) => rt.abort());
  const guest = await ctx2.newPage();
  guest.on("pageerror", (e) => errors.push("guest: " + e));
  await guest.goto(bridge.url + "/");
  await guest.waitForFunction(() => window.SWARM && SWARM.state.ready, null, { timeout: 30000 });
  assert.equal(await guest.evaluate(() => SWARM.state.bridge.connected), false);
  await page.evaluate(() => { SWARM.state.settings.mpAutoAllow = true; });
  const invite = await page.evaluate(() => SWARM.mpCreateInvite());
  assert.match(invite, /^SWARM[1Z]\./);
  const answer = await guest.evaluate((c) => { SWARM.state.settings.mpName = "Remote"; SWARM.state.settings.mpStun = ""; return SWARM.mpAnswerInvite(c); }, invite);
  await page.evaluate((c) => SWARM.mpFinishInvite(c), answer);
  await guest.waitForFunction((id) => SWARM.MP.peers.get(id)?.models?.length > 0, hostId, { timeout: 20000 });
  const big = "x".repeat(120000);   // bigger than one data-channel message: chunked and reassembled
  const g = await guest.evaluate(({ r, big }) => SWARM.callModel([{ role: "system", content: big }, { role: "user", content: "over webrtc" }], { ref: r, stream: false, allowFallback: false }).then((o) => o.content, (e) => "ERR " + e.message), { r: ref, big });
  assert.match(g, /FAKE-OLLAMA says hi to: over webrtc/);
  assert.ok(await page.evaluate(() => [...SWARM.MP.peers.values()].some((p) => p.name === "Remote" && p.via !== "bc")));
  await page.evaluate(() => SWARM.render());
  await page.screenshot({ path: path.join(outDir, "multiplayer.png") });
  // Leaving tells the room at once.
  const tabId = await tab.evaluate(() => SWARM.MP.me);
  await tab.evaluate(() => SWARM.mpLeave());
  await page.waitForFunction((id) => !SWARM.MP.peers.has(id), tabId, { timeout: 5000 });
  await guest.close(); await ctx2.close(); await tab.close();
  await page.evaluate(() => { SWARM.mpLeave(); Object.assign(SWARM.state.settings, { mpShare: "off", mpRoom: "", mpShareBoard: false, mpAutoAllow: false }); });
});

test("no key, no server: AI Horde jobs, Chrome built-in AI and WebLLM answer through the normal model call", async (t) => {
  if (skip) return t.skip(skip);
  // AI Horde: an async job, polled until a volunteer worker finishes it.
  const hordeSeen = { submit: null, polls: 0, apikey: null };
  await page.route("https://aihorde.net/api/v2/generate/text/async", async (r) => { hordeSeen.submit = JSON.parse(r.request().postData()); hordeSeen.apikey = r.request().headers().apikey; await r.fulfill({ status: 202, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify({ id: "job-1", kudos: 10 }) }); });
  await page.route("https://aihorde.net/api/v2/generate/text/status/job-1", (r) => { hordeSeen.polls++; const done = hordeSeen.polls >= 2; return r.fulfill({ status: 200, contentType: "application/json", headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify(done ? { done: true, is_possible: true, faulted: false, generations: [{ text: "HORDE ANSWER<|im_end|>junk", model: "koboldcpp/test-7b", worker_name: "w1" }] } : { done: false, is_possible: true, faulted: false, wait_time: 1, queue_position: 0 }) }); });
  const h = await page.evaluate(async () => { SWARM.RUN.abort = null; SWARM.HORDE.pollMs = 50; SWARM.state.settings.publicFree = true; const o = await SWARM.callModel([{ role: "system", content: "Be brief." }, { role: "user", content: "hello horde" }], { ref: "aihorde:auto", stream: false, allowFallback: false }); return { content: o.content, model: o.model, cost: o.cost, free: SWARM.isFreeRef("aihorde:auto"), inFree: SWARM.freeCandidates().includes("aihorde:auto") }; });
  await page.evaluate(() => { SWARM.state.settings.publicFree = false; });
  assert.deepEqual(h, { content: "HORDE ANSWER", model: "koboldcpp/test-7b", cost: 0, free: true, inFree: true });
  assert.equal(hordeSeen.apikey, "0000000000");
  assert.match(hordeSeen.submit.prompt, /<\|im_start\|>system\nBe brief\.<\|im_end\|>\n<\|im_start\|>user\nhello horde<\|im_end\|>\n<\|im_start\|>assistant\n$/);
  assert.deepEqual(hordeSeen.submit.models, []);
  assert.ok(hordeSeen.polls >= 2);
  await page.unroute("https://aihorde.net/api/v2/generate/text/async");
  await page.unroute("https://aihorde.net/api/v2/generate/text/status/job-1");
  // Chrome's Prompt API (stubbed: headless Chromium ships without Gemini Nano).
  const c = await page.evaluate(async () => {
    const seen = {};
    globalThis.LanguageModel = {
      availability: async () => "available",
      create: async (o) => { seen.initial = o.initialPrompts; return { promptStreaming: (text) => new ReadableStream({ start(ctl) { ctl.enqueue("NANO "); ctl.enqueue("heard: " + text); ctl.close(); } }), destroy() { seen.destroyed = true; } }; }
    };
    await SWARM.chromeAiProbe();
    const deltas = [];
    const o = await SWARM.callModel([{ role: "system", content: "sys" }, { role: "user", content: "first" }, { role: "assistant", content: "ok" }, { role: "user", content: "second" }], { ref: "chrome_ai:gemini-nano", stream: true, allowFallback: false, onDelta: (d) => deltas.push(d) });
    const ready = SWARM.providerReady("chrome_ai"), first = SWARM.freeCandidates()[0];
    delete globalThis.LanguageModel; await SWARM.chromeAiProbe();
    return { content: o.content, deltas, initial: seen.initial, destroyed: seen.destroyed, ready, first, after: SWARM.providerReady("chrome_ai") };
  });
  assert.equal(c.content, "NANO heard: second");
  assert.deepEqual(c.deltas, ["NANO ", "heard: second"]);
  assert.deepEqual(c.initial, [{ role: "system", content: "sys" }, { role: "user", content: "first" }, { role: "assistant", content: "ok" }]);
  assert.equal(c.destroyed, true); assert.equal(c.ready, true); assert.equal(c.after, false);
  assert.ok(/^ollama:|^chrome_ai:/.test(c.first));
  // WebLLM (stubbed engine: no WebGPU in CI). Calls queue on the single engine.
  const w = await page.evaluate(async () => {
    const W = SWARM.WEBLLM, keep = { load: W.load, hasGpu: W.hasGpu }, log = [];
    W.hasGpu = () => true;
    W.load = async () => ({ CreateMLCEngine: async (model, o) => { o.initProgressCallback({ text: "Loading 50%", progress: 0.5 }); log.push("load " + model); return { chat: { completions: { create: async (req) => { log.push("gen " + req.messages.at(-1).content); return (async function* () { yield { choices: [{ delta: { content: "<think>hm</think> WEB" } }] }; await new Promise((r) => setTimeout(r, 30)); yield { choices: [{ delta: { content: "LLM " + req.messages.at(-1).content } }] }; yield { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }; })(); } } } }; } });
    SWARM.state.settings.webllmEnabled = true;
    try {
      const ref = "webllm:Qwen3.5-2B-q4f16_1-MLC";
      const [a, b] = await Promise.all([SWARM.callModel([{ role: "user", content: "A" }], { ref, stream: true, allowFallback: false }), SWARM.callModel([{ role: "user", content: "B" }], { ref, stream: true, allowFallback: false })]);
      return { a: a.content, b: b.content, log, tokens: a.usage.total_tokens, inFree: SWARM.freeCandidates().includes(ref) };
    } finally { Object.assign(W, keep, { engine: null, model: "", status: "idle" }); SWARM.state.settings.webllmEnabled = false; }
  });
  assert.deepEqual(w, { a: "WEBLLM A", b: "WEBLLM B", log: ["load Qwen3.5-2B-q4f16_1-MLC", "gen A", "gen B"], tokens: 5, inFree: true });
  // The Free AI view lists all of them.
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "free"; SWARM.render(); });
  const text = await page.locator(".stage").innerText();
  assert.match(text, /No key, no server/); assert.match(text, /AI Horde/); assert.match(text, /WebLLM/); assert.match(text, /Chrome built-in AI/);
});

test("router: heuristic tiers, a free ladder, cascade escalation on refusals, orchestrator routing, and the chart", async (t) => {
  if (skip) return t.skip(skip);
  const r = await page.evaluate(async () => {
    const S = SWARM.state.settings, keep = { routeStrategy: S.routeStrategy, jevTiers: S.jevTiers, routeOrchestrator: S.routeOrchestrator, jevRouting: S.jevRouting };
    SWARM.RUN.abort = null;
    try {
      S.routeStrategy = "heuristic";
      const easy = await SWARM.routeTask("hi there"), hard = await SWARM.routeTask("Audit the session handling for security vulnerabilities and race conditions across the distributed cache.");
      const ladder = SWARM.routeTiers().map((x) => x.ref);
      const strengthOrdered = ladder.every((x, i) => i === 0 || SWARM.modelStrength(x) >= SWARM.modelStrength(ladder[i - 1]));
      S.routeStrategy = "fixed"; const fixed = await SWARM.routeTask("anything");
      // Cascade: the two cheap tiers refuse, the third does the work.
      S.routeStrategy = "cascade";
      S.jevTiers = [{ id: "trivial", label: "Trivial", criteria: "c", ref: "ollama:refuser" }, { id: "light", label: "Light", criteria: "c", ref: "ollama:refuser-b" }, { id: "standard", label: "Standard", criteria: "c", ref: "ollama:llama3.2:3b" }, { id: "hard", label: "Hard", criteria: "c", ref: "ollama:llama3.2:3b" }];
      const before = (SWARM.state.decisions || []).filter((d) => d.kind === "cascade").length;
      const a = await SWARM.runAgent({ role: "coder", task: "Write a tiny helper." }, null);
      const cascades = (SWARM.state.decisions || []).filter((d) => d.kind === "cascade").slice(0, 2).map((d) => d.verdict).reverse();
      S.routeOrchestrator = true;
      const orchEasy = SWARM.orchModelFor("hi"), orchHard = SWARM.orchModelFor("Design a migration plan for the billing database with zero downtime and a rollback path.");
      const evs = SWARM.state.events.slice(0, 6).map((e) => e.type + ": " + String(e.label).slice(0, 140));
      return { evs, routing: a.routing, easy: easy.difficulty, easySrc: easy.source, hard: hard.difficulty, strengthOrdered, allFree: ladder.every((x) => SWARM.isFreeRef(x)), fixed, status: a.status, out: a.output, cascades, newCascades: (SWARM.state.decisions || []).filter((d) => d.kind === "cascade").length - before, orchEasy, orchHard, orchModel: S.orchestratorModel };
    } finally { Object.assign(S, keep); }
  });
  assert.equal(r.easy, 0); assert.equal(r.easySrc, "local-heuristic"); assert.equal(r.hard, 3);
  assert.ok(r.strengthOrdered && r.allFree, JSON.stringify(r));
  assert.equal(r.fixed, null);
  assert.equal(r.status, "done"); assert.match(r.out, /FAKE-OLLAMA/, JSON.stringify({ evs: r.evs, routing: r.routing, c: r.cascades }));
  assert.deepEqual(r.cascades, ["Trivial → Light", "Light → Standard"]); assert.equal(r.newCascades, 2);
  assert.equal(r.orchEasy, "ollama:refuser"); assert.equal(r.orchHard, r.orchModel);
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "router"; SWARM.render(); });
  assert.equal(await page.locator(".rt-chart .rt-bar").count(), 4);
  await page.locator(".rt-chart .rt-bar").nth(0).focus();
  const tip = () => page.locator(".rt-tip").filter({ visible: true }).textContent({ timeout: 2000 });
  assert.match(await tip(), /^Trivial: \d+ tasks?$/);
  await page.evaluate(() => SWARM.render()); assert.match(await tip(), /^Trivial: \d+ tasks?$/, "a redraw keeps the label of the bar with the focus");
  assert.match(await page.locator(".stage").innerText(), /Work routed to each tier/);
  await page.screenshot({ path: path.join(outDir, "router.png") });
});

test("board, automations and the Linux OS desktop: Kanban lanes, node graph, a branching workflow, desktop apps, Liquid Glass", async (t) => {
  if (skip) return t.skip(skip);
  // A swarm in every state, so every lane and node kind has something in it.
  await page.evaluate(() => {
    const id = "sw_boardtest";
    SWARM.state.swarms = SWARM.state.swarms.filter((x) => x.id !== id);
    SWARM.state.swarms.unshift({ id, title: "Board test", status: "done", createdAt: Date.now(), handoffs: [], board: [], agents: [
      { id: "ag_run", role: "coder", task: "Build the parser", status: "running", ref: "ollama:llama3.2:3b", output: "working…" },
      { id: "ag_done", role: "researcher", task: "Find prior art", status: "done", ref: "ollama:llama3.2:3b", output: "Found three libraries.", verdict: { accepted: true } },
      { id: "ag_rev", role: "reviewer", task: "Review the API", status: "done", ref: "ollama:llama3.2:3b", output: "Unsure.", verdict: { accepted: false } },
      { id: "ag_fail", role: "coder", task: "Write the CLI", status: "failed", ref: "ollama:quota-model", error: "usage limit" },
      { id: "ag_resume", role: "coder", task: "Write the CLI (resumed)", status: "done", ref: "ollama:llama3.2:3b", output: "Done.", resumeOf: "ag_fail" }] });
    SWARM.state.currentSwarmId = id; SWARM.state.boardSource = "swarm"; SWARM.state.boardMode = "kanban";
    SWARM.state.layout = "advanced"; SWARM.state.view = "board"; SWARM.render();
  });
  const lane = (l) => page.locator(`.board-col[data-lane="${l}"] .kb-card`).count();
  assert.deepEqual([await lane("working"), await lane("review"), await lane("done"), await lane("stopped")], [1, 1, 2, 1]);
  await page.screenshot({ path: path.join(outDir, "board-kanban.png") });
  await page.click('[data-action="board-show"][data-m="nodes"]');
  assert.equal(await page.locator(".nb-node").count(), 6, "orchestrator + 5 agents");
  assert.ok(await page.locator(".nb-edge, .nb-canvas path").count() >= 5, "spawn and handoff edges are drawn");
  await page.locator('.nb-node[data-id="ag_resume"], .nb-node:has-text("resumed")').first().click().catch(() => {});
  await page.screenshot({ path: path.join(outDir, "board-nodes.png") });

  // An n8n-style workflow with a branch: command → condition → (true) agent → artifact; (false) notify must not run.
  await page.evaluate(() => { if (SWARM.COMPUTE.kind !== "local" || SWARM.COMPUTE.status !== "ready") return SWARM.computeConnect?.("local"); });
  const r = await page.evaluate(async () => {
    const n = (id, type, x, cfg, y = 100) => ({ id, type, x, y, cfg });
    const au = { id: "auto_e2e", name: "E2E branch", enabled: false, runs: [], memo: {},
      nodes: [n("t", "trigger", 0, { mode: "manual" }), n("c", "command", 220, { command: "echo AUTO-$((2+3))", timeoutSec: 30 }),
        n("if", "condition", 440, { test: "contains", value: "AUTO-5" }), n("a", "agent", 660, { role: "writer", prompt: "Summarise: {{input}} (command said {{nodes.c}})", model: "ollama:llama3.2:3b" }),
        n("o", "output", 880, { kind: "artifact", name: "auto-{{date}}.md" }), n("no", "output", 660, { kind: "notify", name: "should not run" }, 240)],
      edges: [{ from: "t", to: "c" }, { from: "c", to: "if" }, { from: "if", to: "a", branch: "true" }, { from: "if", to: "no", branch: "false" }, { from: "a", to: "o" }] };
    const list = SWARM.automations(); const i = list.findIndex((x) => x.id === au.id); if (i >= 0) list.splice(i, 1); list.unshift(au);
    SWARM.RUN.abort = null;
    const run = await SWARM.runAutomation(au, "manual");
    const art = SWARM.state.artifacts.find((x) => /^auto-\d{4}-\d\d-\d\d\.md$/.test(x.name) && /automation:E2E branch/.test(x.source || ""));
    return { status: run.status, error: run.error, steps: run.steps.map((s) => s.node + ":" + s.status + (s.branch ? "→" + s.branch : "")), cmd: run.steps.find((s) => s.node === "c")?.output, art: art?.content || "" };
  });
  assert.equal(r.status, "done", JSON.stringify(r));
  assert.deepEqual(r.steps, ["t:done", "c:done", "if:done→true", "a:done", "o:done"]);
  assert.match(r.cmd, /AUTO-5/); assert.match(r.art, /FAKE-OLLAMA/);
  await page.evaluate(() => { SWARM.state.autoSel = "auto_e2e"; SWARM.state.view = "automations"; SWARM.render(); });
  assert.equal(await page.locator(".auto-node").count(), 6);
  assert.equal(await page.locator(".auto-node.st-ok").count(), 5, "each step shows its result on the graph");
  await page.screenshot({ path: path.join(outDir, "automations.png") });

  // Linux OS: the desktop mounts, Files lists the workspace, System reads the real kernel, Terminal opens xterm.
  await page.evaluate(() => { SWARM.state.view = "linuxos"; SWARM.render(); });
  await page.waitForSelector("#osMount .os-desk .os-dock");
  assert.ok(await page.locator(".os-dock-btn").count() >= 6);
  await page.click('.os-dock-btn[data-os-app="system"]');
  await page.waitForFunction(() => /Linux|Darwin/.test(document.querySelector('.os-window[data-app="system"] .os-body')?.innerText || ""), null, { timeout: 15000 });
  await page.click('.os-dock-btn[data-os-app="terminal"]');
  await page.waitForSelector('.os-window[data-app="terminal"] .xterm', { timeout: 15000 });
  await page.evaluate(() => SWARM.render());
  assert.equal(await page.locator("#osMount .os-window").count(), 2, "windows survive a re-render");
  // Liquid Glass is on by default and really makes panels translucent with a blur.
  // (Unless the OS asks for reduced transparency, as some CI Macs do: then the blur is rightly off.)
  const glass = await page.evaluate(() => { const w = document.querySelector(".os-window"); const cs = getComputedStyle(w); return { on: document.documentElement.dataset.glass, blur: cs.backdropFilter || cs.webkitBackdropFilter, reduced: matchMedia("(prefers-reduced-transparency: reduce)").matches } });
  assert.equal(glass.on, "on"); assert.match(glass.blur, glass.reduced ? /^none$/ : /blur/);
  await page.screenshot({ path: path.join(outDir, "linux-os.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => SWARM.render());
  const wide = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1 ? [] : [...document.querySelectorAll(".stage *")].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 6).map((e) => e.tagName + "." + e.className + " " + Math.round(e.getBoundingClientRect().right)));
  assert.deepEqual(wide, [], "no sideways scroll on a phone");
  assert.ok(await page.evaluate(() => { const d = document.querySelector(".os-area").getBoundingClientRect(); return [...document.querySelectorAll(".os-window")].every((w) => w.getBoundingClientRect().right <= d.right + 1); }), "windows fit inside the desktop on a phone");
  assert.match(await page.locator(".os-clock").innerText(), /\d/, "the clock shows at once");
  await page.screenshot({ path: path.join(outDir, "linux-os-phone.png") });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.evaluate(() => { for (const b of document.querySelectorAll(".os-window .os-x")) b.click(); SWARM.state.swarms = SWARM.state.swarms.filter((x) => x.id !== "sw_boardtest"); });
});

test("Free AI view renders and screenshots cleanly", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "free"; SWARM.render(); });
  const text = await page.locator(".stage").innerText();
  assert.match(text, /Local model servers — unlimited/);
  assert.match(text, /llama3\.2:3b/);
  await page.screenshot({ path: path.join(outDir, "free-ai.png") });
  await page.evaluate(() => { SWARM.state.layout = "simple"; SWARM.render(); });
  await page.screenshot({ path: path.join(outDir, "simple.png") });
  assert.deepEqual(errors, []);
});
