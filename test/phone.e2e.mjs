/*
 * The app as an iPhone shows it from the Home Screen: drawn under the clock and over the home bar.
 * A desktop browser has no safe areas, so the test sets the four the app reads (--sat, --sar, --sab, --sal)
 * to the phone's own numbers and checks that nothing to press lies under either edge.
 *
 * Runs in Chromium and, when Playwright's WebKit is installed, in WebKit (Safari's engine).
 * Pictures land in test-results/phone/. APP_HTML=<file> tests another copy of the app.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { chromium, webkit } from "playwright-core";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appDir = path.join(root, "app", "renderer");
// An older copy asks for the safe areas directly; hand it the same numbers.
const html = fs.readFileSync(process.env.APP_HTML || path.join(appDir, "swarm-os.html"), "utf8").replace(/env\(safe-area-inset-(top|right|bottom|left)\)/g, (m, side) => `var(--sa${side[0]})`);
const outDir = path.resolve(root, process.env.PHONE_SHOTS || path.join("test-results", "phone"));
fs.mkdirSync(outDir, { recursive: true });
const CHROME = process.env.CHROME_PATH || ["/opt/pw-browsers/chromium-1194/chrome-linux/chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => fs.existsSync(p));

// Points and safe areas of the screens people carry; "air" is the one this was first seen on.
const PHONES = {
  air: { width: 420, height: 912, sat: 68, sar: 0, sab: 34, sal: 0 },
  pro: { width: 402, height: 874, sat: 62, sar: 0, sab: 34, sal: 0 },
  mini: { width: 375, height: 812, sat: 50, sar: 0, sab: 34, sal: 0 },
  se: { width: 375, height: 667, sat: 20, sar: 0, sab: 0, sal: 0 },
  "air-landscape": { width: 912, height: 420, sat: 0, sar: 68, sab: 21, sal: 68 }
};

let server, base;
before(async () => {
  server = http.createServer((req, res) => {
    const name = decodeURIComponent(new URL(req.url, "http://x").pathname).slice(1);
    if (!name || name === "swarm-os.html") return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
    const file = path.join(appDir, name);
    if (!file.startsWith(appDir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": /\.js$/.test(file) ? "text/javascript" : /\.css$/.test(file) ? "text/css" : /\.png$/.test(file) ? "image/png" : "application/json" }).end(fs.readFileSync(file));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${server.address().port}/`;
});
after(() => server?.close());

/** What an iPhone would draw on top of the app, so the pictures show what is covered. */
async function phoneChrome(page, p) {
  await page.evaluate((p) => {
    document.getElementById("fake-phone")?.remove();
    const d = document.createElement("div");
    d.id = "fake-phone";
    d.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:100000;font:600 16px system-ui;color:#fff";
    d.innerHTML = (p.sat >= 40 ? `<div style="position:absolute;left:50%;top:11px;width:120px;height:36px;margin-left:-60px;border-radius:20px;background:#000"></div>` : "")
      + (p.sat ? `<div style="position:absolute;left:36px;top:${Math.max(2, p.sat / 2 - 10)}px;text-shadow:0 0 4px #000">3:00</div>` : "")
      + (p.sab ? `<div style="position:absolute;left:50%;bottom:8px;width:140px;height:5px;margin-left:-70px;border-radius:3px;background:#fff"></div>` : "");
    document.body.append(d);
  }, p);
}

async function open(browser, t, name, init) {
  const p = PHONES[name];
  const ctx = await browser.newContext({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: 2, hasTouch: true, serviceWorkers: "block" });
  t.after(() => ctx.close());
  const page = await ctx.newPage();
  if (init) await page.addInitScript(init);
  const errors = [];
  // Blocking service workers makes Playwright touch them inside the sealed preview frames too; that complaint is its own.
  page.on("pageerror", (e) => { if (!/sandboxed and lacks/.test(e.message)) errors.push(e.message); });
  await page.goto(base);
  await page.waitForFunction(() => window.SWARM?.state?.ready, null, { timeout: 30000 });
  await page.addStyleTag({ content: `:root{--sat:${p.sat}px!important;--sar:${p.sar}px!important;--sab:${p.sab}px!important;--sal:${p.sal}px!important}*{animation:none!important;transition:none!important}` });
  return { page, p, errors };
}

const show = (page, layout, view) => page.evaluate(([layout, view]) => {
  Object.assign(SWARM.state, { layout, view, sideDrawer: false, chatsOpen: false }); SWARM.render(); window.scrollTo(0, 0);
}, [layout, view]);

/** Controls that the phone's own furniture lies on. Rows that slide sideways may run past the side edges. */
const covered = (page, p, within) => page.evaluate(([p, within]) => {
  const bad = [];
  for (const el of document.querySelectorAll(within)) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || r.right <= 0 || r.left >= innerWidth) continue;
    const slides = el.closest(".subtabs");
    const why = r.top < p.sat - 0.5 ? "under the status bar" : r.bottom > innerHeight - Math.min(p.sab, 14) + 0.5 ? "on the home bar"
      : !slides && (r.left < p.sal - 0.5 || r.right > innerWidth - p.sar + 0.5) ? "in the side cut-out" : "";
    if (why) bad.push(`${el.tagName.toLowerCase()} "${(el.getAttribute("aria-label") || el.textContent).trim().slice(0, 30)}" ${why} (${Math.round(r.left)},${Math.round(r.top)} to ${Math.round(r.right)},${Math.round(r.bottom)})`);
  }
  return bad;
}, [p, within]);

const VIEWS = ["orchestrator", "chat", "board", "swarm", "multiplayer", "tasks", "dod", "jev", "router", "arena",
  "artifacts", "linuxos", "terminal", "desktop", "automations", "workflows", "workspace", "ops", "sandbox",
  "memory", "dreams", "activity", "usage", "monitor", "trace", "evals", "runs",
  "browser", "tools", "skills", "library", "bridge", "providers", "free", "studio", "backup"];

/** The keyboard of a phone: the page keeps its height and only the part you can see gets shorter. */
const KEYBOARD = `(() => {
  const v = new EventTarget();
  window.__keys = 0;
  Object.defineProperties(v, { height: { get: () => innerHeight - window.__keys }, width: { get: () => innerWidth }, offsetTop: { get: () => 0 }, offsetLeft: { get: () => 0 }, scale: { get: () => 1 } });
  Object.defineProperty(window, "visualViewport", { configurable: true, get: () => v });
})()`;

function appTests(engineName, browser) {
  test(`${engineName}: every screen fits a phone, and only the middle scrolls`, async (t) => {
    const { page, p, errors } = await open(browser, t, "air");
    const problems = [], cut = [];
    for (const view of VIEWS) {
      await show(page, "advanced", view);
      await page.waitForTimeout(120);
      await phoneChrome(page, p);
      await page.screenshot({ path: path.join(outDir, `${engineName}-view-${view}.jpg`), type: "jpeg", quality: 60, scale: "css" });
      const r = await page.evaluate(() => {
        const page = document.scrollingElement, stage = document.querySelector("#stage"), bar = document.querySelector(".topbar");
        stage.scrollTop = stage.scrollHeight;
        const nav = document.querySelector("#mobileNav").getBoundingClientRect(), last = [...stage.querySelectorAll("*")].filter((e) => e.getClientRects().length && (!e.checkVisibility || e.checkVisibility()) && !e.closest("[style*='position:absolute']"));
        const lowest = Math.max(0, ...last.filter((e) => !e.children.length).map((e) => { let b = e.getBoundingClientRect().bottom; for (let x = e.parentElement; x && x !== stage; x = x.parentElement) if (/auto|scroll|hidden|clip/.test(getComputedStyle(x).overflowY)) b = Math.min(b, x.getBoundingClientRect().bottom); return b; }));
        const cut = [...stage.querySelectorAll("h2,h3,h4,p,button,.btn,.metric b,.metric span,label")].filter((e) => { const c = getComputedStyle(e); return e.clientWidth && c.overflow !== "visible" && (e.scrollWidth > e.clientWidth + 1 || e.scrollHeight > e.clientHeight + 2); }).map((e) => e.textContent.trim().slice(0, 40));
        page.scrollTop = 400;
        return { pageMoved: page.scrollTop, barTop: bar.getBoundingClientRect().top, wide: Math.max(page.scrollWidth - innerWidth, stage.scrollWidth - stage.clientWidth), hidden: Math.round(lowest - nav.top), cut };
      });
      await page.screenshot({ path: path.join(outDir, `${engineName}-view-${view}-end.jpg`), type: "jpeg", quality: 60, scale: "css" });
      await page.evaluate(() => document.getElementById("fake-phone").remove());
      if (r.pageMoved) problems.push(`${view}: the whole page scrolls`);
      if (r.barTop !== 0) problems.push(`${view}: the top bar moved to ${r.barTop}`);
      if (r.wide > 1) problems.push(`${view}: ${r.wide}px too wide`);
      if (r.hidden > 1) problems.push(`${view}: ${r.hidden}px of the end stays under the bottom bar`);
      const tab = await page.evaluate(() => { const nav = document.querySelector(".topbar .subtabs"), on = nav.querySelector("button.active"); const a = nav.getBoundingClientRect(), b = on.getBoundingClientRect(); return b.left >= a.left - 1 && b.right <= a.right + 1; });
      if (!tab) problems.push(`${view}: its tab is out of sight`);
      if (view === "orchestrator" || view === "chat") {
        const room = await page.evaluate(() => { document.querySelector("#stage").scrollTop = 0; const m = document.querySelector("#messages"), send = document.querySelector('.composer [data-action="send"]'), nav = document.querySelector("#mobileNav").getBoundingClientRect(); return { messages: m.clientHeight, send: send.getBoundingClientRect().bottom, nav: nav.top }; });
        if (room.messages < 120) problems.push(`${view}: only ${room.messages}px for messages`);
        if (room.send > room.nav + 1) problems.push(`${view}: Send is under the bottom bar`);
      }
      if (r.cut.length) cut.push(`${view}: ${r.cut.join(" | ")}`);
    }
    if (cut.length) console.log("Cut off text:\n" + cut.join("\n"));
    assert.deepEqual(problems, []);
    assert.deepEqual(errors, []);
  });

  test(`${engineName}: a redraw keeps your place, and another screen starts at its top`, async (t) => {
    const { page } = await open(browser, t, "air");
    await show(page, "advanced", "providers");
    const at = await page.evaluate(() => { const s = document.querySelector("#stage"); s.scrollTop = 500; SWARM.render(); return document.querySelector("#stage").scrollTop; });
    assert.equal(at, 500);
    await page.click('#mobileNav [data-gnav="memory"]');
    assert.equal(await page.evaluate(() => document.querySelector("#stage").scrollTop), 0);
  });

  for (const layout of ["advanced", "simple"]) {
    test(`${engineName}: with the keyboard up, the header and the message box stay on screen (${layout})`, async (t) => {
      const { page, p } = await open(browser, t, "air", KEYBOARD);
      for (const view of layout === "simple" ? ["orchestrator"] : ["orchestrator", "chat"]) {
        await show(page, layout, view);
        await page.focus("#chatInput");
        await page.evaluate(() => { window.__keys = 380; visualViewport.dispatchEvent(new Event("resize")); });
        await page.waitForTimeout(200);
        const r = await page.evaluate((header) => ({ head: document.querySelector(header).getBoundingClientRect().top, box: document.querySelector("#chatInput").getBoundingClientRect(), send: document.querySelector('[data-action="send"]').getBoundingClientRect().bottom, nav: document.querySelector("#mobileNav").getClientRects().length, left: innerHeight - window.__keys }), layout === "simple" ? ".simple-bar" : ".topbar");
        await page.screenshot({ path: path.join(outDir, `${engineName}-keyboard-${layout}-${view}.jpg`), type: "jpeg", quality: 60, scale: "css" });
        assert.equal(r.head, 0, `${view}: header moved`);
        assert.ok(r.box.top >= p.sat && r.box.bottom <= r.left + 1, `${view}: the message box is at ${Math.round(r.box.top)} to ${Math.round(r.box.bottom)}, the keyboard starts at ${r.left}`);
        assert.ok(r.send <= r.left + 1, `${view}: Send ends at ${Math.round(r.send)}, the keyboard starts at ${r.left}`);
        assert.equal(r.nav, 0, `${view}: the bottom bar sits on the keyboard`);
        await page.evaluate(() => { document.activeElement.blur(); window.__keys = 0; visualViewport.dispatchEvent(new Event("resize")); });
        await page.waitForTimeout(200);
        assert.equal(await page.evaluate(() => document.documentElement.dataset.kb || ""), "");
      }
    });
  }
}

for (const [engineName, engine, options] of [["chromium", chromium, { executablePath: CHROME }], ["webkit", webkit, {}]]) {
  let browser;
  try { browser = await engine.launch(options); } catch (e) {
    if (process.env.REQUIRE_ENGINES) throw e;
    test(`phone screens (${engineName})`, { skip: "this browser is not installed" }, () => {});
    continue;
  }
  after(() => browser.close());
  appTests(engineName, browser);

  for (const name of Object.keys(PHONES)) {
    test(`${engineName} ${name}: the bars stay clear of the clock and the home bar`, async (t) => {
      const { page, p, errors } = await open(browser, t, name);
      const shot = async (label) => { await phoneChrome(page, p); await page.screenshot({ path: path.join(outDir, `${engineName}-${name}-${label}.jpg`), type: "jpeg", quality: 70, scale: label === "providers" && name === "air" ? "device" : "css" }); await page.evaluate(() => document.getElementById("fake-phone").remove()); };
      const problems = [];
      const check = async (label, within) => { for (const b of await covered(page, p, within)) problems.push(`${label}: ${b}`); };

      await show(page, "advanced", "providers");
      await shot("providers");
      await check("providers", ".topbar button");
      if (p.width <= 940) await check("providers", ".mobile-nav button");
      // However far the page is scrolled, the top bar stays where it can be pressed.
      await page.evaluate(() => { for (const el of [document.scrollingElement, document.querySelector("#stage")]) el.scrollTop = 600; });
      await check("providers, scrolled", ".topbar button");

      await show(page, "advanced", "chat");
      await shot("chat");
      await check("chat", ".topbar button");

      await show(page, "simple", "orchestrator");
      await shot("simple");
      await check("simple window", ".simple-bar button, .simple-bar select");

      await show(page, "advanced", "providers");
      if (p.width <= 940) {
        await page.evaluate(() => { SWARM.state.sideDrawer = true; SWARM.render(); });
        await shot("menu");
        await check("menu", ".side-top button, .side-new");
      }
      await page.evaluate(() => { SWARM.state.sideDrawer = false; SWARM.state.chatsOpen = true; SWARM.render(); });
      await shot("chats");
      await check("chat list", ".chats-drawer .chats-head button");

      assert.deepEqual(problems, []);
      assert.deepEqual(errors, []);
    });
  }
}
