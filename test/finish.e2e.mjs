/*
 * Loose ends between the parts of the app, in a real Chromium: memories found
 * together appear together, a kept message never shows something old, ids are
 * text, and a pairing token is not sent on to another address.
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
const moved = [];                       // what reached the address the "bridge" redirects to
const server = http.createServer((req, res) => {
  if (req.url === "/") { res.writeHead(200, { "content-type": "text/html" }); return fs.createReadStream(html).pipe(res); }
  if (req.url === "/moved") { moved.push(req.headers["x-swarm-token"] || "no token"); res.writeHead(200, { "content-type": "application/json" }); return res.end('{"ok":true,"providers":["openai"]}'); }
  if (req.url.startsWith("/v1/")) { req.resume(); res.writeHead(307, { location: "/moved" }); return res.end(); }
  res.writeHead(404); res.end();
});
let browser, page, base;
const errors = [];
before(async () => {
  if (skip) return;
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); base = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
  page = await ctx.newPage(); page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(base + "/"); await page.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
});
after(async () => { await browser?.close(); server.closeAllConnections(); server.close(); });

test("memories found in one message appear together, however slow the disk is", { skip }, async () => {
  const r = await page.evaluate(async () => {
    const S = SWARM.state, put = SWARM.DB.put; S.memories = []; S.settings.memoryExtract = true;
    let go; const slow = new Promise((r) => (go = r));
    SWARM.DB.put = async function (store, o, x) { if (store === "memories") await slow; return put.call(this, store, o, x); };
    const work = SWARM.extractMemories("I prefer TypeScript over Python for examples. Please always answer in short sentences. My name is Chris Example.", "ok", null);
    while (!S.memories.length) await new Promise((r) => setTimeout(r, 10));
    const early = S.memories.length, again = SWARM.saveMemory("Please always answer in short sentences.", { kind: "preference" });
    go(); await work; const op = (await again).op; SWARM.DB.put = put;
    return { early, op, all: S.memories.length, stored: (await SWARM.DB.all("memories")).length };
  });
  assert.deepEqual(r, { early: 3, op: "noop", all: 3, stored: 3 });
});

test("a kept message shows every change to what it is made of", { skip }, async () => {
  const r = await page.evaluate(() => {
    const S = SWARM.state, at = "2026-12-20T01:00:00.000Z", stale = [], shown = {};
    const dod = (n) => ({ objective: "goal " + n, declaredBy: "orchestrator", criteria: [{ id: "c", text: "crit " + n, how_verified: "how " + n, status: "met", evidence: "ev " + n, note: "note " + n }], assumptions: ["as " + n], out_of_scope: ["oos " + n] });
    const reply = (n, i) => ({ content: `Reply ${n} with \`code\`.\n\n\`\`\`html title="${n}.html"\n<!doctype html>\n<p>${n}</p>\n\`\`\``, model: "model-" + n, created: at, swarmId: "w" + i, artifactIds: ["a" + i], dod: dod(n), dodReport: { verifier: "ver " + n, summary: "sum " + n, results: [{ text: "miss " + n, status: "met" }] } });
    const run = (i) => ({ id: "w" + i, sessionId: "s", objective: "o", status: "complete", created: at, metrics: { cost: 1, tokens: 1200, cachedTokens: 300, calls: 2, unknownCalls: 0, unknownTokens: 50 }, agents: [{ id: "g" + i, role: "coder", status: "done", model: "m" }, { id: "h" + i, role: "coder", status: "running", model: "m" }], toolLog: [{ name: "tool" + i, ok: true, summary: "did " + i, ms: 5 }], blackboard: [], handoffs: [] });
    S.swarms = [run(1), run(2)]; S.artifacts = [1, 2].map((i) => ({ id: "a" + i, name: "file" + i + ".html", language: "html", content: "x", version: 1, history: [], created: at }));
    const u = { id: "u", role: "user", content: "ask\n\n<swarm-context>\nctx\n</swarm-context>", created: at, attachments: [{ name: "one.txt" }] };
    const m = { id: "m", role: "assistant", ...reply("now", 1), rating: 0, interrupted: true, reasoning: "why", audit: { revised: false, defects: [{ severity: "high", issue: "flaw" }] }, followUps: ["next one"], versions: [reply("old", 2)], versionIndex: 1 };
    S.sessions = [{ id: "s", title: "Chat", temporary: true, created: at, updated: at, messages: [u, m] }]; S.currentSessionId = "s"; S.layout = "simple"; SWARM.render();
    const now = () => [...document.querySelectorAll("#messages>[data-mid]")].map((n) => n.outerHTML.replace(/\b(cb)\d+/g, "$1")).join("\n");
    const check = (name) => { SWARM.render(); const kept = now(); SWARM.MSGS.cache.clear(); SWARM.render(); if (now() !== kept) stale.push(name); return kept; };
    const paths = (o, at = []) => Object.keys(o).flatMap((k) => o[k] && typeof o[k] === "object" ? paths(o[k], [...at, k]) : [[...at, k]]);
    let n = 0;
    for (const [name, o] of Object.entries({ user: u, reply: m, run1: S.swarms[0], run2: S.swarms[1], art1: S.artifacts[0], art2: S.artifacts[1] })) for (const p of paths(o)) for (const old of name === "user" ? [1] : [1, 0]) {
      if (/^(id|role|versionIndex|swarmId|sessionId)$/.test(p.at(-1)) && p.length === 1) continue;
      m.versionIndex = old; check("");
      let q = o; for (const k of p.slice(0, -1)) q = q[k]; const k = p.at(-1), was = q[k];
      q[k] = typeof was === "number" ? was + 7 : typeof was === "boolean" ? !was : k === "status" ? "unmet" : k === "created" ? "2026-11-02T03:04:00.000Z" : was + " CHANGED"; n++;
      check([name, ...p].join(".") + (old ? "" : " (older version shown)")); q[k] = was;
    }
    m.versionIndex = 1; check("");
    const say = (name, change, back) => { const a = check(""); change(); const b = check(name); shown[name] = a !== b; back(); };
    const w = S.swarms[0].metrics;
    say("unknown cost", () => { w.unknownCalls = 1; }, () => { w.unknownCalls = 0; }); say("cached tokens", () => { w.cachedTokens = 9000; }, () => { w.cachedTokens = 300; });
    say("interrupted", () => { m.interrupted = false; }, () => { m.interrupted = true; }); say("a run starts", () => { SWARM.RUN.active = true; }, () => { SWARM.RUN.active = false; });
    say("review", () => { m.audit.revised = true; }, () => { m.audit.revised = false; }); say("no review", () => { const a = m.audit; m.audit = null; w.audit = a; }, () => { m.audit = w.audit; delete w.audit; });
    say("another file", () => { u.attachments.push({ name: "two.txt" }); }, () => { u.attachments.pop(); }); say("rating", () => { m.rating = 1; }, () => { m.rating = 0; });
    say("another agent", () => { S.swarms[0].agents.push({ id: "z", role: "qa", status: "done" }); }, () => { S.swarms[0].agents.pop(); }); say("another tool call", () => { S.swarms[0].toolLog.push({ name: "late", ok: false, summary: "no", ms: 1 }); }, () => { S.swarms[0].toolLog.pop(); });
    say("no longer last", () => { S.sessions[0].messages.push({ id: "n", role: "user", content: "more", created: at }); }, () => { S.sessions[0].messages.pop(); });
    say("artifact gone", () => { S.artifacts.push(S.artifacts.shift()); S.artifacts.pop(); }, () => {});
    say("cards off", () => { S.settings.artifactCards = false; }, () => { S.settings.artifactCards = true; });
    return { n, stale: stale.filter(Boolean), silent: Object.keys(shown).filter((k) => !shown[k]) };
  });
  assert.ok(r.n > 100, "changes tried: " + r.n);
  assert.deepEqual(r.stale, [], "kept messages that did not follow a change"); assert.deepEqual(r.silent, [], "changes nobody could see");
});

test("SECURITY: ids of queued messages and trace steps are text", { skip }, async () => {
  const n = await page.evaluate(async () => {
    const P = '"><img data-xss src=nope>', S = SWARM.state; let n = 0; const look = () => { SWARM.render(); n += document.querySelectorAll("[data-xss]").length; };
    SWARM.CHATX.queue.push({ id: P, sid: S.currentSessionId, text: "later", attachments: [], held: true }); S.layout = "simple"; look();
    S.layout = "advanced"; S.view = "orchestrator"; look(); SWARM.CHATX.queue.length = 0;
    SWARM.RUN.spans = [{ id: P, kind: "model", label: "one", t0: 1, ms: 5 }, { id: "b", parent: P, kind: "tool", label: "two", t0: 2, ms: 1 }]; S.view = "trace"; look();
    [...document.querySelectorAll('[data-action="insight-span"]')][0].click(); await new Promise((r) => setTimeout(r, 50)); look(); SWARM.RUN.spans = []; return n;
  });
  assert.equal(n, 0);
});

test("SECURITY: a bridge address that redirects does not get the pairing token sent on", { skip }, async () => {
  const r = await page.evaluate(async (url) => {
    Object.assign(SWARM.state.settings, { bridgeUrl: url, bridgeToken: "PAIRING" }); await SWARM.bridgeHello(true); const on = SWARM.state.bridge.connected;
    SWARM.state.bridge.connected = true; const post = await SWARM.computeConnect("local").then(() => "answered", (e) => "refused: " + e.message);
    SWARM.state.bridge.connected = false; return { on, post };
  }, base);
  assert.equal(r.on, false); assert.deepEqual(moved, [], JSON.stringify(r));
});

test("no page errors along the way", { skip }, () => assert.deepEqual(errors, []));
