/*
 * Markup in saved or imported data, in a real Chromium without a bridge: every
 * field of every record, on every screen and through the import. The rest of
 * what you saved is tested in data.e2e.mjs.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { sample, LISTS } from "./data-sample.mjs";

const html = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "app", "renderer", "swarm-os.html");
const CHROME = process.env.CHROME_PATH || ["/opt/pw-browsers/chromium-1194/chrome-linux/chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => fs.existsSync(p));
const skip = CHROME ? false : "no Chromium found (set CHROME_PATH)";
const srv = http.createServer((req, res) => {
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

/* Every saved field in turn holds markup, on every screen. A record field and a setting share a round: they rarely
   meet, and when one of them stops a screen, that screen is drawn again with each of them alone. The page is not laid
   out, and gets a moment between rounds: without one the browser keeps every page it was given and each round is slower. */
test("SECURITY: a bad value in any saved field is shown as text on every screen", { skip, timeout: 180000 }, async () => {
  const { tab, close } = await profile(); const p = await tab();
  const r = await p.evaluate(async ([base, LISTS]) => {
    const S = SWARM.state, hits = {}, skipViews = new Set(["terminal", "desktop", "linuxos", "browser"]);
    const P = (at) => '"><img data-xss="' + at.join(".") + '" src=nope onerror="window.__x=(window.__x||0)+1">';
    SWARM.DB.put = async (s, o) => o; SWARM.DB.update = async () => ({}); document.documentElement.style.display = "none";
    const def = JSON.parse(JSON.stringify(S.settings)), skin = JSON.parse(JSON.stringify(S.skin)), paths = [];
    const settings = Object.fromEntries(Object.entries({ ...def, ...base.settings }).filter(([k]) => k !== "layout"));
    const text = JSON.stringify({ ...base, settings, skin: { ...skin, ...base.skin } });
    (function walk(o, at) { for (const k in o) { if (o[k] && typeof o[k] === "object") walk(o[k], [...at, k]); else paths.push([...at, k]); } })(JSON.parse(text), []);
    const bad = (ats) => {
      const o = JSON.parse(text); for (const at of ats) { let q = o; for (const k of at.slice(0, -1)) q = q[k]; q[at.at(-1)] = P(at); }
      for (const [k, s] of Object.entries(LISTS)) S[s] = o[k]; S.settings = { ...def, ...o.settings }; S.skin = o.skin;
      S.currentSessionId = S.sessions.find((s) => s.messages?.length)?.id; S.currentSwarmId = S.swarms[0]?.id; S.selectedRun = S.runs[0]?.id; S.viewFile = S.files[0]; S.selectedArtifact = S.artifacts[0]?.id; S.autoSel = S.settings.automations?.[0]?.id; S.autoNode = S.settings.automations?.[0]?.nodes?.[0]?.id;
    };
    const draw = (v) => {
      S.layout = v === "simple" ? "simple" : "advanced"; S.chatsOpen = v === "simple"; if (S.chatsOpen) S.exportingId = S.currentSessionId; else S.view = v;
      let ok = true; try { SWARM.render(); } catch { ok = false; /* a wrong type may stop a screen; it must not run */ }
      for (const x of document.querySelectorAll("[data-xss]")) (hits[x.dataset.xss] ??= []).push(v);
      return ok;
    };
    const views = ["simple", ...SWARM.VIEWS.map((v) => v.id).filter((v) => !skipViews.has(v))], own = (at) => at[0] === "settings" || at[0] === "skin";
    const records = paths.filter((at) => !own(at)), rest = paths.filter(own), broken = []; bad([]); for (const v of views) if (!draw(v)) broken.push(v);
    for (let i = 0; i < Math.max(records.length, rest.length); i++) {
      const ats = [records[i], rest[i]].filter(Boolean); bad(ats);
      const stopped = views.filter((v) => !draw(v));
      if (stopped.length && ats.length > 1) for (const at of ats) { bad([at]); stopped.forEach(draw); }
      await new Promise((r) => setTimeout(r));
    }
    await new Promise((r) => setTimeout(r, 400));
    return { n: paths.length, broken, hits, fired: window.__x || 0 };
  }, [sample(), LISTS]);
  assert.ok(r.n > 300, "fields tried: " + r.n); assert.deepEqual(r.broken, [], "screens that do not even open with good data");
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
