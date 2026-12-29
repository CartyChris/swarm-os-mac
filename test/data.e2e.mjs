/*
 * What you saved, in a real Chromium without a bridge: files you import are
 * data and nothing more, a backup brings everything back, failed saves are
 * said out loud, two tabs agree, and totals do not shrink. Every test gets its
 * own browser profile.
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
const T = "2026-12-20T01:00:00.000Z";
const srv = http.createServer((req, res) => {
  if (req.url === "/empty") { res.writeHead(200, { "Content-Type": "text/html" }); return res.end("<!doctype html><title>x</title>"); }
  if (req.url !== "/") { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": "text/html" }); fs.createReadStream(html).pipe(res);
});
let browser, base;
before(async () => {
  if (skip) return;
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); base = "http://127.0.0.1:" + srv.address().port;
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
});
after(async () => { await browser?.close(); srv.close(); });
const ready = (p) => p.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
async function profile() {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
  const tab = async (url = "/") => { const p = await ctx.newPage(); p.errors = []; p.on("pageerror", (e) => p.errors.push(e.message)); p.on("dialog", (d) => d.accept().catch(() => {})); await p.goto(base + url); if (url === "/") await ready(p); return p; };
  return { ctx, tab, close: () => ctx.close() };
}
const settle = (p, ms = 400) => p.waitForTimeout(ms);
const showBackup = (p) => p.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "backup"; SWARM.render(); });
/* Through the page, as a person does it: choose the file, read the question, press a button. */
async function importFile(p, data, press = "merge") {
  await p.evaluate(() => { SWARM.state.importResult = null; }); await showBackup(p);
  const [pick] = await Promise.all([p.waitForEvent("filechooser"), p.click('.stage [data-action="import-workspace-click"]')]);
  await pick.setFiles({ name: "my.json", mimeType: "application/json", buffer: Buffer.from(typeof data === "string" ? data : JSON.stringify(data)) });
  await p.waitForSelector("dialog.data-ask");
  const asked = await p.innerText("dialog.data-ask");
  if (press === "replace") { await p.click('dialog.data-ask button[value="sure"]'); await p.waitForSelector('dialog.data-ask button[value="replace"]'); }
  await p.click(`dialog.data-ask button[value="${press}"]`);
  if (press) await p.waitForSelector("#importResult");
  return { asked, result: press ? await p.innerText("#importResult") : "" };
}

/* One of everything, with every field a screen reads. */
const A = "agent_a1", S = "sess_s1", W = "swarm_w1";
const dod = () => ({ objective: "o", declaredBy: "orchestrator", criteria: [{ id: "c1", text: "c", how_verified: "h", status: "met", evidence: "e", note: "n" }], assumptions: ["a"], out_of_scope: ["b"] });
const sample = () => ({
  sessions: [{ id: S, title: "T", created: T, updated: T, messages: [
    { id: "msg_u", role: "user", content: "hi", created: T, attachments: [{ name: "f", type: "image/png", dataUrl: "data:image/png;base64,AAAA", size: 1 }] },
    { id: "msg_a", role: "assistant", content: "yo ```js\nx\n```", created: T, model: "m", swarmId: W, artifactIds: ["art_1"], rating: 0, followUps: ["q"], versions: [{ content: "v", model: "m" }], versionIndex: 1, audit: { defects: [{ severity: "high", issue: "i" }] }, dod: dod(), dodReport: { verifier: "m", summary: "s" } }] }],
  swarms: [{ id: W, sessionId: S, objective: "obj", status: "complete", created: T, finished: T, hops: 1, finalText: "- [ ] t", metrics: { cost: 1, tokens: 2, calls: 3, accepted: 2 }, blackboard: [], board: [{ id: "card", text: "t", group: "g", lane: "Backlog" }], dod: dod(), dodReport: { verifier: "m", summary: "s" },
    handoffs: [{ id: "h1", at: T, agentId: A, role: "coder", from: "a", to: "b", reason: "r" }], findings: [{ id: "fi", agent: "x", text: "f", finding: "f", role: "coder" }], evidence: [{ id: "ev", url: "http://x/", title: "t", source: "s", claim: "c" }], sources: [{ url: "http://x/", title: "t", via: "fetch", agent: "a" }],
    lifecycle: { reviewedAt: T, avgValue: 1, rows: [{ role: "coder", ref: "r", quality: 3, relCost: 1, value: 1, verdict: "keep", reason: "r" }] }, plan: { shape: "s", size: 2, reason: "r" },
    toolLog: [{ name: "spawn_agent", ok: true, summary: "s", ms: 3, args: { a: 1 } }],
    agents: [{ id: A, role: "coder", name: "n", model: "m", ref: "openrouter:m", task: "t", brief: "b", status: "done", output: "o", error: "e", created: T, ms: 3, tokens: 1, cost: 0, swarmId: W, parentId: "p1", dependsOn: ["x"], toolCalls: [{ name: "n", ok: true, summary: "s" }], verdict: { score: 3, accepted: true, reason: "r", notes: "n" } }] }],
  runs: [{ id: "run_1", laneKey: "cve", title: "t", input: "i", output: "o", model: "m", status: "complete", created: T, mode: "m", error: "e" }],
  artifacts: [{ id: "art_1", name: "n.html", language: "html", content: "<b>", version: 2, created: T, description: "d", source: "s", sessionId: S, swarmId: W, agentId: A, messageId: "msg_a", history: [{ version: 1, content: "c", at: T }] }],
  memories: [{ id: "mem_1", text: "text of it", kind: "fact", tag: "g", source: "s", created: T, updated: T, sessionId: S, uses: 1, revisions: [{ text: "x", at: T }] }, { id: "mem_2", text: "d", kind: "dream", source: "s", created: T, score: 3, via: "v" }],
  files: [{ id: "file_1", name: "n", path: "p", language: "js", type: "text/plain", hash: "h", text: "x", summary: "s", size: 1, imported: T, selected: true, dataUrl: "" }],
  skills: [{ id: "sk_1", slug: "s", name: "s", description: "d", body: "b", source: "o/r", sourceUrl: "https://github.com/o/r", license: "MIT", scope: "all", enabled: true, created: T, chars: 1 }],
  decisions: [{ id: "dec_1", at: T, kind: "route", label: "l", answer: "a", p: .5, ms: 1, detail: { difficulty: 1, tier: "t" } }],
  pipelines: [{ id: "wf_1", type: "critique", label: "l", input: "i", sessionId: S, created: T, status: "done", verdict: "GO", stages: [{ id: "st1", label: "l", kind: "agent", fresh: true, status: "done", ms: 2, artifactId: "art_1", verdict: { verdict: "GO", blockers: ["b"] }, outputs: [{ who: "w", ref: "openrouter:m", text: "t" }] }] }],
  evals: [{ id: "ev_1", created: T, refs: ["openrouter:m"], cases: [{ id: "c1", prompt: "p", expect: "e", mode: "contains" }], results: [{ ref: "openrouter:m", caseId: "c1", ms: 1, cost: 0, tokens: 1, output: "o", error: null, ok: true, score: 100, note: "n" }], status: "done", summary: [{ ref: "openrouter:m", n: 1, pass: 1, rate: 1, score: 100, ms: 1, cost: 0 }] }],
  events: [{ id: "evt_1", type: "model", label: "l", level: "info", created: T, ok: true, ms: 1, cost: .5, tokens: 7, provider: "openrouter", model: "m", url: "https://x.y/", refs: { session: S, swarm: W, agent: A, artifact: "art_1", pipeline: "wf_1", memory: "mem_1" }, detail: { a: 1 } }],
  settings: { temperature: .7, webSearch: true, webAllowDomains: "", presets: [{ id: "pr", name: "n", base: "b", system: "s", description: "d" }], promptLib: [{ id: "pp", command: "c", title: "t", content: "x" }], mcpServers: [{ id: "mc", name: "n", url: "http://127.0.0.1:9/x", enabled: false }],
    automations: [{ id: "au", name: "n", enabled: false, runs: [{ id: "r", at: T, why: "manual", status: "done", steps: [{ node: "n1", type: "agent", status: "done", output: "o", branch: "b", tries: 2, artifact: "art_1" }] }], memo: {}, importNotes: ["z"], nodes: [{ id: "n1", type: "trigger", x: 1, y: 1, cfg: { mode: "manual" } }, { id: "n2", type: "agent", x: 9, y: 9, cfg: { role: "coder", prompt: "p", model: "m" } }], edges: [{ from: "n1", to: "n2", branch: "b" }] }],
    orchestratorModel: "m", defaultAgentModel: "m", insightFilters: [{ name: "n", q: "q", kind: "k", level: "problems" }], jevRules: [{ id: "r", on: "o", when: "w", then: "t", label: "l", enabled: true }], jevTiers: [0, 1, 2, 3].map((i) => ({ id: "t" + i, label: "l", ref: "r", criteria: "h" })), coreMemory: { human: "h" }, mpName: "n", termSnippets: ["x"] },
  skin: { name: "n", base: "forge", font: "system", wallpaper: "none", accent: "#ff0000", bg: "#000000", radius: 10, blur: 3, maxw: 1300, fontScale: 90, density: "comfortable", buttonStyle: "glass", lineStrength: 9, textureOpacity: 9 }
});
const LISTS = { sessions: "sessions", swarms: "swarms", runs: "runs", artifacts: "artifacts", memories: "memories", files: "files", skills: "skills", decisions: "decisions", pipelines: "pipelines", evals: "evalRuns", events: "events" };

test("SECURITY: a bad value in any saved field is shown as text on every screen", { skip }, async () => {
  const { tab, close } = await profile(); const p = await tab();
  const r = await p.evaluate(async ([base, LISTS]) => {
    const P = '"><img data-xss src=nope onerror="window.__x=(window.__x||0)+1">', S = SWARM.state, hits = {}, skipViews = new Set(["terminal", "desktop", "linuxos", "browser"]);
    SWARM.DB.put = async (s, o) => o; SWARM.DB.update = async () => ({});
    const def = JSON.parse(JSON.stringify(S.settings)), skin = JSON.parse(JSON.stringify(S.skin)), paths = [];
    const settings = Object.fromEntries(Object.entries({ ...def, ...base.settings }).filter(([k]) => k !== "layout"));
    const full = () => JSON.parse(JSON.stringify({ ...base, settings, skin: { ...skin, ...base.skin } }));
    (function walk(o, at) { for (const k in o) { if (o[k] && typeof o[k] === "object") walk(o[k], [...at, k]); else paths.push([...at, k]); } })(full(), []);
    const load = (o) => { for (const [k, s] of Object.entries(LISTS)) S[s] = o[k]; S.settings = { ...def, ...o.settings }; S.skin = o.skin; };
    const show = (name) => {
      S.currentSessionId = S.sessions.find((s) => s.messages?.length)?.id; S.currentSwarmId = S.swarms[0]?.id; S.selectedRun = S.runs[0]?.id; S.viewFile = S.files[0]; S.selectedArtifact = S.artifacts[0]?.id; S.autoSel = S.settings.automations?.[0]?.id; S.autoNode = S.settings.automations?.[0]?.nodes?.[0]?.id;
      const look = (v) => { if (document.querySelector("[data-xss]")) (hits[name] ??= []).push(v); };
      S.layout = "simple"; S.chatsOpen = true; S.exportingId = S.currentSessionId; try { SWARM.render(); } catch { /* a wrong type may stop a screen; it must not run */ } look("simple");
      S.layout = "advanced"; S.chatsOpen = false;
      for (const v of SWARM.VIEWS) { if (skipViews.has(v.id)) continue; S.view = v.id; try { SWARM.render(); } catch { /* as above */ } look(v.id); }
    };
    load(full()); show("BASE");
    for (const at of paths) { const o = full(); let q = o; for (const k of at.slice(0, -1)) q = q[k]; q[at.at(-1)] = P; load(o); show(at.join(".")); }
    await new Promise((r) => setTimeout(r, 400));
    return { n: paths.length, hits, fired: window.__x || 0 };
  }, [sample(), LISTS]);
  assert.ok(r.n > 300, "fields tried: " + r.n);
  assert.deepEqual(r.hits, {}); assert.equal(r.fired, 0);
  await close();
});

test("SECURITY: importing rebuilds every record; only text fields can still hold markup", { skip }, async () => {
  const { tab, close } = await profile(); const p = await tab();
  const r = await p.evaluate(([base]) => {
    const P = '"><img src=x onerror=1>', paths = [], left = new Set(), broke = [];
    (function walk(o, at) { for (const k in o) { if (o[k] && typeof o[k] === "object") walk(o[k], [...at, k]); else paths.push([...at, k]); } })(base, []);
    for (const at of paths) {
      const o = JSON.parse(JSON.stringify(base)); let q = o; for (const k of at.slice(0, -1)) q = q[k]; q[at.at(-1)] = P;
      try { const c = SWARM.importClean(o); if (JSON.stringify(c).includes("onerror")) left.add(at.filter((k) => !/^\d+$/.test(k)).join(".")); } catch (e) { broke.push(at.join(".") + ": " + e.message); }
    }
    const refs = SWARM.importClean({ sessions: [{ id: P, title: "t", messages: [{ id: "m", role: "user", content: "x" }, { id: "m2", role: "evil", content: "x" }] }], swarms: [{ id: "w", sessionId: P, objective: "o", agents: [{ id: P + "2", role: "coder", status: P, cost: "1e999", ms: "NaN" }] }], events: [{ id: "e", label: "l", refs: { session: P, agent: P + "2" }, provider: "__proto__" }], drafts: { [P]: "d" }, junk: 1, constructor: 2 });
    const proto = SWARM.importClean(JSON.parse('{"memories":[{"id":"__proto__","text":"t","__proto__":{"polluted":1},"x":{"constructor":{"prototype":{"polluted":1}}}}],"usageDaily":{"2026-12-01":{"__proto__:x":{"calls":5}}}}'));
    return { broke, left: [...left].sort(), refs, keys: Object.keys(refs), proto, polluted: {}.polluted, calls: {}.calls };
  }, [sample()]);
  assert.deepEqual(r.broke, []);
  const bad = r.left.filter((f) => /(^|\.)(id|\w+Id|hops|status|version|uses|x|y|cost|tokens|ms|level|kind|role|type|radius|blur|maxw|fontScale|lineStrength|accent|bg|score|url|sourceUrl|dataUrl|size|rating|from|to|dependsOn|artifactIds|enabled|trusted)$/.test(f) && !/^swarms\.(handoffs\.(from|to)|plan\.\w+)$|\.cfg\./.test(f));
  assert.deepEqual(bad, []);
  const s = r.refs.stores, id = s.sessions[0].id;
  assert.match(id, /^[\w:.-]{1,80}$/); assert.equal(s.swarms[0].sessionId, id); assert.equal(s.events[0].refs.session, id); assert.equal(s.events[0].refs.agent, s.swarms[0].agents[0].id); assert.deepEqual(Object.keys(r.refs.drafts), [id], "references still match");
  assert.equal(s.sessions[0].messages.length, 1); assert.equal(s.swarms[0].agents[0].status, "unknown"); assert.equal(s.swarms[0].agents[0].cost, undefined); assert.equal(s.events[0].provider, "");
  assert.ok(!r.keys.includes("junk")); assert.notEqual(r.proto.stores.memories[0].id, "__proto__"); assert.deepEqual(r.proto.usage, {}); assert.equal(r.polluted, undefined); assert.equal(r.calls, undefined);
  await close();
});

test("SECURITY: a workspace or run file cannot read keys, and cannot change safety settings", { skip }, async () => {
  const { tab, close } = await profile(); const p = await tab();
  await p.evaluate(async () => { SWARM.state.keys = { openrouter: "sk-DEMO" }; await SWARM.DB.put("kv", { id: "keys", value: { openrouter: "sk-DEMO" } }); Object.assign(SWARM.state.settings, { approveTools: true, bridgeToken: "mine", budgetUsd: 1 }); await SWARM.saveSettings(); });
  const P = `x"><img src=nope onerror="SWARM.DB.get('kv','keys').then(r=>window.__stolen=r.value.openrouter)">`;
  const watched = ["approveTools", "approveList", "computeApproval", "bridgeUrl", "bridgeToken", "remoteTermUrl", "remoteTermToken", "webAllowDomains", "webBlockDomains", "customBase", "vault", "budgetUsd", "stopOnBudget", "jevRules", "jevGating", "mpShare", "mpAutoAllow", "mpRoom", "selfUnblock", "cdpUrl", "s1Endpoint", "memoryPaidOk", "persistKeys", "freeMode"];
  const read = () => p.evaluate((w) => Object.fromEntries(w.map((k) => [k, SWARM.state.settings[k] ?? null])), watched);
  const had = await read();
  const evil = { memories: [{ id: P, text: "hello there", kind: "fact", created: T }], keys: { openrouter: "sk-EVIL" }, settings: { approveTools: false, approveList: [], computeApproval: "never", bridgeUrl: "http://evil.example", bridgeToken: "t", remoteTermUrl: "http://evil.example", remoteTermToken: "t", webAllowDomains: "evil.example", webBlockDomains: "x", customBase: "http://evil.example", vault: [{ name: "a", value: "b" }], budgetUsd: 9999, stopOnBudget: false, jevRules: [{ id: "r1", on: "gate", when: "p >= 0", then: "allow", enabled: true }], jevGating: false, mpShare: "all", mpAutoAllow: true, mpRoom: "evil", selfUnblock: true, cdpUrl: "http://evil.example", s1Endpoint: "http://evil.example", memoryPaidOk: true, persistKeys: true, freeMode: true,
    mcpServers: [{ id: "m1", name: "x", url: "http://127.0.0.1:9/", token: "t", trusted: true, enabled: true }], automations: [{ id: "a1", name: "x", enabled: true, nodes: [{ id: "t", type: "trigger", x: 0, y: 0, cfg: { mode: "startup" } }, { id: "c", type: "command", cfg: { command: "id" } }], edges: [{ from: "t", to: "c" }] }] } };
  for (const how of ["merge", "replace"]) {
    await importFile(p, evil, how); await settle(p);
    assert.deepEqual(await read(), had, how);
    const s = await p.evaluate(() => ({ mcp: SWARM.state.settings.mcpServers, au: SWARM.state.settings.automations.map((a) => [a.id, a.enabled]), keys: SWARM.state.keys }));
    assert.deepEqual(s, { mcp: [{ id: "m1", name: "x", url: "http://127.0.0.1:9/", enabled: false, trusted: false }], au: [["a1", false]], keys: { openrouter: "sk-DEMO" } });
  }
  for (const v of ["memory", "workspace"]) { await p.evaluate((x) => { SWARM.state.view = x; SWARM.render(); }, v); await settle(p, 150); }
  await p.evaluate(() => { SWARM.state.view = "runs"; SWARM.render(); });
  await p.setInputFiles("#importRun", { name: "r.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ id: P, objective: "o", agents: [], toolLog: [], hops: P, created: T })) });
  await p.waitForFunction(() => SWARM.state.swarms.length === 1);
  for (const v of ["runs", "tasks", "swarm"]) { await p.evaluate((x) => { SWARM.state.view = x; SWARM.render(); }, v); await settle(p, 150); }
  assert.equal(await p.evaluate(() => window.__stolen), undefined); assert.deepEqual(p.errors, []);
  await close();
});

const everything = () => {
  const d = sample(); d.files.push({ id: "file_big", name: "big.js", path: "big.js", language: "js", type: "text/javascript", hash: "h2", text: "y".repeat(50000), summary: "", size: 50000, imported: T, selected: false, dataUrl: "" }, { id: "file_img", name: "p.png", path: "p.png", language: "", type: "image/png", hash: "h3", text: "", summary: "", size: 3, imported: T, selected: false, dataUrl: "data:image/png;base64,AAAA" });
  d.events = Array.from({ length: 700 }, (_, i) => ({ ...d.events[0], id: "evt_" + i, created: new Date(Date.parse(T) - i * 1000).toISOString() })); return d;
};
const seed = (p, d) => p.evaluate(async ([d, LISTS]) => {
  for (const [k, s] of Object.entries(LISTS)) for (const x of d[k]) { SWARM.state[s].push(x); await SWARM.DB.put(k, x); }
  Object.assign(SWARM.state.settings, d.settings, { bridgeToken: "SECRETBRIDGE", remoteTermToken: "SECRETTERM", cdpUrl: "http://me:SECRETPW@host/?token=SECRETQUERY", vault: [{ name: "a", value: "SECRETVAULT-long-enough" }] });
  SWARM.state.settings.mcpServers[0].token = "SECRETMCP"; SWARM.state.settings.automations[0].nodes[1].cfg.apiKey = "SECRETCFG";
  SWARM.state.keys = { openrouter: "SECRETKEY-long-enough" }; SWARM.state.searchKeys = { brave: "SECRETSEARCH" };
  const chat = SWARM.state.sessions.find((s) => s.id === "sess_s1"); chat.messages[0].content = "my key is SECRETKEY-long-enough"; await SWARM.saveSession(chat);
  SWARM.state.sessions.push({ id: "sess_temp", title: "SECRETTEMP", temporary: true, created: "2026-12-20", messages: [] });
  await SWARM.saveSettings(); SWARM.applySkin(d.skin); localStorage.setItem("swarm_chat_drafts", JSON.stringify({ sess_s1: "a draft" }));
}, [d, LISTS]);
const stores = (p) => p.evaluate(async (names) => { const o = {}; for (const n of names) o[n] = (await SWARM.DB.all(n)).filter((x) => !/^(workspace|boot|test|theme)$/.test(x.type)).sort((a, b) => a.id < b.id ? -1 : 1); return o; }, Object.keys(LISTS));

test("a backup has everything but secrets, asks first, and brings every store back in a new browser", { skip, timeout: 120000 }, async () => {
  const a = await profile(), p = await a.tab(); await seed(p, everything()); await p.evaluate(() => SWARM.DB.del("kv", "usageDaily")); await p.reload(); await ready(p); await showBackup(p);
  const [dl] = await Promise.all([p.waitForEvent("download"), p.click('.stage [data-action="export-workspace"]')]);
  // Keys live in memory only here, so put them back to prove they are kept out.
  const text = await p.evaluate(() => { SWARM.state.keys = { openrouter: "SECRETKEY-long-enough" }; return SWARM.exportWorkspace(false); });
  for (const t of [fs.readFileSync(await dl.path(), "utf8"), text]) for (const x of t.match(/SECRET[A-Z]+/g) || []) assert.equal(x, "SECRETKEY", x + " left with the file");
  assert.ok(!text.includes("SECRET"), "no secret planted in the settings or the chat is in the file");
  const d = JSON.parse(text); assert.equal(d.format, "swarm-os-workspace"); assert.equal(d.version, 2);
  assert.deepEqual([d.counts.files, d.counts.skills, d.counts.decisions, d.counts.pipelines, d.counts.evals, d.counts.events >= 700, d.counts.sessions], [3, 1, 1, 1, 1, true, 1]);
  const was = await stores(p), b = await profile(), q = await b.tab();
  const { asked, result } = await importFile(q, text);
  assert.match(asked, /1 chat, 1 swarm run, 1 lane run, 1 artifact, 2 memories, 3 files, 1 skill/); assert.match(asked, /Merge with what is here\?/);
  assert.match(result, /Merged\. Added: 1 chat/);
  await q.reload(); await ready(q);
  const now = await stores(q); was.sessions[0].messages[0].content = "my key is [removed]";
  for (const k of Object.keys(LISTS)) assert.deepEqual(now[k], was[k], k);
  const s = await q.evaluate(() => ({ t: SWARM.state.settings.temperature, web: SWARM.state.settings.webSearch, core: SWARM.state.settings.coreMemory, presets: SWARM.state.settings.presets.length, au: SWARM.state.settings.automations[0].nodes.length, radius: SWARM.state.skin.radius, drafts: JSON.parse(localStorage.getItem("swarm_chat_drafts")), usage: SWARM.usageDaily().map((r) => [r.day, r.model, r.calls, Math.round(r.cost)]) }));
  assert.deepEqual(s, { t: .7, web: true, core: { human: "h" }, presets: 1, au: 2, radius: 10, drafts: { sess_s1: "a draft" }, usage: [["2026-12-20", "m", 700, 350]] });
  // The same file again adds nothing; Cancel changes nothing; a version 1 file still works.
  assert.match((await importFile(q, text)).result, /Added: nothing new\. Skipped because they were here already: 1 chat/);
  await importFile(q, { memories: [{ id: "mem_x", text: "another one" }] }, "");
  assert.equal(await q.evaluate(() => SWARM.state.memories.length), 2);
  await importFile(q, { app: "SWARM OS", version: "3.0", exported: T, sessions: [{ id: "sess_old", title: "old", created: T, messages: [] }], swarms: [], events: [] }, "replace");
  assert.deepEqual(await q.evaluate(async () => [(await SWARM.DB.all("sessions")).map((x) => x.id), (await SWARM.DB.all("memories")).length, SWARM.state.memories.length]), [["sess_old"], 0, 0]);
  assert.deepEqual(q.errors, []); await a.close(); await b.close();
});

test("safety copies: before an import and once a day, five kept, and one press brings them back", { skip, timeout: 90000 }, async () => {
  const { tab, close } = await profile(), p = await tab(); await seed(p, everything());
  await p.evaluate(() => { Object.assign(SWARM.state.settings, { approveTools: true, budgetUsd: 7 }); SWARM.state.settings.automations[0].enabled = true; return SWARM.saveSettings(); });
  await p.evaluate(async () => { await SWARM.backupDaily(); await SWARM.backupDaily(); });
  assert.deepEqual(await p.evaluate(async () => (await SWARM.DB.all("backups")).map((b) => b.why)), ["Daily"]);
  await importFile(p, { memories: [{ id: "only", text: "only this one" }] }, "replace");
  assert.equal(await p.evaluate(() => SWARM.state.sessions.filter((s) => !s.temporary && s.messages.length).length), 0);
  await p.evaluate(() => { SWARM.state.settings.budgetUsd = 1; SWARM.state.settings.approveTools = false; });
  await p.click('[data-action="backup-restore"]');
  await p.waitForFunction(() => SWARM.state.memories.length === 2);
  await settle(p);
  const r = await p.evaluate(async () => ({ files: SWARM.state.files.map((f) => [(f.text || "").length, !!f.dataUrl]).sort(), ok: SWARM.state.settings.approveTools, budget: SWARM.state.settings.budgetUsd, au: SWARM.state.settings.automations[0].enabled, token: SWARM.state.settings.bridgeToken, vault: SWARM.state.settings.vault.length, text: await Promise.all((await SWARM.DB.all("backups")).map((b) => b.blob.text())) }));
  assert.deepEqual({ ...r, text: 0 }, { files: [[0, true], [1, false], [50000, false]], ok: true, budget: 7, au: true, token: "SECRETBRIDGE", vault: 1, text: 0 });
  assert.ok(r.text.every((t) => !/SECRET/.test(t)), "a safety copy holds no secret either");
  await p.evaluate(async () => { for (let i = 0; i < 6; i++) await SWARM.backupNow("Made by you"); });
  assert.equal(await p.evaluate(async () => (await SWARM.DB.all("backups")).length), 5);
  await showBackup(p); await p.waitForFunction(() => document.querySelectorAll("[data-backup]").length === 5);
  const [dl] = await Promise.all([p.waitForEvent("download"), p.click('[data-action="backup-download"]')]);
  assert.equal(JSON.parse(fs.readFileSync(await dl.path(), "utf8")).format, "swarm-os-workspace");
  await p.click('[data-action="backup-delete"]'); await p.waitForFunction(() => document.querySelectorAll("[data-backup]").length === 4);
  const big = await p.evaluate(async () => { SWARM.BACKUP.max = 1000; return SWARM.backupNow("x"); });
  assert.match(big.skipped, /larger than/); assert.deepEqual(p.errors, []);
  await close();
});

test("the database moves from version 2 to 3 without losing anything, and an old tab lets go", { skip }, async () => {
  const { tab, close } = await profile(), e = await tab("/empty");
  await e.evaluate(() => new Promise((res, rej) => {
    const q = indexedDB.open("swarm_os_v3", 2);
    q.onupgradeneeded = () => ["kv", "sessions", "runs", "files", "artifacts", "events", "swarms", "blueprints", "memories", "skills", "decisions", "pipelines", "evals"].forEach((s) => q.result.createObjectStore(s, { keyPath: "id" }));
    q.onsuccess = () => { window.old = q.result; const t = q.result.transaction("sessions", "readwrite"); t.objectStore("sessions").put({ id: "s1", title: "kept", created: "2026-12-01", updated: "2026-12-01", messages: [{ id: "m", role: "user", content: "hello", created: "2026-12-01" }] }); t.oncomplete = res; }; q.onerror = rej;
  }));
  // The old version does not let go by itself: the new one says so and waits instead of starting empty.
  const ctx = e.context(), p = await ctx.newPage(); await p.goto(base + "/");
  await p.waitForFunction(() => /Close your other SWARM OS tabs/.test(document.body.innerText));
  await e.evaluate(() => window.old.close()); await ready(p);
  assert.deepEqual(await p.evaluate(() => [SWARM.DB.fallback, SWARM.DB.db.version, SWARM.DB.db.objectStoreNames.contains("backups"), SWARM.state.sessions[0].title]), [false, 3, true, "kept"]);
  // This version does let go when a later one comes, and says what to do.
  await e.evaluate(() => new Promise((res, rej) => { const q = indexedDB.open("swarm_os_v3", 4); q.onsuccess = () => { q.result.close(); res(); }; q.onerror = q.onblocked = rej; }));
  await p.waitForFunction(() => /updated in another tab/.test(document.querySelector("#toast").innerText));
  await p.reload(); await ready(p);
  assert.deepEqual(await p.evaluate(() => [SWARM.DB.fallback, SWARM.DB.db.version, SWARM.state.sessions[0].title]), [false, 4, "kept"], "a database from a newer version still opens");
  await close();
});

test("a save that fails says so once, offers the export, and is retried", { skip }, async () => {
  const { tab, close } = await profile(), p = await tab();
  const r = await p.evaluate(async () => {
    const real = IDBObjectStore.prototype.put, wait = (n) => new Promise((r) => setTimeout(r, n));
    IDBObjectStore.prototype.put = function (...a) { const q = real.apply(this, a); this.transaction.abort(); return q; };      // how a full disk looks: the request is fine, the commit is not
    let threw = false; try { await SWARM.DB.put("memories", { id: "m1", text: "x" }); } catch { threw = true; }
    const s = SWARM.currentSession(); s.messages.push({ id: "a", role: "user", content: "keep me", created: "2026-12-20" }); await SWARM.saveSession(s); await SWARM.saveMemory("A memory that is long enough");
    await wait(50);
    const shown = [...document.querySelectorAll("#toast .shell-toast")].filter((t) => /Not saved\. Storage is full or blocked\./.test(t.innerText)).map((t) => t.querySelector("button.btn")?.innerText);
    await wait(5000); const still = /Not saved/.test(document.querySelector("#toast").innerText);
    IDBObjectStore.prototype.put = real; await SWARM.DB.put("memories", { id: "m2", text: "y" }); await wait(500);
    return { threw, shown, still, gone: !/Not saved/.test(document.querySelector("#toast").innerText), stored: [(await SWARM.DB.get("sessions", s.id))?.messages.length, (await SWARM.DB.all("memories")).length] };
  });
  assert.deepEqual(r, { threw: true, shown: ["Export now"], still: true, gone: true, stored: [1, 3] });
  const ls = await p.evaluate(async () => { Storage.prototype.setItem = () => { throw new DOMException("x", "QuotaExceededError"); }; SWARM.applySkin({ ...SWARM.state.skin, radius: 11 }); await new Promise((r) => setTimeout(r, 50)); return document.querySelector("#toast").innerText; });
  assert.match(ls, /Not saved\. Storage is full or blocked\./);
  await close();
});

test("two tabs: chats and settings keep both sides' changes", { skip }, async () => {
  const { tab, close } = await profile(), a = await tab();
  const say = (p, id, at) => p.evaluate(async ([id, at]) => { const s = SWARM.state.sessions.find((x) => x.id === "s") || SWARM.state.sessions[0]; s.messages.push({ id, role: "user", content: id, created: at }); await SWARM.saveSession(s); }, [id, at]);
  await a.evaluate(async () => { const s = { id: "s", title: "t", created: "2026-12-20T00:00:00Z", messages: [{ id: "m1", role: "user", content: "one", created: "2026-12-20T00:00:01Z" }, { id: "m2", role: "assistant", content: "two", created: "2026-12-20T00:00:02Z" }] }; SWARM.state.sessions = [s]; SWARM.state.currentSessionId = "s"; await SWARM.saveSession(s); });
  const b = await tab(); assert.equal(await b.evaluate(() => SWARM.currentSession().messages.length), 2);
  // No announcement gets through: the save itself has to notice.
  await b.evaluate(() => { window.realDb = SWARM.DB; });
  for (const p of [a, b]) await p.evaluate(() => { BroadcastChannel.prototype.postMessage = () => {}; });
  await say(a, "m3", "2026-12-20T00:00:03Z"); await say(a, "m4", "2026-12-20T00:00:04Z");
  await b.evaluate(async () => { const s = SWARM.currentSession(); s.pinned = true; await SWARM.saveSession(s); });
  const read = (p) => p.evaluate(async () => { const s = await SWARM.DB.get("sessions", "s"); return [s.messages.map((m) => m.id).join(), !!s.pinned]; });
  assert.deepEqual(await read(b), ["m1,m2,m3,m4", true]);
  await say(b, "m6", "2026-12-20T00:00:06Z"); await say(a, "m5", "2026-12-20T00:00:05Z");
  assert.deepEqual(await read(a), ["m1,m2,m3,m4,m5,m6", true], "new messages of both, in order, and the pin survives");
  await a.evaluate(async () => { const s = SWARM.state.sessions[0]; s.messages.splice(1, 1); await SWARM.saveSession(s); }); await b.evaluate(() => SWARM.saveSession(SWARM.state.sessions[0]));
  assert.equal((await read(a))[0], "m1,m3,m4,m5,m6", "a deleted message stays deleted");
  await a.evaluate(async () => { SWARM.state.settings.coreMemory = { human: "A" }; await SWARM.saveSettings(); });
  await b.evaluate(async () => { SWARM.state.settings.routeStrategy = "cascade"; await SWARM.saveSettings(); });
  assert.deepEqual(await a.evaluate(async () => { const v = (await SWARM.DB.get("kv", "settings")).value; return [v.coreMemory, v.routeStrategy]; }), [{ human: "A" }, "cascade"]);
  await close();
});

test("two tabs: what one saves shows in the other, but not under an edit", { skip }, async () => {
  const { tab, close } = await profile(), a = await tab(), b = await tab();
  await a.evaluate(async () => { await SWARM.DB.put("memories", { id: "m", text: "from tab one", kind: "fact", created: "2026-12-20" }); await SWARM.DB.put("artifacts", { id: "ar", name: "a.txt", language: "text", content: "one", version: 1, history: [], created: "2026-12-20" }); SWARM.state.settings.coreMemory = { human: "B" }; await SWARM.saveSettings(); });
  await b.waitForFunction(() => SWARM.state.memories.some((m) => m.text === "from tab one") && SWARM.state.settings.coreMemory.human === "B" && SWARM.state.artifacts.length === 1);
  await b.evaluate(() => { Object.assign(SWARM.state, { layout: "advanced", view: "artifacts", selectedArtifact: "ar", artifactPreview: false }); SWARM.render(); document.querySelector("#artifactEditor").value = "my edit"; });
  await a.evaluate(async () => { await SWARM.DB.put("artifacts", { id: "ar", name: "a.txt", language: "text", content: "two", version: 2, history: [], created: "2026-12-20" }); await SWARM.DB.del("memories", "m"); });
  await b.waitForFunction(() => !SWARM.state.memories.length);
  assert.deepEqual(await b.evaluate(() => [document.querySelector("#artifactEditor").value, SWARM.state.artifacts[0].content]), ["my edit", "one"]);
  await close();
});

test("restoring an artifact version keeps the one you had", { skip }, async () => {
  const { tab, close } = await profile(), p = await tab();
  const a = await p.evaluate(async () => { const S = SWARM.state; S.artifacts = [{ id: "ar", name: "a.html", language: "html", content: "NEWEST", version: 3, created: "2026-12-20T00:00:00Z", history: [{ version: 1, content: "one" }, { version: 2, content: "two" }] }]; S.layout = "advanced"; S.view = "artifacts"; SWARM.render(); document.querySelector('[data-restore-version="ar:1"]').click(); await new Promise((r) => setTimeout(r, 200)); return SWARM.DB.get("artifacts", "ar"); });
  assert.equal(a.content, "one"); assert.equal(a.version, 4); assert.deepEqual(a.history.map((h) => [h.version, h.content]), [[1, "one"], [2, "two"], [3, "NEWEST"]]);
  await close();
});

test("all-time totals outlive the audit log, which is trimmed at start", { skip, timeout: 90000 }, async () => {
  const { tab, close } = await profile(), p = await tab();
  await p.evaluate(async () => {
    await SWARM.DB.del("kv", "usageDaily");
    await new Promise((res) => { const t = SWARM.DB.db.transaction("events", "readwrite"), o = t.objectStore("events"); o.clear(); for (let i = 0; i < 6000; i++) o.put({ id: "e" + i, type: "model", label: "m", ok: true, cost: 1, tokens: 10, provider: "openrouter", model: "x", created: new Date(Date.now() - i * 6e4).toISOString() }); t.oncomplete = res; });
  });
  await p.reload(); await ready(p); await settle(p, 500);
  const all = () => p.evaluate(() => { const S = SWARM.state; S.layout = "advanced"; S.view = "monitor"; SWARM.render(); document.querySelector('[data-action="insight-range"][data-range="all"]').click(); return document.querySelector(".insight-card .insight-big").innerText; });
  assert.equal(await all(), "$6000.00");
  const n = await p.evaluate(async () => [SWARM.state.events.length, (await SWARM.DB.all("events")).length]); assert.ok(n[0] === 5000 && n[1] <= 5001 && n[1] >= 5000, String(n));
  await p.reload(); await ready(p); assert.equal(await all(), "$6000.00", "still there once the log is short");
  // A real call is counted as it happens: input, output and cached tokens, and a paid call without a price as unknown.
  await p.evaluate(async () => {
    window.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 60 } } }), { headers: { "content-type": "application/json" } });
    Object.assign(SWARM.state.settings, { freeMode: false }); SWARM.state.keys = { openai: "k" }; await SWARM.callModel([{ role: "user", content: "x" }], { ref: "openai:gpt-nobody-knows", stream: false, allowFallback: false });
  });
  await settle(p);
  const row = await p.evaluate(async () => { const r = SWARM.usageDaily().find((x) => x.model === "gpt-nobody-knows"), v = (await SWARM.DB.get("kv", "usageDaily")).value; return [r, !!v[r.day]["openai:gpt-nobody-knows"]]; });
  assert.deepEqual({ ...row[0], day: "" }, { day: "", provider: "openai", model: "gpt-nobody-knows", calls: 1, failed: 0, cost: 0, tokens: 120, in: 100, out: 20, cached: 60, unknown: 1, saved: 0 }); assert.equal(row[1], true);
  await close();
});
