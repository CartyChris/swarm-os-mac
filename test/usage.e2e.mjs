/*
 * The Usage page, in a real Chromium and without a bridge or a network: planted
 * days in, and what the page says about them out.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const html = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "app", "renderer", "swarm-os.html");
const CHROME = process.env.CHROME_PATH || ["/opt/pw-browsers/chromium-1194/chrome-linux/chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => fs.existsSync(p));
const skip = CHROME ? false : "no Chromium found (set CHROME_PATH)";
const srv = http.createServer((req, res) => { if (req.url !== "/") { res.writeHead(404); return res.end(); } res.writeHead(200, { "Content-Type": "text/html" }); fs.createReadStream(html).pipe(res); });
let browser, page;
const errors = [];

before(async () => {
  if (skip) return;
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
  await page.goto("http://127.0.0.1:" + srv.address().port + "/");
  await page.waitForFunction(() => window.SWARM?.state.ready, null, { timeout: 30000 });
  await page.evaluate(() => {
    window.dayAgo = (n) => { const d = new Date(), x = new Date(d.getFullYear(), d.getMonth(), d.getDate() - n), z = (v) => String(v).padStart(2, "0"); return x.getFullYear() + "-" + z(x.getMonth() + 1) + "-" + z(x.getDate()); };
    // list: [days ago, "provider:model", { cost, in, out, ... }]
    window.plant = async (list, ui = {}) => {
      const days = {};
      for (const [ago, ref, r] of list) (days[dayAgo(ago)] ||= {})[ref] = { calls: 1, failed: 0, cost: 0, tokens: (r.in || 0) + (r.out || 0), in: 0, out: 0, cached: 0, unknown: 0, saved: 0, ...r };
      await SWARM.DB.put("kv", { id: "usageDaily", value: days }); SWARM.USAGE.days = days;
      Object.assign(SWARM.USAGE_UI, { days: 30, by: "cost", table: false, group: "model", sort: "cost", dir: -1, at: "", slots: {} }, ui);
      SWARM.state.layout = "advanced"; SWARM.state.view = "usage"; SWARM.render();
    };
    window.DAYS = [
      [0, "openai:gpt-a", { calls: 4, failed: 1, cost: 1.5, in: 1000, out: 200, cached: 600, saved: .25 }],
      [0, "ollama:llama", { calls: 10, in: 50000, out: 5000 }],
      [1, "openai:gpt-b", { calls: 2, cost: .25, in: 300, out: 30 }],
      [3, "anthropic:claude-c", { calls: 1, cost: 2, in: 4000, out: 100 }],
      [3, "openrouter:m1", { calls: 1, cost: .1, in: 10, out: 1 }], [3, "openrouter:m2", { calls: 1, cost: .2, in: 10, out: 1 }], [3, "openrouter:m3", { calls: 1, cost: .3, in: 10, out: 1 }],
      [10, "openai:gpt-a", { calls: 3, cost: 3, in: 100, out: 10 }],
      [10, "openai:no-price", { calls: 5, in: 700, out: 70, unknown: 5 }],
      [60, "openai:gpt-a", { calls: 1, cost: 5, in: 100, out: 10 }],
      [200, "openai:old", { calls: 1, cost: 7, in: 100, out: 10 }],
    ];
  });
});
after(async () => { await browser?.close(); srv.closeAllConnections(); srv.close(); });

const text = (q) => page.locator(q).innerText();
const chart = () => page.locator(".usage-bar").evaluateAll((g) => g.map((x) => ({ day: x.dataset.day, sum: [...x.querySelectorAll("rect.s")].reduce((n, r) => n + Number(r.dataset.v), 0), h: [...x.querySelectorAll("rect.s")].map((r) => [Number(r.dataset.v), r.getBoundingClientRect().height]) })));
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + " is not " + b);

test("usage: the totals add up the planted days, and an unknown cost is said and leads to its price", { skip }, async () => {
  await page.evaluate(() => plant(DAYS));
  assert.match(await text('[data-usage-sum="today"]'), /\$1\.50[\s\S]*56k tokens[\s\S]*14 calls, 1 failed[\s\S]*\$0\.2500 saved by caching/);
  assert.match(await text('[data-usage-sum="7"]'), /\$4\.35[\s\S]*20 calls/);
  assert.match(await text('[data-usage-sum="30"]'), /\$7\.35[\s\S]*28 calls[\s\S]*5 calls with unknown cost/);
  assert.match(await text('[data-usage-sum="all"]'), /\$19\.35[\s\S]*30 calls/);
  assert.equal(await page.locator('[data-usage-sum="7"] [data-action="usage-price"]').count(), 0);
  await page.click('[data-usage-sum="30"] [data-action="usage-price"]');
  assert.deepEqual(await page.evaluate(() => [SWARM.state.view, document.querySelector("#price-ref").value, document.activeElement.id]), ["router", "openai:no-price", "price-in"]);
  // Nothing but unknown costs is "Unknown", never $0.
  await page.evaluate(() => plant([[0, "openai:no-price", { calls: 2, in: 5, unknown: 2 }]]));
  assert.match(await text('[data-usage-sum="today"]'), /Unknown[\s\S]*2 calls with unknown cost/);
  assert.match(await text(".usage-models"), /unknown/);
});

test("usage: range, measure, top five and Other, and the table says what the chart draws", { skip }, async () => {
  await page.evaluate(() => plant(DAYS));
  for (const [n, sum] of [[7, 4.35], [30, 7.35], [90, 12.35]]) {
    await page.click(`[data-action="usage-set"][data-k="days"][data-v="${n}"]`);
    const c = await chart(); assert.equal(c.length, n); near(c.reduce((a, b) => a + b.sum, 0), sum);
    assert.equal(c.at(-1).day, await page.evaluate(() => dayAgo(0)));
  }
  await page.click('[data-action="usage-set"][data-v="30"]');
  const legend = await page.locator(".usage-legend li").allInnerTexts();
  assert.equal(legend.length, 6); assert.match(legend[0], /gpt-a[\s\S]*\$4\.50/); assert.match(legend[5], /Other[\s\S]*\$0\.1/); assert.ok(!legend.join().includes("llama"));
  // Heights are in proportion, within a pixel or two for the gap between parts.
  const parts = (await chart()).flatMap((d) => d.h), [v, h] = parts.reduce((a, b) => (b[0] > a[0] ? b : a));
  for (const [w, k] of parts) assert.ok(Math.abs(k - w / v * h) < 2.6, `${w} is ${k}px high, ${v} is ${h}px`);
  for (const by of ["cost", "tokens"]) {
    await page.click(`[data-action="usage-set"][data-k="by"][data-v="${by}"]`);
    const c = await chart(); await page.click('[data-action="usage-set"][data-k="table"]');
    const rows = await page.locator(".usage-table tbody tr").evaluateAll((l) => l.map((r) => [...r.cells].map((x) => x.innerText.replace(/[$,]/g, "")))), head = await page.locator(".usage-table th").allInnerTexts();
    assert.equal(rows.length, 30); assert.equal(await page.locator(".usage-bar").count(), 0);
    const at = head.findIndex((x) => /total/i.test(x));
    for (const [i, r] of rows.reverse().entries()) { near(Number(r[at]), c[i].sum); near(r.slice(1, at).reduce((a, b) => a + Number(b), 0), c[i].sum); }
    await page.click('[data-action="usage-set"][data-k="table"]');
  }
  // Local use costs nothing and still shows in tokens.
  assert.match(await text(".usage-legend"), /llama[\s\S]*55,000/);
});

test("usage: each bar can be reached with the keyboard and says its exact numbers", { skip }, async () => {
  await page.evaluate(() => plant(DAYS, { days: 7 }));
  assert.equal(await page.locator('.usage-bar[tabindex="0"]').count(), 1);
  await page.locator('.usage-bar[tabindex="0"]').focus();
  assert.match(await text("#insightTip"), /Total \$1\.50[\s\S]*gpt-a[^\n]*\$1\.50/);
  await page.keyboard.press("ArrowLeft");
  assert.match(await text("#insightTip"), /gpt-b[^\n]*\$0\.25/);
  await page.evaluate(() => SWARM.render());
  assert.equal(await page.evaluate(() => document.activeElement.dataset.day === dayAgo(1)), true);
  assert.match(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), /gpt-b/);
  await page.keyboard.press("Home"); assert.equal(await page.evaluate(() => document.activeElement.dataset.day === dayAgo(6)), true);
  await page.keyboard.press("Escape"); assert.equal(await page.locator("#insightTip").count(), 0);
  await page.locator(".usage-bar").nth(6).hover(); assert.match(await text("#insightTip"), /\$1\.50/);
  await page.mouse.move(2, 2);
});

test("usage: by model and by provider, sorted by any column", { skip }, async () => {
  await page.evaluate(() => plant(DAYS));
  const names = () => page.locator(".usage-models tbody tr td:first-child b").allInnerTexts();
  assert.equal((await names())[0], "gpt-a");
  const row = await page.locator(".usage-models tbody tr").first().innerText();
  assert.match(row, /7[\s\S]*1\.1k[\s\S]*210[\s\S]*600[\s\S]*\$4\.50[\s\S]*\$0\.6429[\s\S]*61%/);
  await page.click('.usage-models [data-action="usage-sort"][data-k="calls"]'); assert.equal((await names())[0], "llama");
  await page.click('.usage-models [data-action="usage-sort"][data-k="calls"]'); assert.notEqual((await names())[0], "llama");
  await page.click('[data-action="usage-set"][data-k="group"][data-v="provider"]'); await page.click('.usage-models [data-action="usage-sort"][data-k="cost"]');
  const p = await names(); assert.match(p[0], /OpenAI/); assert.equal(p.length, 4);
});

test("usage: limits are the Router's own, and the pace needs three days with a known cost", { skip }, async () => {
  await page.evaluate(() => { Object.assign(SWARM.state.settings, { routeDayBudget: 0, budgetUsd: 3, stopOnBudget: true }); return plant(DAYS); });
  await page.fill("#routeDayCap", "8"); await page.keyboard.press("Tab");
  await page.waitForFunction(() => /of \$8\.00/.test(document.querySelector(".usage-limits").innerText));
  await page.evaluate(() => { SWARM.state.view = "router"; SWARM.render(); }); assert.equal(await page.inputValue("#routeDayCap"), "8");
  const month = await page.evaluate(() => { const d = new Date(), left = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate() - d.getDate(), ym = dayAgo(0).slice(0, 7); return DAYS.filter(([n]) => dayAgo(n).startsWith(ym)).reduce((a, x) => a + (x[2].cost || 0), 0) + 4.35 / 7 * left; });
  await page.evaluate(() => plant(DAYS));
  assert.ok((await text(".usage-limits")).includes("At this week's pace, about $" + month.toFixed(2) + " this month"), await text(".usage-limits"));
  await page.evaluate(() => plant(DAYS.filter(([n]) => n !== 1)));
  assert.doesNotMatch(await text(".usage-limits"), /pace/);
});

test("usage: CSV and JSON hold every daily row, and clearing asks first and keeps today's limit", { skip }, async () => {
  await page.evaluate(() => plant([...DAYS, [0, 'custom:=evil",x', { cost: .1 }]]));
  const save = async (a) => { const [d] = await Promise.all([page.waitForEvent("download"), page.click(`[data-action="${a}"]`)]); return [d.suggestedFilename(), fs.readFileSync(await d.path(), "utf8")]; };
  const [name, csv] = await save("usage-csv"), lines = csv.trim().split("\n");
  assert.match(name, /^swarm-os-usage-.*\.csv$/); assert.equal(lines[0], "day,provider,model,calls,failed,cost,tokens,in,out,cached,unknown,saved"); assert.equal(lines.length, 13);
  const d = await page.evaluate(() => [dayAgo(0), dayAgo(10)]);
  assert.ok(lines.includes(d[0] + ",openai,gpt-a,4,1,1.5,1200,1000,200,600,0,0.25")); assert.ok(lines.includes(d[1] + ",openai,no-price,5,0,0,770,700,70,0,5,0"));
  assert.ok(csv.includes(`custom,"'=evil"",x"`), "a name that looks like a formula stays text");
  const json = JSON.parse((await save("usage-json"))[1]); assert.equal(json.rows.length, 12); near(json.rows.reduce((n, r) => n + r.cost, 0), 19.45);
  await page.evaluate(() => { SWARM.ROUTE_H.spend[dayAgo(0)] = 1.5; });
  page.once("dialog", (x) => x.dismiss()); await page.click('[data-action="usage-clear"]'); assert.equal(await page.evaluate(() => SWARM.usageDaily().length), 12);
  page.once("dialog", (x) => x.accept()); await page.click('[data-action="usage-clear"]');
  await page.waitForSelector(".usage-empty");
  assert.match(await text(".usage-empty"), /No usage yet[\s\S]*first model call/);
  assert.deepEqual(await page.evaluate(async () => [(await SWARM.DB.get("kv", "usageDaily")).value, SWARM.ROUTE_H.spend[dayAgo(0)]]), [{}, 1.5]);
});

test("usage: what caching saved is counted per day", { skip }, async () => {
  const r = await page.evaluate(async () => {
    const S = SWARM, real = window.fetch; await plant([]);
    S.state.keys.openai = "k"; Object.assign(S.state.settings, { fallbackChain: false, cacheResponses: false, routeDayBudget: 0, stopOnBudget: false, priceOverrides: { "openai:gpt-x": { in: 10, out: 10, cached: 1 } } });
    window.fetch = (u, i) => /chat\/completions/.test(String(u)) ? Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: "x" } }], usage: { prompt_tokens: 1000, completion_tokens: 0, total_tokens: 1000, prompt_tokens_details: { cached_tokens: 800 } } }), { headers: { "content-type": "application/json" } })) : real(u, i);
    await S.callModel([{ role: "user", content: "hi" }], { ref: "openai:gpt-x", stream: false }); window.fetch = real; return S.usageDaily();
  });
  assert.equal(r.length, 1); near(r[0].saved, 800 * 9 / 1e6); assert.equal(r[0].cached, 800);
});

test("usage: colours stay apart in every theme, each with a pattern of its own, and nothing is cut off", { skip }, async () => {
  const bad = await page.evaluate(async () => {
    await plant(DAYS); const out = [], was = SWARM.state.skin, c = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const rgb = (v) => { c.fillStyle = "#000"; c.fillStyle = v; c.fillRect(0, 0, 1, 1); return [...c.getImageData(0, 0, 1, 1).data].slice(0, 3); };
    const lum = (p) => p.map((x) => (x /= 255, x <= .03928 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4)).reduce((n, x, i) => n + x * [.2126, .7152, .0722][i], 0);
    for (const t of Object.keys(SWARM.THEME_PALETTES)) {
      SWARM.applySkin(SWARM.themeSkin(t), false); SWARM.render();
      const l = [...document.querySelectorAll("#usagePat pattern")].map((p) => rgb(getComputedStyle(p.querySelector("rect")).fill)), bg = lum(rgb(SWARM.THEME_PALETTES[t].bg));
      l.forEach((a, i) => { const x = lum(a), k = (Math.max(x, bg) + .05) / (Math.min(x, bg) + .05); if (k < 2.9) out.push(`${t} ${i} contrast ${k.toFixed(2)}`);
        l.slice(i + 1).forEach((b, j) => { const d = Math.hypot(...a.map((v, n) => v - b[n])); if (d < 45) out.push(`${t} ${i}/${i + 1 + j} distance ${d.toFixed(0)}`); }); });
    }
    if (new Set([...document.querySelectorAll("#usagePat pattern")].map((p) => p.innerHTML.replace(/s\d/g, ""))).size !== 6) out.push("patterns repeat");
    SWARM.applySkin(was, false); return out;
  });
  assert.deepEqual(bad, []);
  for (const [width, height] of [[1024, 768], [390, 844]]) for (const table of [false, true]) {
    await page.setViewportSize({ width, height });
    const off = await page.evaluate(async (table) => {
      await plant([...DAYS, [0, "openrouter:" + "very-long-vendor-name/".repeat(5) + "model", { cost: 9, in: 12345678 }]], { days: 90, table }); const s = document.querySelector("#stage");
      return [document.documentElement.scrollWidth > innerWidth + 1, ...[...s.querySelectorAll("*")].filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.right > innerWidth + 1 || r.left < -1) && !e.closest("table") }).map((e) => e.tagName + "." + (e.getAttribute("class") || ""))];
    }, table);
    assert.deepEqual(off, [false], width + "px" + (table ? " table" : ""));
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.deepEqual(errors, []);
});
