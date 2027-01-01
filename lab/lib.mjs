/* Lab helpers: a static server with a scripted model, demo data, pictures printed into the job log. Never part of the pull request. */
import fs from "node:fs"; import path from "node:path"; import http from "node:http"; import { fileURLToPath } from "node:url"; import { chromium } from "playwright-core";
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.join(root, "app", "renderer"), CHROME = process.env.CHROME_PATH;
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".png": "image/png", ".webmanifest": "application/json" };
export const MODEL = { reply: null, calls: [] };
export const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/models") { res.writeHead(200, { "content-type": "application/json" }); return res.end('{"data":[{"id":"t"}]}'); }
  if (u.pathname === "/chat/completions") {
    let s = ""; req.on("data", (c) => (s += c)); return req.on("end", async () => {
      const b = JSON.parse(s); MODEL.calls.push(b);
      const r = (MODEL.reply && await MODEL.reply(b)) || { text: "An answer." };
      const delta = r.call ? { tool_calls: [].concat(r.call).map((c, i) => ({ index: i, id: "c" + MODEL.calls.length + i, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) } : { content: r.text };
      if (!b.stream) { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ choices: [{ message: { role: "assistant", ...delta }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 100 } })); }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (r.slow) for (const p of r.text.match(/[\s\S]{1,40}/g)) { if (res.destroyed) return; res.write("data: " + JSON.stringify({ choices: [{ delta: { content: p } }] }) + "\n\n"); await new Promise((x) => setTimeout(x, r.slow)); }
      else res.write("data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n");
      res.end("data: " + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 100 } }) + "\n\ndata: [DONE]\n\n");
    });
  }
  const f = u.pathname === "/" && process.env.APP_HTML ? process.env.APP_HTML : path.join(app, u.pathname === "/" ? "swarm-os.html" : path.normalize(u.pathname)), ok = fs.existsSync(f) && !fs.statSync(f).isDirectory();
  res.writeHead(ok ? 200 : 404, { "content-type": TYPES[path.extname(f)] || "application/octet-stream" }); res.end(ok ? fs.readFileSync(f) : "");
});
export const errors = [];
export async function start(opt = {}) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port, browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  const open = async (o = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block", ...o });
    if (!opt.net && !o.net) await ctx.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
    const page = await ctx.newPage(); page.on("pageerror", (e) => { if (!/Service worker is disabled/.test(String(e))) errors.push(String(e)); });
    await page.goto(base + "/"); await page.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
    await page.evaluate((url) => {
      const S = SWARM.state; S.keys = { custom: "k" };
      Object.assign(S.settings, { customBase: url, setupDone: true, freeMode: false, freeAutoSetup: false, memoryExtract: false, followUps: true, critiqueRevise: false, jevRoster: false, fallbackChain: false });
      for (const k of ["orchestratorModel", "defaultAgentModel", "judgeModel", "verifierModel"]) S.settings[k] = "custom:t"; SWARM.render();
    }, base);
    return page;
  };
  return { base, browser, open, stop: async () => { await browser.close(); server.closeAllConnections(); server.close(); } };
}
/* A believable chat and a swarm in mid-run. */
export const demo = ({ agents = 9, live = true, messages = 3 } = {}) => {
  const S = SWARM.state, now = Date.now(), iso = (s) => new Date(now - s * 1000).toISOString(), roles = ["researcher", "coder", "architect", "critic", "security", "qa", "designer", "writer", "synthesizer"];
  const tasks = ["Find how three field-service apps handle offline sync and conflicts", "Build the sync engine with a queue, retries and a conflict log", "Draw the data model and the boundaries between modules", "Argue against last-write-wins and name the cases it loses data", "Check the sync endpoint for replay and injection", "Write the tests for offline edits on two devices", "Design the conflict screen for a phone", "Write the setup guide for a new technician", "Join everything into one plan"];
  const models = ["claude-sonnet-4.6", "gpt-5.2", "glm-5.3", "kimi-k3", "qwen2.5-coder:7b"], text = "The queue keeps each edit with its base version. When the phone is back online the engine sends edits in order, and a rejected edit opens the conflict screen instead of overwriting. ".repeat(6);
  const sid = "sess_demo", wid = "swarm_demo", st = (i) => !live ? "done" : i < agents * .45 ? "done" : i === Math.ceil(agents * .45) ? "failed" : "running";
  const A = Array.from({ length: agents }, (_, i) => ({ id: "agent_" + i, swarmId: wid, role: roles[i % 9], name: i < 9 ? null : "part " + i, provider: "custom", model: models[i % 5], ref: "custom:" + models[i % 5], task: tasks[i % 9], doneCriteria: [], status: st(i), output: text, reasoning: "", error: st(i) === "failed" ? "OpenRouter 429: rate limit reached for this model" : null, started: iso(95 - (i % 9) * 6), finished: st(i) === "running" ? null : iso(40 - (i % 9) * 3), ms: st(i) === "running" ? 0 : 38000 + i * 1900, tokens: 4200 + i * 730, cost: .012 + i * .004, verdict: st(i) === "done" && i % 2 === 0 ? { accepted: i !== 2, score: 91 - i * 3, reason: "Concrete and sourced.", defects: [] } : null, toolCalls: Array.from({ length: i % 4 }, (_, k) => ({ name: ["web_search", "fetch_url", "post_finding"][k], args: { q: "offline sync" }, ok: true, at: iso(60 - k * 9), gist: "" })), searched: [], context: null, spec: {}, needs: i === 8 ? [{ name: "a", agentId: "agent_1" }] : null }));
  const dod = { objective: "Plan and build offline sync", declaredBy: "orchestrator", declaredAt: iso(100), criteria: [["The engine survives a restart with edits still queued", "met"], ["Two phones editing one job never lose an edit without a notice", "met"], ["The conflict screen fits a 390 px phone", "partial"], ["Every claim about other apps has a link", live ? "pending" : "met"]].map(([t, s], i) => ({ id: "dod" + (i + 1), text: t, how_verified: "Open the file and run it", status: live ? "pending" : s, evidence: live ? "" : "“The queue keeps each edit with its base version.”", note: "" })), out_of_scope: [], assumptions: [] };
  const sw = { id: wid, sessionId: sid, objective: "Plan and build offline sync for our field service app", created: iso(110), status: live ? "running" : "complete", finished: live ? null : iso(2), blueprint: "auto", dod, dodReport: live ? null : { verifiedAt: iso(3), verifier: "custom:t", met: 3, partial: 1, unmet: 0, pending: 0, summary: "One criterion needs another look." }, agents: A, hops: 3, blackboard: [{ id: "b1", agent: "researcher", agentId: "agent_0", model: "m", finding: "Two of the three apps show a conflict list; none merges fields silently.", confidence: "high", source: "https://example.com/sync", at: iso(50) }], toolLog: [{ id: "t1", name: "define_done", args: {}, at: iso(100), ms: 12, ok: true, summary: "4 criteria declared" }, { id: "t2", name: "spawn_swarm", args: { agents: A.map((a) => ({ role: a.role })) }, at: iso(98), ms: 61000, ok: true, summary: agents + " agents · 4 returned" }], handoffs: [{ id: "h", at: iso(30), agentId: "agent_" + Math.ceil(agents * .45), role: "security", from: "custom:a", to: "custom:b", reason: "rate limit" }], metrics: { calls: 31, agents, tokens: 91200, cost: .41, accepted: 3, rejected: 1, failed: 1 } };
  S.swarms = [sw, ...S.swarms.filter((x) => x.id !== wid)]; S.currentSwarmId = wid;
  const long = "## What I would build\n\nKeep a **queue of edits** on the phone and send them in order. Each edit carries the version it was made on, so the server can tell a late edit from a conflicting one.\n\n| Approach | Loses data | Effort |\n|---|---|---|\n| Last write wins | Yes, silently | Low |\n| Edit queue with base version | No | Medium |\n| Full CRDT | No | High |\n\n1. Store edits in IndexedDB before the screen updates.\n2. Retry with backoff, and keep the order per job.\n3. Show a conflict screen when the base version is old.\n\n```js title=\"queue.js\"\nexport async function push(edit) {\n  await db.put('queue', { ...edit, base: edit.version, at: Date.now() });\n  schedule();\n}\n```\n\nThe one open question is how long a phone may stay offline before its edits need a review.";
  const msgs = [];
  for (let i = 0; i < messages; i++) { msgs.push({ id: "u" + i, role: "user", content: i === messages - 1 ? "Plan and build offline sync for our field service app" : "Question " + i + ": what should we do about offline edits?", created: iso(400 - i) }); msgs.push({ id: "a" + i, role: "assistant", content: i === messages - 1 && live ? "The research is back. Two of three apps show a conflict list, so I am building that." : long, model: "claude-sonnet-4.6", created: iso(390 - i), artifactIds: [], swarmId: i === messages - 1 ? wid : null, streaming: i === messages - 1 && live, dod: i === messages - 1 && !live ? dod : undefined, dodReport: i === messages - 1 && !live ? sw.dodReport : undefined }); }
  S.sessions = [{ id: sid, title: "Offline sync for field service", created: iso(500), updated: iso(1), messages: msgs }, ...["Price list for the spring event", "Why does the build fail on Windows?", "Tetris with a pause button"].map((t, i) => ({ id: "s" + i, title: t, created: iso(90000 * (i + 1)), updated: iso(90000 * (i + 1)), messages: [] }))]; S.currentSessionId = sid;
  Object.assign(SWARM.RUN, { active: live, hop: 3, startedAt: performance.now() - 95000 }); Object.assign(SWARM.RUN.metrics, { calls: 31, agents, tokens: 91200, cost: .41, byModel: { "custom:claude-sonnet-4.6": { calls: 12, tokens: 41000, ms: 91000, cost: .22 }, "custom:gpt-5.2": { calls: 8, tokens: 30000, ms: 61000, cost: .19 } } });
  SWARM.render();
};
export async function shot(page, name, o = {}) {
  const b = await page.screenshot({ type: "jpeg", quality: o.q || 55, fullPage: !!o.full }), s = b.toString("base64");
  for (let i = 0; i < s.length; i += 6000) console.log("@@IMG " + name + " " + i / 6000 + " " + s.slice(i, i + 6000));
}
