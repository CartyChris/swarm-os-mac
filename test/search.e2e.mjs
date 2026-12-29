/*
 * Search over everything, in a real Chromium: each kind of result opens at the
 * match, stored text stays text, temporary chats stay out, saves and deletes
 * show up, and a big workspace is ready and answers quickly.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { pace, under } from "./pace.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const app = path.join(root, "app", "renderer");
const CHROME = process.env.CHROME_PATH || ["/opt/pw-browsers/chromium-1194/chrome-linux/chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => fs.existsSync(p));
const server = http.createServer((req, res) => {
  const p = path.normalize(new URL(req.url, "http://x").pathname), file = path.join(app, p === "/" ? "swarm-os.html" : p);
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": file.endsWith(".html") ? "text/html; charset=utf-8" : file.endsWith(".js") ? "text/javascript" : "application/octet-stream" }); res.end(fs.readFileSync(file));
});

let browser, page, skip = null;
const errors = [];
const NASTY = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=1</script>';
before(async () => {
  if (!CHROME) { skip = "no Chromium found (set CHROME_PATH)"; return; }
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  await ctx.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
  page = await ctx.newPage(); page.setDefaultTimeout(8000);
  page.on("pageerror", (e) => { if (!/Service worker is disabled because the context is sandboxed/.test(String(e))) errors.push(String(e)); });
  await page.goto("http://127.0.0.1:" + server.address().port + "/");
  await page.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
  await page.evaluate(async (NASTY) => {
    const S = SWARM.state, day = (n) => new Date(Date.UTC(2026, 0, n)).toISOString(), pad = "Filler sentence that takes some room on the page.\n\n".repeat(12);
    const lines = Array.from({ length: 400 }, (_, i) => i === 299 ? "const kumquat = 'line 300';" : "// plain line " + (i + 1)).join("\n");
    S.sessions = [
      { id: "s1", title: "Harbour planning", created: day(1), updated: day(20), messages: Array.from({ length: 30 }, (_, i) => ({ id: "m" + i, role: i % 2 ? "assistant" : "user", content: i === 11 ? pad + "The **kumquat** ferry leaves at noon.\n\n" + pad : i === 3 ? "A pilot kumquat order" : pad, created: day(1) })) },
      { id: "s2", title: "Kumquat ferry", created: day(1), updated: day(2), messages: [{ id: "x1", role: "user", content: "nothing much", created: day(1) }] },
      { id: "s3", title: "Hostile " + NASTY, created: day(1), updated: day(3), messages: [{ id: "x2", role: "user", content: "before " + NASTY + " hostile after", created: day(1) }] }
    ];
    S.artifacts = [{ id: "a1", name: "fruit.js", language: "javascript", content: lines, created: day(5), version: 2, history: [] }, { id: "a2", name: "other" + NASTY + ".txt", language: "text", content: "hostile", created: day(4), version: 1, history: [] }];
    S.memories = [{ id: "me1", text: "Likes kumquat jam", kind: "preference", created: day(6), updated: day(6) }, ...Array.from({ length: 40 }, (_, i) => ({ id: "mf" + i, text: "Fact number " + i, kind: "fact", created: day(1), updated: day(1) }))];
    S.files = [{ id: "f1", name: "notes.md", path: "docs/notes.md", language: "markdown", size: 10, text: "para\n".repeat(300) + "a kumquat tree\n" + "para\n".repeat(300), imported: day(7) }];
    S.swarms = [{ id: "w1", sessionId: "s1", objective: "Price a stall", created: day(8), status: "complete", agents: [], toolLog: [], blackboard: [{ id: "b", agent: "coder", confidence: "high", finding: "kumquat costs 3 euro" }], metrics: {}, finalText: "Sell at 4." }];
    S.runs = [{ id: "r1", laneKey: "zz", title: "Lane one", input: "check", output: "The kumquat lane passed.", created: day(9), status: "complete", model: "m" }];
    S.skills = [{ id: "k1", slug: "peel", name: "Peeling", description: "How to peel", body: "Peel the kumquat first.", scope: "all", enabled: true, source: "me", created: day(10) }];
    S.settings.automations = [{ id: "au0", name: "First", nodes: [{ id: "t", type: "trigger", x: 0, y: 0, cfg: { mode: "manual" } }], edges: [] }, { id: "au1", name: "Second", nodes: [{ id: "t", type: "trigger", x: 0, y: 0, cfg: { mode: "manual" } }, { id: "n2", type: "agent", x: 300, y: 0, cfg: { role: "writer", prompt: "Write about kumquat" } }], edges: [] }];
    S.settings.promptLib = [{ id: "p1", command: "fruit", title: "Fruit list", content: "List every kumquat dish" }];
    S.currentSessionId = "s2"; S.layout = "simple"; S.view = "orchestrator"; SWARM.render();
  }, NASTY);
});
after(async () => { await browser?.close(); server.closeAllConnections(); server.close(); });

/* Opens the box in search mode, types, and waits for the results of exactly these words. */
const look = async (q, kind = "all") => {
  await page.evaluate(() => { if (SWARM.state.cmdkOpen) SWARM.closeCmdk(); });
  await page.keyboard.press("Control+Shift+F"); await page.fill("#cmdkInput", q);
  await page.waitForFunction((q) => SWARM.SEARCH.res?.text === q && !SWARM.SEARCH.job, q);
  if (kind !== "all") await page.click(`#searchChips [data-kind="${kind}"]`);
  return page.evaluate(() => [...document.querySelectorAll("#cmdkList .search-hit")].map((r) => ({ title: r.querySelector(".shell-cmdk-label").textContent, snip: r.querySelector(".search-snip")?.innerHTML || "", note: r.querySelector(".shell-cmdk-note").textContent, icon: !!r.querySelector(".shell-cmdk-ico svg") })));
};
const seen = (q) => page.evaluate((q) => { const el = document.querySelector(q), r = el?.getBoundingClientRect(); return !!r && r.bottom > 0 && r.top < innerHeight; }, q);
const selected = () => page.evaluate(() => { const s = getSelection(); if (!s.rangeCount) return null; const r = s.getRangeAt(0).getBoundingClientRect(), top = document.elementFromPoint(r.left + 1, r.top + r.height / 2); return { text: s.toString(), seen: r.top >= 0 && r.bottom <= innerHeight && !!top }; });

test("search: one box finds every kind, counts them and ranks the title phrase first", async (t) => {
  if (skip) return t.skip(skip);
  const rows = await look("kumquat");
  assert.equal(rows[0].title, "Kumquat ferry");
  assert.deepEqual(rows.map((r) => r.note.split(" · ")[0]).sort(), ["Artifact v2", "Automation", "Chat", "Chat", "File", "Memory", "Ops lane run", "Prompt", "Run", "Skill"]);
  assert.ok(rows.every((r) => r.icon)); assert.ok(rows.filter((r) => /<mark>/.test(r.snip)).length >= 9);
  assert.deepEqual(await page.$$eval("#searchChips .chip", (c) => c.map((x) => x.textContent)), ["All 10", "Chats 2", "Artifacts 1", "Memories 1", "Files 1", "Runs 2", "More 3"]);
  assert.equal((await look('"kumquat ferry"')).length, 2); assert.equal((await look("KUMQUÁT fer")).length, 2); assert.equal((await look("umquat")).length, 0);
});

test("search: the keyboard and what a screen reader is told", async (t) => {
  if (skip) return t.skip(skip);
  await look("kumquat");
  const at = () => page.evaluate(() => { const i = document.querySelector("#cmdkInput"), on = document.getElementById(i.getAttribute("aria-activedescendant")); return [document.activeElement === i, i.getAttribute("role"), i.getAttribute("aria-expanded"), document.getElementById(i.getAttribute("aria-controls")).getAttribute("role"), on?.getAttribute("role"), on?.getAttribute("aria-selected"), on?.id]; });
  assert.deepEqual(await at(), [true, "combobox", "true", "listbox", "option", "true", "cmdk-opt-0"]);
  await page.keyboard.press("ArrowDown"); assert.equal((await at())[6], "cmdk-opt-1");
  await page.keyboard.press("ArrowUp"); await page.keyboard.press("ArrowUp"); assert.equal((await at())[6], "cmdk-opt-9");
  const chip = () => page.$$eval('#searchChips [aria-pressed="true"]', (c) => c.map((x) => x.dataset.kind).join());
  await page.keyboard.press("Tab"); assert.equal(await chip(), "chat"); assert.equal(await page.locator("#cmdkList .search-hit").count(), 2); assert.equal((await at())[0], true);
  await page.keyboard.press("Shift+Tab"); await page.keyboard.press("Shift+Tab"); assert.equal(await chip(), "more"); assert.equal(await page.locator("#cmdkList .search-hit").count(), 3);
  await page.waitForFunction(() => document.querySelector("#cmdkSaid").textContent === "More: 3 results");
  assert.equal(await page.getAttribute("#cmdkSaid", "aria-live"), "polite");
  await page.keyboard.press("Escape"); assert.equal(await page.evaluate(() => SWARM.state.cmdkOpen), false);
});

test("search: Ctrl-K keeps its commands and adds results; Enter waits for the words just typed", async (t) => {
  if (skip) return t.skip(skip);
  await page.keyboard.press("Control+k"); assert.ok(await page.isHidden("#searchChips"));
  assert.ok(await page.locator('#cmdkList .cmdk-item:has-text("Search everything")').count());
  await page.fill("#cmdkInput", "kumquat"); await page.waitForSelector("#cmdkList .search-hit");
  assert.ok(await page.locator("#cmdkList .cmdk-item:has-text('See all 10 results')").count());
  await page.click("#cmdkList .cmdk-item:has-text('See all 10 results')");
  await page.waitForFunction(() => SWARM.SEARCH.mode && document.querySelectorAll("#cmdkList .search-hit").length === 10);
  assert.equal(await page.inputValue("#cmdkInput"), "kumquat");
  await page.keyboard.press("Escape"); await page.keyboard.press("Control+k"); await page.fill("#cmdkInput", "board");
  assert.equal(await page.locator("#cmdkList .cmdk-item").first().locator(".shell-cmdk-label").textContent(), "Go to Board");
  await page.keyboard.press("Escape");
  await look("kumquat");
  await page.evaluate(() => { const i = document.querySelector("#cmdkInput"); i.value = "harbour"; i.dispatchEvent(new Event("input", { bubbles: true })); i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await page.waitForFunction(() => !SWARM.state.cmdkOpen); assert.equal(await page.evaluate(() => SWARM.state.currentSessionId), "s1");
});

for (const layout of ["simple", "advanced"]) test(`search: a chat opens at the message, with find filled in (${layout})`, async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate((l) => { SWARM.state.layout = l; SWARM.state.view = "orchestrator"; SWARM.state.currentSessionId = "s2"; SWARM.CHATX.find.open = false; SWARM.render(); }, layout);
  await look("ferry leaves"); await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector('[data-mid="m11"]')?.classList.contains("flash"));
  const r = await page.evaluate(() => ({ sid: SWARM.state.currentSessionId, layout: SWARM.state.layout, q: document.querySelector("#chatFind").value, n: document.querySelector("#chatFindN").textContent, focus: document.activeElement.id }));
  assert.deepEqual(r, { sid: "s1", layout, q: "ferry leaves", n: "1 of 1", focus: "chatFind" });
  await page.waitForTimeout(500);
  const spot = () => page.evaluate(() => { const p = [...document.querySelectorAll('[data-mid="m11"] p')].find((x) => /ferry/.test(x.textContent)).getBoundingClientRect(); return p.top > 60 && p.bottom < innerHeight - 100; });
  assert.ok(await spot(), "the match is not on screen");
  await page.evaluate(() => SWARM.render()); await page.waitForTimeout(80); assert.ok(await spot(), "drawing again scrolled away from it");
  // The words are split by bold text: the phrase is found, and find-in-chat takes the longest word, at its first match in this message, not in the chat.
  await look('"the kumquat ferry"'); await page.keyboard.press("Enter"); await page.waitForFunction(() => document.querySelector("#chatFind")?.value === "kumquat"); assert.equal(await page.textContent("#chatFindN"), "2 of 2");
});

test("search: a redraw leaves you at the message, whatever the browser has not told us yet and however long the chat above is", async (t) => {
  if (skip) return t.skip(skip);
  const y = () => page.evaluate(() => Math.round([...document.querySelectorAll('[data-mid="l11"] p')].find((x) => /walnut/.test(x.textContent)).getBoundingClientRect().top));
  const near = async (y0, what) => { await page.waitForTimeout(150); const y1 = await y(); assert.ok(Math.abs(y1 - y0) < 5, `${what}: the message went from ${y0} to ${y1}`); };
  await page.evaluate(() => {
    const pad = "Filler sentence that takes some room on the page.\n\n".repeat(12);
    // Long replies above it fold up when find closes.
    SWARM.state.sessions.push({ id: "s4", title: "Long one", created: "2026-01-01T00:00:00Z", updated: "2026-01-01T00:00:00Z", messages: Array.from({ length: 30 }, (_, i) => ({ id: "l" + i, role: i % 2 ? "assistant" : "user", content: i === 11 ? pad + "The walnut barge leaves.\n\n" + pad : i === 5 ? pad.repeat(14) : pad, created: "2026-01-01T00:00:00Z" })) });
    // The browser reports a scroll a frame or more after it happened. Here, not at all.
    window.addEventListener("scroll", window.__late = (e) => e.stopImmediatePropagation(), true);
    SWARM.state.layout = "advanced"; SWARM.state.view = "orchestrator"; SWARM.state.currentSessionId = "s2"; SWARM.CHATX.find.open = false; SWARM.render();
  });
  t.after(() => page.evaluate(() => { window.removeEventListener("scroll", window.__late, true); SWARM.state.sessions = SWARM.state.sessions.filter((s) => s.id !== "s4"); SWARM.state.currentSessionId = "s2"; SWARM.CHATX.find.open = false; SWARM.render(); }));
  await look("walnut barge"); await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector('[data-mid="l11"]')?.classList.contains("flash")); await page.waitForTimeout(300);
  const at = await y(); assert.ok(at > 60 && at < 800, "the match is not on screen: " + at);
  await page.evaluate(() => SWARM.render()); await near(at, "drawing again");
  await page.evaluate(() => { SWARM.CHATX.find.open = false; SWARM.render(); }); await near(at, "closing find");
  await page.evaluate(() => { SWARM.state.view = "memory"; SWARM.render(); }); await page.waitForTimeout(150);
  await page.evaluate(() => { SWARM.state.view = "orchestrator"; SWARM.render(); }); await near(at, "back from another view");
});

test("search: an artifact opens in the code view at the line", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.layout = "simple"; SWARM.state.view = "orchestrator"; SWARM.render(); });
  await look("kumquat line", "artifact"); await page.keyboard.press("Enter"); await page.waitForSelector("#artifactEditor");
  const r = await page.evaluate(() => { const e = document.querySelector("#artifactEditor"), line = parseFloat(getComputedStyle(e).lineHeight), y = 300 * line - e.scrollTop; return { sel: e.value.slice(e.selectionStart, e.selectionEnd), on: document.activeElement === e, in: y > 0 && y < e.clientHeight, copies: document.querySelectorAll("#stage textarea").length, layout: SWARM.state.layout }; });
  assert.deepEqual(r, { sel: "kumquat", on: true, in: true, copies: 1, layout: "advanced" });
});

test("search: opening another artifact never puts the unsaved text of this one into it", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => { SWARM.state.selectedArtifact = "a2"; SWARM.state.view = "artifacts"; SWARM.render(); });
  await page.fill("#artifactEditor", "UNSAVED"); await look("kumquat", "artifact"); await page.keyboard.press("Enter");
  assert.match(await page.inputValue("#artifactEditor"), /^\/\/ plain line 1\n/);
});

for (const [kind, note, view, check] of [
  ["memory", "Memory", "memory", '[data-mem="me1"]'], ["file", "File", "workspace", '[data-action="close-file"]'], ["run", "Run", "swarm", "#stage"], ["run", "Ops lane run", "runs", '[data-action="close-run"]'],
  ["more", "Automation", "automations", '#autoName'], ["more", "Skill", "skills", ".agent-card.open"], ["more", "Prompt", "library", '[data-action="prompt-del"]']
]) test(`search: ${note} opens at its record`, async (t) => {
  if (skip) return t.skip(skip);
  const i = (await look("kumquat", kind)).findIndex((r) => r.note.split(" · ")[0] === note); assert.ok(i >= 0);
  await page.locator("#cmdkList .search-hit").nth(i).click(); await page.waitForSelector(check); await page.waitForTimeout(450);
  assert.equal(await page.evaluate(() => SWARM.state.view), view);
  assert.ok(await page.evaluate(() => document.querySelector("#stage").contains(document.activeElement)), "the focus is not on it");
  if (["Memory", "File", "Ops lane run", "Skill"].includes(note)) assert.deepEqual(await selected(), { text: "kumquat", seen: true });
  if (note === "Automation") assert.deepEqual(await page.evaluate(() => [document.querySelector("#autoName").value, SWARM.state.autoNode]), ["Second", "n2"]);
  if (note === "Prompt") assert.ok(await seen('[data-action="prompt-del"]'));
});

test("SECURITY: hostile text in titles, names and bodies stays text", async (t) => {
  if (skip) return t.skip(skip);
  for (const q of ["hostile", "img", "onerror", "script", "<img", "src=x"]) { const rows = await look(q); assert.ok(rows.length >= 2, q); }
  const r = await page.evaluate(() => ({ bad: document.querySelectorAll("#cmdk img,#cmdk script,#cmdk [onerror]").length, tags: [...new Set([...document.querySelectorAll("#cmdkList .search-body *")].map((x) => x.tagName))].sort(), text: document.querySelector("#cmdkList").textContent.includes('<img src=x onerror="window.__pwned=1">'), pwned: !!window.__pwned }));
  assert.deepEqual(r, { bad: 0, tags: ["MARK", "SPAN"], text: true, pwned: false });
  await page.fill("#cmdkInput", NASTY); await page.waitForFunction(() => SWARM.SEARCH.res?.text.startsWith("<img")); assert.equal(await page.evaluate(() => !!window.__pwned || !!document.querySelector("#cmdk img")), false);
});

test("search: a temporary chat, its run and its artifact stay out; saves and deletes show up", async (t) => {
  if (skip) return t.skip(skip);
  await page.evaluate(() => {
    const S = SWARM.state, at = new Date().toISOString();
    S.sessions.unshift({ id: "tmp", title: "Zucchini secret", temporary: true, created: at, updated: at, messages: [{ id: "t1", role: "user", content: "zucchini plan", created: at }] });
    S.swarms.unshift({ id: "tw", sessionId: "tmp", objective: "zucchini run", status: "complete", created: at, agents: [], toolLog: [], blackboard: [], metrics: {}, finalText: "zucchini" });
    S.artifacts.unshift({ id: "ta", name: "zucchini.txt", content: "zucchini", swarmId: "tw", created: at, version: 1, history: [] }, { id: "tb", name: "zucchini2.txt", content: "zucchini", temporary: true, created: at, version: 1, history: [] });
  });
  assert.equal((await look("zucchini")).length, 0);
  assert.ok(await page.evaluate(() => ![...SWARM.SEARCH.docs.keys()].some((k) => /:(tmp|tw|ta|tb)$/.test(k))));
  await page.evaluate(() => { SWARM.state.sessions = SWARM.state.sessions.filter((s) => s.id !== "tmp"); for (const k of ["swarms", "artifacts"]) SWARM.state[k] = SWARM.state[k].filter((x) => !/^t[wab]$/.test(x.id)); });
  // While the box is open.
  await look("zucchini");
  await page.evaluate(async () => { const m = { id: "me2", text: "Grows zucchini", kind: "fact", created: new Date().toISOString() }; SWARM.state.memories.unshift(m); await SWARM.DB.put("memories", m); });
  await page.waitForFunction(() => document.querySelectorAll("#cmdkList .search-hit").length === 1);
  await page.evaluate(async () => { const m = SWARM.state.memories[0]; m.text = "Grows leeks"; await SWARM.DB.put("memories", m); });
  await page.waitForFunction(() => !document.querySelector("#cmdkList .search-hit")); assert.equal((await look("leeks")).length, 1);
  await page.evaluate(async () => { SWARM.state.memories.shift(); await SWARM.DB.del("memories", "me2"); });
  await page.waitForFunction(() => !document.querySelector("#cmdkList .search-hit"));
  // Gone at the very moment it is opened: nothing opens, and no new chat appears.
  await look("harbour"); const n = await page.evaluate(() => { const S = SWARM.state; window.__s1 = S.sessions.find((s) => s.id === "s1"); S.sessions = S.sessions.filter((s) => s !== __s1); S.currentSessionId = "s2"; return S.sessions.length; });
  await page.keyboard.press("Enter"); await page.waitForSelector('.shell-toast:has-text("That is no longer here.")'); assert.deepEqual(await page.evaluate(() => [SWARM.state.sessions.length, SWARM.state.currentSessionId]), [n, "s2"]);
  await page.evaluate(() => { SWARM.state.sessions.push(__s1); }); await look("zz");
  // While it is closed.
  await page.keyboard.press("Escape");
  await page.evaluate(async () => { const s = SWARM.state.sessions.find((x) => x.id === "s2"); s.messages.push({ id: "x9", role: "user", content: "a courgette", created: s.created }); await SWARM.DB.put("sessions", s); SWARM.state.settings.automations[0].name = "Courgette watch"; await SWARM.saveSettings(); });
  assert.deepEqual((await look("courgette")).map((r) => r.title), ["Courgette watch", "Kumquat ferry"]);
  await page.keyboard.press("Escape");
});

test("search: a run and an artifact made in a temporary chat are marked, so they stay out after it is gone", async (t) => {
  if (skip) return t.skip(skip);
  const r = await page.evaluate(async () => {
    const S = SWARM.state, at = new Date().toISOString(); S.sessions.unshift({ id: "tmp", title: "T", temporary: true, created: at, updated: at, messages: [] });
    const w = SWARM.newSwarm("rutabaga", "tmp"), a = await SWARM.addArtifact({ name: "rutabaga.txt", content: "rutabaga", sessionId: "tmp" }), b = await SWARM.addArtifact({ name: "rutabaga.md", content: "rutabaga", sessionId: "s1" });
    S.sessions = S.sessions.filter((s) => s.id !== "tmp"); return [w.temporary, a.temporary, b.temporary];
  });
  assert.deepEqual(r, [true, true, undefined]); assert.deepEqual((await look("rutabaga")).map((x) => x.title), ["rutabaga.md"]);
  await page.keyboard.press("Escape");
});

test("search: the box fits, from a phone to a wide screen, in a dark and a light theme", async (t) => {
  if (skip) return t.skip(skip);
  for (const [w, h] of [[390, 800], [1024, 700], [1440, 900], [2560, 1300]]) for (const theme of ["nebula", "paper"]) {
    await page.setViewportSize({ width: w, height: h }); await page.evaluate((t) => { SWARM.applySkin(SWARM.themeSkin(t), false); }, theme); await look("kumquat");
    const bad = await page.evaluate(() => { const b = document.querySelector(".cmdk-box").getBoundingClientRect(); return [...document.querySelectorAll(".cmdk-box,.search-chips .chip,.search-hit,.search-snip,.search-hit .shell-cmdk-note")].filter((x) => { const r = x.getBoundingClientRect(); return r.left < b.left - 1 || r.right > b.right + 1 || r.left < 0 || r.right > innerWidth; }).map((x) => x.className); });
    assert.deepEqual(bad, [], w + " " + theme);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/search-${w}-${theme}.png` });
  }
  await page.setViewportSize({ width: 1440, height: 900 }); await page.keyboard.press("Escape");
});

test("search: 500 chats of 40 messages are ready soon, answer fast and never hold the page", async (t) => {
  if (skip) return t.skip(skip);
  const k = await pace(page), r = await page.evaluate(async () => {
    const S = SWARM.state, words = "river stone copper lantern meadow signal harbour violet engine paper winter orchard canyon market velvet summit cable forest ribbon anchor".split(" "), at = Date.UTC(2026, 0, 1);
    let n = 7; const w = () => words[(n = (n * 1103515245 + 12345) & 0x7fffffff) % words.length];
    S.sessions = Array.from({ length: 500 }, (_, i) => ({ id: "b" + i, title: w() + " " + w(), created: new Date(at).toISOString(), updated: new Date(at + i * 6e4).toISOString(), messages: Array.from({ length: 40 }, (_, j) => ({ id: i + "_" + j, role: j % 2 ? "assistant" : "user", content: (i % 7 ? "" : "é ") + Array.from({ length: 80 }, w).join(" ") + (i === 250 && j === 20 ? " quokka sighting" : ""), created: "" })) }));
    S.currentSessionId = "b0"; SWARM.render(); SWARM.SEARCH.docs.clear();
    const long = []; let last = performance.now(), on = true; const ch = new MessageChannel(); ch.port1.onmessage = () => { const now = performance.now(); long.push(now - last); last = now; if (on) ch.port2.postMessage(0); }; ch.port2.postMessage(0);
    const t0 = performance.now(); SWARM.openCmdk(true); const open = performance.now() - t0; await SWARM.SEARCH.job; const ready = performance.now() - t0;
    on = false; await new Promise((r) => setTimeout(r, 60)); const block = Math.max(...long.slice(3)), out = {}, input = document.querySelector("#cmdkInput"), type = [];
    for (const q of ["quokka", "river stone", "copper lantern mea", "zzz", "r"]) {
      for (let k = 1; k <= q.length; k++) { input.value = q.slice(0, k); const a = performance.now(); input.dispatchEvent(new Event("input", { bubbles: true })); type.push(performance.now() - a); }
      const a = performance.now(); while (SWARM.SEARCH.res?.text !== q) await new Promise((r) => setTimeout(r)); out[q] = [Math.round(performance.now() - a), SWARM.SEARCH.res.hits.length];
    }
    return { open, ready, block, type: Math.max(...type), out };
  });
  console.log("# 20,000 messages: index " + r.ready.toFixed(0) + " ms, longest step " + r.block.toFixed(1) + " ms, longest keystroke " + r.type.toFixed(1) + " ms, results [ms, hits] " + JSON.stringify(r.out));
  assert.equal(r.out.quokka[1], 1); assert.equal(r.out.zzz[1], 0);
  under(r.ready, 4000, k, "the index"); under(r.block, 250, k, "one step"); under(r.type, 150, k, "a keystroke");
  for (const [q, [ms]] of Object.entries(r.out)) under(ms, 1000, k, q);
  await page.keyboard.press("Escape");
});

test("no page errors along the way", (t) => { if (skip) return t.skip(skip); assert.deepEqual(errors, []); });
