/*
 * First-time setup, "What's new" and the About sheet, in a real Chromium with
 * faked providers and a faked bridge. Each test gets its own fresh browser.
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
const asset = (p) => { const f = path.join(app, p === "/" ? "swarm-os.html" : path.normalize(p)); return fs.existsSync(f) && !fs.statSync(f).isDirectory() ? { body: fs.readFileSync(f), contentType: TYPES[path.extname(f)] || "application/octet-stream" } : null; };
const server = http.createServer((req, res) => { const a = asset(new URL(req.url, "http://x").pathname); res.writeHead(a ? 200 : 404, { "content-type": a?.contentType || "text/plain" }); res.end(a?.body); });
const KEY = "sk-or-v1-SECRETSECRETSECRET1234", CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "*" };

let browser, base, skip = null;
before(async () => {
  if (!CHROME) { skip = "no Chromium found (set CHROME_PATH)"; return; }
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = "http://127.0.0.1:" + server.address().port;
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
});
after(async () => { await browser?.close(); server.closeAllConnections(); server.close(); });

/* net(request) answers calls to the outside: { status, json } or null for "cannot be reached". */
async function open(t, { net = () => null, url = base + "/", w = 1440, seed } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: 900 }, serviceWorkers: "block" }); t.after(() => ctx.close());
  const calls = [], errors = [], out = { net };
  await ctx.route((u) => u.origin !== base, async (route) => {
    const q = route.request(), u = new URL(q.url());
    if (u.origin === "https://swarm.test") { const a = asset(u.pathname); return a ? route.fulfill(a) : route.fulfill({ status: 404, body: "" }); }
    if (q.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { ...CORS, "access-control-allow-private-network": "true" } });
    calls.push({ url: q.url(), auth: q.headers().authorization || "", body: q.postData() || "" });
    const r = await out.net({ url: q.url(), path: u.pathname, host: u.host, auth: q.headers().authorization || "", body: q.postData() || "" });
    return r ? route.fulfill({ status: r.status || 200, headers: CORS, contentType: "application/json", body: JSON.stringify(r.json ?? {}) }) : route.abort();
  });
  if (seed) await ctx.addInitScript(seed);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => { if (!/Service worker is disabled/.test(String(e))) errors.push(String(e)); });
  const ready = () => page.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
  await page.goto(url); await ready();
  t.after(() => assert.deepEqual(errors, []));
  return Object.assign(out, { page, calls, ready, S: (f, a) => page.evaluate(f, a), text: (q) => page.locator(q).innerText() });
}
const models = (...ids) => ({ json: { data: ids.map((id) => ({ id })) } });
const paste = async (p, key, pid) => {
  if (!await p.locator("#setupKey").count()) await p.click('[data-how="key"]');
  if (pid) await p.selectOption("#setupProvider", pid);
  await p.fill("#setupKey", key); await p.click('[data-setup-form] [type="submit"]');
  await p.waitForFunction(() => !/Checking/.test(document.querySelector("[data-setup]")?.innerText || ""));
};
const orKey = (good) => (q) => q.path === "/api/v1/key" ? (q.auth === "Bearer " + good ? { json: { data: { label: "x" } } } : { status: 401, json: { error: { message: "bad " + q.auth } } }) : q.path === "/api/v1/models" ? models("anthropic/claude-opus-5", "b:free") : null;
/* Everything the browser keeps, as text. */
const stored = () => new Promise((ok) => { const q = indexedDB.open("swarm_os_v3"); q.onsuccess = async () => { const db = q.result, out = [JSON.stringify(localStorage)]; for (const n of db.objectStoreNames) out.push(await new Promise((r) => { const g = db.transaction(n).objectStore(n).getAll(); g.onsuccess = () => r(JSON.stringify(g.result)); })); db.close(); ok(out.join("\n")); }; });
const bridge = (servers) => (q) => q.path === "/v1/hello" ? { json: { ok: true, version: "9", localServers: servers(), clis: [], cli: [], providers: [] } } : null;
const pair = (p) => p.evaluate(async () => { Object.assign(SWARM.state.settings, { bridgeToken: "token-token-token", freeAutoSetup: false }); await SWARM.bridgeHello(true); SWARM.render(); });

test("the first screen asks how it should think, in the simple window and both chat views, and nothing is cut off", async (t) => {
  if (skip) return t.skip(skip);
  for (const w of [1440, 1024, 390]) {
    const { page, S } = await open(t, { w });
    for (const [layout, view] of [["simple", "chat"], ["advanced", "chat"], ["advanced", "orchestrator"]]) for (const how of ["local", "key"]) {
      const r = await S(async ([l, v, how]) => {
        SWARM.state.layout = l; SWARM.state.view = v; SWARM.render(); if (!document.querySelector(`[data-how=${how}][aria-expanded=true]`)) await SWARM.doAction("setup-how", document.querySelector(`[data-how=${how}]`));
        const c = document.querySelector("[data-setup]");
        return { n: document.querySelectorAll("[data-setup]").length, t: c.innerText, over: document.documentElement.scrollWidth - innerWidth, wide: [...c.querySelectorAll("*")].filter((e) => { const b = e.getBoundingClientRect(); return b.width && (b.right > innerWidth + 1 || b.left < -1); }).length };
      }, [layout, view, how]);
      assert.equal(r.n, 1, layout + " " + view); assert.match(r.t, /Pick how Swarm OS should think\./); assert.match(r.t, /A model on this computer[\s\S]*Sign in with OpenRouter[\s\S]*Paste a key[\s\S]*Skip for now/);
      assert.ok(r.over <= 0 && !r.wide, `cut off at ${w} in ${layout} ${view} ${how}: ${r.over}, ${r.wide}`);
    }
    await page.context().close();
  }
});

test("a refused key is not saved, and nothing repeats it", async (t) => {
  if (skip) return t.skip(skip);
  const { page, S, calls, text } = await open(t, { net: orKey("other") });
  calls.length = 0; await paste(page, KEY);
  assert.match(await text("[data-setup] .banner"), /OpenRouter refused this key/);
  assert.deepEqual(calls.filter((c) => c.auth).map((c) => c.url), ["https://openrouter.ai/api/v1/key"], "only the free key check was asked");
  assert.equal(await S(() => SWARM.state.keys.openrouter || ""), "");
  assert.equal(await S((k) => document.documentElement.outerHTML.includes(k), KEY), false, "the key is in the markup");
  assert.equal(await page.inputValue("#setupKey"), KEY, "the key stays in its field, to be corrected");
  assert.deepEqual(await S(() => { const i = document.querySelector("#setupKey"); return [i.type, i.autocomplete]; }), ["password", "off"]);
  assert.ok(!(await S(stored)).includes(KEY));
  await S(() => { document.querySelector("#messages").scrollTop = 0; }); assert.equal(await page.locator("#chatJump:visible").count(), 0);
  await page.fill("#setupKey", KEY + "x"); await page.waitForFunction(() => !document.querySelector("[data-setup] .banner"));
  await page.fill("#setupKey", "sk-ant-abcdefghijkl"); calls.length = 0; await page.press("#setupKey", "Enter");
  await page.waitForSelector("[data-setup] .banner"); assert.match(await text("[data-setup] .banner"), /key for Anthropic, so it was not sent/);
  assert.equal(calls.filter((c) => c.auth).length, 0); assert.equal(await page.locator('[data-action="setup-anyway"]').count(), 0);
});

test("a key that works is saved, the last step sets free mode and the daily limit, and the card does not come back", async (t) => {
  if (skip) return t.skip(skip);
  const { page, S, text, ready } = await open(t, { net: orKey(KEY) });
  await paste(page, "  " + KEY + " ");
  await page.waitForSelector('[data-action="setup-start"]');
  assert.match(await text("[data-setup]"), /OpenRouter: The key works\. 2 models available\./);
  assert.equal(await S(() => SWARM.state.keys.openrouter), KEY);
  assert.equal(await S(() => SWARM.state.settings.orchestratorModel), "openrouter:anthropic/claude-opus-5", "a slot on this provider was left alone");
  assert.ok(!(await S(stored)).includes(KEY), "not stored on the device before Remember is ticked");
  await page.check('[data-set="persistKeys"]'); await page.waitForFunction(() => SWARM.DB.get("kv", "keys").then((r) => !!r));
  await page.fill("#setupDay", "2.5"); await page.click('[data-action-change="free-toggle"]'); await page.waitForFunction(() => SWARM.state.settings.freeMode);
  assert.equal(await page.inputValue("#setupDay"), "2.5");
  await page.click('[data-action="setup-start"]');
  assert.equal(await page.locator("[data-setup]").count(), 0); assert.equal(await S(() => document.activeElement.id), "chatInput");
  await page.waitForTimeout(150); await page.reload(); await ready();
  assert.deepEqual(await S(() => [document.querySelectorAll("[data-setup]").length, SWARM.state.settings.routeDayBudget, SWARM.state.settings.freeMode, SWARM.state.keys.openrouter]), [0, 2.5, true, KEY]);
  await S(async () => { SWARM.state.settings.persistKeys = true; }); await S(() => { const b = document.createElement("input"); b.type = "checkbox"; b.dataset.set = "persistKeys"; b.checked = false; document.body.append(b); b.dispatchEvent(new Event("change", { bubbles: true })); b.remove(); });
  await page.waitForFunction(() => SWARM.DB.get("kv", "keys").then((r) => !r)); assert.ok(!(await S(stored)).includes(KEY), "unticking Remember forgets the stored copy");
});

test("a key from another provider moves the models that had none, and an unproven key is never called good", async (t) => {
  if (skip) return t.skip(skip);
  const seen = [];
  const { page, S, text } = await open(t, { net: (q) => q.host === "api.groq.com" ? (seen.push(q.auth), q.auth ? models("whisper-1", "llama-3.3-70b-versatile") : { status: 401 }) : q.host === "api.sambanova.ai" ? models("m1", "m2") : null });
  await paste(page, "sambanova-key-123", "sambanova");
  assert.match(await text("[data-setup] .banner"), /shows that list to anyone, so this does not prove the key/); assert.equal(await S(() => SWARM.state.keys.sambanova || ""), "");
  await page.selectOption("#setupProvider", "groq"); assert.equal(await page.inputValue("#setupKey"), "", "a key does not move to another provider");
  await paste(page, "gsk_1234567890", "groq"); await page.waitForSelector('[data-action="setup-start"]');
  assert.deepEqual(seen.slice(0, 2), ["Bearer gsk_1234567890", ""]);
  assert.equal(await S(() => SWARM.state.settings.orchestratorModel), "groq:llama-3.3-70b-versatile");
});

test("a provider that cannot be reached says so, and Save anyway keeps the key", async (t) => {
  if (skip) return t.skip(skip);
  const { page, S, text } = await open(t);
  await paste(page, KEY); assert.match(await text("[data-setup] .banner"), /Could not reach OpenRouter\. Check your internet/);
  assert.equal(await S(() => SWARM.state.keys.openrouter || ""), "");
  await page.click('[data-action="setup-anyway"]'); await page.waitForSelector('[data-action="setup-start"]');
  assert.match(await text("[data-setup]"), /saved, but the key is not proven yet/); assert.equal(await S(() => SWARM.state.keys.openrouter), KEY);
});

test("closing setup while a key is being checked saves nothing", async (t) => {
  if (skip) return t.skip(skip);
  let go; const wait = new Promise((r) => (go = r)), ok = orKey(KEY);
  const { page, S } = await open(t, { net: async (q) => { if (q.path.endsWith("/key")) await wait; return ok(q); } });
  await page.click('[data-how="key"]'); await page.fill("#setupKey", KEY); await page.press("#setupKey", "Enter");
  await page.waitForFunction(() => /Checking/.test(document.querySelector("[data-setup]").innerText));
  await page.click('[data-action="setup-skip"]'); go(); await page.waitForTimeout(300);
  assert.equal(await S(() => SWARM.state.keys.openrouter || ""), ""); assert.equal(await page.locator("[data-setup]").count(), 0);
});

test("local models: a server that is found can be used, and with none the two commands are there", async (t) => {
  if (skip) return t.skip(skip);
  let servers = [];
  const { page, S, text } = await open(t, { net: bridge(() => servers) });
  await page.click('[data-how="local"]'); assert.match(await text("[data-setup]"), /needs its bridge/); assert.equal(await page.locator('[data-action="setup-bridge"]').count(), 1);
  await pair(page);
  assert.deepEqual(await page.locator(".setup-cmd code").allInnerTexts(), ["brew install ollama && ollama serve", "ollama pull qwen2.5-coder:7b"]);
  servers = [{ provider: "ollama", name: "Ollama", url: "http://127.0.0.1:11434/v1", models: ["nomic-embed-text", "llama3.2", "qwen<b>"] }];
  await page.click('[data-action="setup-rescan"]'); await page.waitForFunction(() => !document.querySelector(".setup-cmd"));
  // A server is there now, so a provider works, but the card stays until the choice is made.
  assert.deepEqual(await page.locator(".setup-model option").allInnerTexts(), ["llama3.2", "qwen<b>"]);
  await page.selectOption(".setup-model select", "qwen<b>"); await page.click('[data-action="setup-local"]'); await page.waitForSelector('[data-action="setup-start"]');
  assert.equal(await S(() => SWARM.state.settings.orchestratorModel), "ollama:qwen<b>"); assert.equal(await S(() => SWARM.setupNeeded()), false);
});

test("the hosted page says why it cannot see local models", async (t) => {
  if (skip) return t.skip(skip);
  const { page, text } = await open(t, { url: "https://swarm.test/" });
  await page.click('[data-how="local"]'); assert.match(await text("[data-setup]"), /runs on the web, so it cannot see models on your computer\. That needs the Mac app, or the bridge/);
  await page.click('[data-action="setup-bridge"]'); assert.equal(await page.evaluate(() => SWARM.state.view), "bridge");
});

test("skip always works, says what is missing, and setup can be run again", async (t) => {
  if (skip) return t.skip(skip);
  const { page, S, text, ready } = await open(t);
  await page.click('[data-action="setup-skip"]'); assert.equal(await page.locator("[data-setup]").count(), 0);
  assert.match(await text(".chat-conn"), /No provider is set up yet, so nothing will run\./);
  await page.waitForTimeout(150); await page.reload(); await ready(); assert.equal(await page.locator("[data-setup]").count(), 0);
  await page.click('[data-action="setup-open"]'); assert.equal(await page.locator('.app-sheet [role=dialog] [data-setup]').count(), 1);
  await page.keyboard.press("Escape"); assert.equal(await page.locator(".app-sheet").count(), 0); assert.equal(await S(() => document.activeElement.dataset.action), "setup-open", "the focus went back");
  await S(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "providers"; SWARM.render(); }); await page.click('[data-action="setup-open"]'); assert.equal(await page.locator(".app-sheet [data-setup]").count(), 1);
  await page.click('.app-sheet [data-action="sheet-close"]');
  await S(() => SWARM.openCmdk()); await page.fill("#cmdkInput", "run setup"); await page.keyboard.press("Enter"); assert.equal(await page.locator(".app-sheet [data-setup]").count(), 1);
});

test("someone with a provider never sees the card, but a chat without one shows a line", async (t) => {
  if (skip) return t.skip(skip);
  const { page, S, text } = await open(t);
  const r = await S(() => { const n = () => { SWARM.render(); return document.querySelectorAll("[data-setup]").length; }, o = [n()]; SWARM.state.keys = { openai: "k" }; o.push(n()); SWARM.state.keys = {}; o.push(n()); SWARM.state.settings.freeMode = true; o.push(n()); SWARM.state.settings.publicFree = true; o.push(n()); SWARM.state.settings.freeMode = SWARM.state.settings.publicFree = false; SWARM.state.settings.orchestratorModel = "aihorde:auto"; o.push(n()); SWARM.state.settings.orchestratorModel = "openrouter:x"; SWARM.currentSession().messages.push({ id: "m1", role: "user", content: "hi", created: new Date().toISOString() }); o.push(n()); return o; });
  assert.deepEqual(r, [1, 0, 1, 1, 0, 0, 0], "free mode alone reaches nothing until public services are on"); assert.match(await text(".app-line"), /No provider is set up yet/);
});

test("coming back from the OpenRouter sign-in opens the last step", async (t) => {
  if (skip) return t.skip(skip);
  const { page, S, text } = await open(t, { url: base + "/?code=abc", net: (q) => q.path === "/api/v1/auth/keys" ? { json: { key: KEY } } : q.path === "/api/v1/models" ? models("a") : null, seed: () => { if (location.search) { localStorage.setItem("swarmos.setup", "1"); localStorage.setItem("swarmos.pkce", "v"); } } });
  assert.match(await text(".app-sheet"), /Signed in to OpenRouter\.[\s\S]*Free mode[\s\S]*Start/); assert.equal(await S(() => localStorage.getItem("swarmos.setup")), null);
  await page.click('[data-action="setup-start"]'); assert.equal(await page.locator("[data-setup]").count(), 0);
});

test("every Show me in what's new leads somewhere: a view, or the open search box", async (t) => {
  if (skip) return t.skip(skip);
  const { page, S } = await open(t), items = await S(() => SWARM.WHATS_NEW); assert.equal(items.length, 6); assert.equal(items.filter((n) => n.find).length, 1);
  for (const n of items) {
    await S(() => { SWARM.state.layout = "simple"; SWARM.state.view = "orchestrator"; SWARM.newsOpen(); });
    await page.getByRole("button", { name: "Show me: " + n.title, exact: true }).click();
    assert.deepEqual(await S(() => [SWARM.state.view, SWARM.state.sheet, !!SWARM.state.cmdkOpen]), [n.view, "", !!n.find], n.title);
    if (n.find) { assert.equal(await S(() => document.activeElement.id), "cmdkInput"); await page.keyboard.press("Escape"); }
  }
});

test("what's new is offered once per version, and never on first use", async (t) => {
  if (skip) return t.skip(skip);
  const { page, S, ready, text } = await open(t); const line = page.locator('[data-action="news-dismiss"]');
  assert.equal(await line.count(), 0);
  const old = async () => { await S(() => localStorage.setItem("swarmos.seen", "0.9 2026-01-01")); await page.reload(); await ready(); };
  await old(); assert.match(await text(".app-line"), /Updated\.\s*See what's new/);
  await S(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "chat"; SWARM.render(); }); assert.equal(await line.count(), 1);
  await line.click(); assert.equal(await line.count(), 0); await page.reload(); await ready(); assert.equal(await line.count(), 0);
  await old(); await page.click('[data-action="news"]:visible'); assert.equal(await page.locator(".news-item").count(), await S(() => SWARM.WHATS_NEW.length)); assert.ok(await S(() => SWARM.WHATS_NEW.length >= 6 && SWARM.WHATS_NEW.every((n) => SWARM.VIEWS.some((v) => v.id === n.view))));
  await page.click('[data-action="news-go"][data-view="backup"]'); assert.deepEqual(await S(() => [SWARM.state.view, SWARM.state.layout, SWARM.state.sheet]), ["backup", "advanced", ""]);
  await page.reload(); await ready(); assert.equal(await line.count(), 0);
  await S(async () => { await SWARM.saveSettings(); localStorage.removeItem("swarmos.seen"); }); await page.reload(); await ready(); assert.equal(await line.count(), 1, "someone who used it before this existed is told too");
  await S(() => { SWARM.state.layout = "advanced"; SWARM.render(); }); await page.click('.side-foot [data-action="news"]'); assert.equal(await page.locator(".news-item").count(), 6);
});

test("About shows the state of the app, and the diagnostics hold no key, token or chat text", async (t) => {
  if (skip) return t.skip(skip);
  const { page, S, text } = await open(t);
  await S(() => {
    window.__copied = ""; Object.defineProperty(navigator, "clipboard", { value: { writeText: async (x) => { window.__copied = x; } } });
    const st = SWARM.state; st.layout = "advanced"; st.keys = { openai: "sk-LEAK-openai-1" }; st.searchKeys = { tavily: "LEAK-search-1" };
    Object.assign(st.settings, { bridgeToken: "LEAK-bridge-1", remoteTermToken: "LEAK-term-1", vault: [{ name: "v", value: "LEAK-vault-1" }], mcpServers: [{ id: "m", name: "LEAK-mcpname-1", url: "https://user:LEAK-pw-1@mcp.test/s/LEAK-path-1/mcp?token=LEAK-query-1", token: "LEAK-mcp-1", enabled: true }] });
    st.bridge = { ...st.bridge, connected: true, version: "2 LEAK-bridge-1" };
    SWARM.currentSession().title = "LEAK-title-1"; SWARM.currentSession().messages.push({ id: "m1", role: "user", content: "LEAK-chat-1", created: new Date().toISOString() }); SWARM.render();
  });
  await page.click("button.logo"); await page.waitForSelector('[data-action="about-copy"]:not([disabled])');
  const about = await text(".app-sheet"); assert.match(about, /Version\s+1\.2\.0[\s\S]*Build[\s\S]*Local web page[\s\S]*Connected[\s\S]*Storage used\s+[\d.]+ MB of \d+ MB/);
  assert.equal(await page.getAttribute(".about-text a", "href"), "https://github.com/CartyChris/swarm-os-mac/releases");
  await page.click('[data-action="about-copy"]'); const got = await S(() => window.__copied);
  assert.match(got, /App: SWARM OS/); assert.match(got, /MCP servers: mcp\.test: /); assert.doesNotMatch(got, /LEAK/);
  assert.doesNotMatch(about, /LEAK-(?!bridge)/);
  await S(async () => { window.__copied = ""; await SWARM.doAction("diag-run"); await SWARM.doAction("diag-copy"); }); assert.match(await S(() => window.__copied), /App: /); assert.doesNotMatch(await S(() => window.__copied), /LEAK/);
});
