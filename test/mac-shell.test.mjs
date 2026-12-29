/*
 * The Mac shell's decisions, tested without Electron: app/main/lib.cjs is
 * plain Node, main.cjs only wires it up. What needs a real window is in
 * electron.smoke.mjs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import Module, { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lib = createRequire(import.meta.url)("../app/main/lib.cjs");
const APP = "http://127.0.0.1:17787";
const read = (...p) => fs.readFileSync(path.join(root, ...p), "utf8");
const tmpDir = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-log-")); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

/* ---- leaving during a run ---- */
test("quitting during a run asks first, and Return or Escape keep working", () => {
  const q = lib.leavePrompt({ quitting: true, closing: true, platform: "darwin" });
  assert.equal(q.message, "The swarm is still working. Quit anyway?");
  assert.deepEqual(q.buttons, ["Keep working", "Quit"]);
  assert.equal(q.defaultId, 0); assert.equal(q.cancelId, 0);
});

test("closing the window or reloading is not called quitting when the app stays open", () => {
  assert.deepEqual(lib.leavePrompt({ closing: true, platform: "darwin" }).buttons, ["Keep working", "Close"]);
  assert.deepEqual(lib.leavePrompt({ closing: true, platform: "linux" }).buttons, ["Keep working", "Quit"], "closing the last window quits there");
  assert.deepEqual(lib.leavePrompt({ platform: "darwin" }).buttons, ["Keep working", "Reload"]);
});

test("the bridge gets a limited time to close, and a failure does not hold up the quit", async () => {
  assert.equal(await lib.closeWithin(async () => {}, 1000), "closed");
  assert.equal(await lib.closeWithin(() => new Promise(() => {}), 20), "timeout");
  assert.equal(await lib.closeWithin(() => { throw new Error("x"); }, 1000), "error");
  assert.equal(await lib.closeWithin(() => Promise.reject(new Error("x")), 1000), "error");
});

/* ---- crashes ---- */
test("a third crash within five minutes is no longer offered a reload", () => {
  const c = lib.crashCounter();
  assert.equal(c.mayReload(0), true);
  assert.equal(c.mayReload(60e3), true);
  assert.equal(c.mayReload(120e3), false);
  assert.equal(c.mayReload(120e3 + 6 * 60e3), true, "old crashes are forgotten");
  assert.deepEqual(lib.crashPrompt(true).buttons, ["Reload", "Quit"]);
  assert.deepEqual(lib.crashPrompt(false).buttons, ["Quit"]);
});

/* ---- the log ---- */
test("the log rotates at its limit to one old file", (t) => {
  const dir = tmpDir(t), log = lib.createLog({ dir, maxBytes: 200, now: () => 0 });
  for (let i = 0; i < 20; i++) log.write("line " + i);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["swarm-os.log", "swarm-os.old.log"]);
  assert.ok(fs.statSync(log.file).size <= 200);
  assert.match(fs.readFileSync(log.file, "utf8"), /^1970-01-01T00:00:00\.000Z line \d+\n/);
  assert.match(fs.readFileSync(log.file, "utf8"), /line 19\n$/);
});

test("the log never holds tokens, keys, sign-in details or URL queries, and stays one line per entry", (t) => {
  const secret = "pairing-token", log = lib.createLog({ dir: tmpDir(t), secrets: [secret] });
  log.write("a " + secret + " b sk-or-v1-abcdef1234567890 Bearer abc.def https://me:pw@example.com/p?code=hush#frag ghp_abcdefghijklmnopqrstuvwxyz0123456789\nsecond");
  const out = fs.readFileSync(log.file, "utf8");
  assert.doesNotMatch(out, /pairing-token|abcdef1234|abc\.def|me:pw|hush|frag|ghp_/);
  assert.match(out, /https:\/\/example\.com\/p/);
  assert.equal(out.split("\n").length, 2);
});

test("an unwritable log folder never throws", () => {
  assert.doesNotThrow(() => lib.createLog({ dir: "/dev/null/nope" }).write("x"));
});

test("a main-process error is logged by name, code and place, not by its message", () => {
  let err; try { JSON.parse("MY PRIVATE PROMPT"); } catch (e) { err = e; }
  assert.match(err.stack, /PRIVATE/, "the message really does quote its input");
  const line = lib.errorLine(err);
  assert.match(line, /^SyntaxError /); assert.match(line, /mac-shell\.test\.mjs:\d+/); assert.doesNotMatch(line, /PRIVATE/);
  const forged = new Error("a\n    at PRIVATE (x.js:1:1)");
  assert.doesNotMatch(lib.errorLine(forged), /PRIVATE/);
  assert.match(lib.errorLine(Object.assign(new Error("listen"), { code: "EADDRINUSE" })), /^Error EADDRINUSE/);
  assert.equal(lib.errorLine("MY PRIVATE PROMPT"), "not an Error: string");
  assert.equal(lib.errorLine(null), "not an Error: object");
});

/* ---- who may talk to the shell ---- */
test("only the app's own page, in the main frame, may notify or set the badge", () => {
  assert.equal(lib.isAppFrame({ parent: null, url: APP + "/" }, APP), true);
  assert.equal(lib.isAppFrame({ parent: {}, url: APP + "/" }, APP), false, "a frame inside the page");
  for (const url of ["https://openrouter.ai/auth", "http://127.0.0.1:9/", "http://localhost:17787/", "blob:" + APP + "/x", "about:srcdoc", ""]) {
    assert.equal(lib.isAppFrame({ parent: null, url }, APP), false, url);
  }
  assert.equal(lib.isAppFrame(null, APP), false);
  assert.equal(lib.isAppFrame({ parent: null, url: APP + "/" }, null), false, "no bridge");
});

test("a notification is clipped, kept to one line and limited to the known kinds", () => {
  const n = lib.cleanNotice({ kind: "done", title: "t".repeat(500), body: "b\n\u0000c" + "d".repeat(500) });
  assert.equal(n.title.length, 120); assert.equal(n.body.length, 240); assert.match(n.body, /^b c/);
  assert.equal(lib.cleanNotice({ kind: "ad", title: "x" }), null);
  assert.equal(lib.cleanNotice({ kind: "toString", title: "x" }), null);
  assert.equal(lib.cleanNotice({ kind: "done", title: { toString: () => "x" } }), null);
  assert.equal(lib.cleanNotice(null), null);
});

test("the badge counts waiting approvals only while you are away; progress shows off the Mac", () => {
  assert.deepEqual(lib.cleanBusy({ active: 1, waiting: "3" }), { active: true, waiting: 3 });
  assert.deepEqual(lib.cleanBusy({ waiting: -4 }), { active: false, waiting: 0 });
  assert.deepEqual(lib.cleanBusy({ waiting: 1e9 }), { active: false, waiting: 99 });
  assert.deepEqual(lib.cleanBusy(null), { active: false, waiting: 0 });
  assert.deepEqual(lib.busyDisplay({ active: true, waiting: 2 }, false, "darwin"), { badge: 2, progress: null });
  assert.deepEqual(lib.busyDisplay({ active: true, waiting: 2 }, true, "win32"), { badge: 0, progress: 2 });
  assert.deepEqual(lib.busyDisplay({ active: false, waiting: 0 }, false, "linux"), { badge: 0, progress: -1 });
});

/* ---- navigation and permissions ---- */
test("sign-in pages load only between leaving for OpenRouter and coming back", () => {
  const nav = lib.navPolicy(() => APP);
  assert.equal(nav.allows("https://accounts.google.com/x"), false);
  assert.equal(nav.allows("https://openrouter.ai/auth?x=1"), true);
  assert.equal(nav.allows("https://accounts.google.com/x"), true);
  assert.equal(nav.allows("http://accounts.google.com/x"), false);
  assert.equal(nav.allows(APP + "/?code=1"), true);
  assert.equal(nav.allows("https://accounts.google.com/x"), false);
  nav.allows("https://openrouter.ai/auth"); nav.reset();
  assert.equal(nav.allows("https://accounts.google.com/x"), false, "a new or closed window starts over");
  for (const u of ["https://openrouter.ai.evil.test/auth", "http://openrouter.ai/auth", "https://openrouter.ai/authors/x", "blob:" + APP + "/x", "file:///etc/passwd", "nonsense"]) assert.equal(nav.allows(u), false, u);
});

test("a redirect inside a frame neither opens the sign-in window nor gets blocked", () => {
  const nav = lib.navPolicy(() => APP);
  assert.equal(nav.blocksRedirect("https://openrouter.ai/auth", false), false);
  assert.equal(nav.allows("https://evil.test/"), false, "the frame did not switch sign-in on");
  assert.equal(nav.blocksRedirect("https://evil.test/", true), true);
  assert.equal(nav.blocksRedirect("https://openrouter.ai/auth", true), false);
});

test("the app's own page gets four permissions; everyone and everything else gets none", () => {
  const may = (perm, url, extra) => lib.allowPermission(perm, { requestingUrl: url, ...extra }, APP);
  for (const p of ["fullscreen", "pointerLock", "clipboard-sanitized-write", "notifications"]) {
    assert.equal(may(p, APP + "/"), true, p);
    assert.equal(may(p, APP + "/", { isMainFrame: true }), true, p);
    assert.equal(may(p, APP + "/", { isMainFrame: false }), false, "a frame inside the page");
    for (const u of ["https://openrouter.ai/auth", "blob:" + APP + "/x", "about:srcdoc", "null", "", undefined]) assert.equal(may(p, u), false, p + " " + u);
  }
  for (const p of ["media", "geolocation", "clipboard-read", "openExternal", "hid", "serial", "usb", "midi", "fileSystem", "constructor"]) assert.equal(may(p, APP + "/"), false, p);
});

/* ---- the wiring, with a stand-in for Electron ---- */
/* A stand-in for Electron, and main.cjs running on it. Resolves once the window has loaded the page. */
async function startShell(t, { platform = process.platform, saved = {} } = {}) {
  const home = tmpDir(t), shown = [], notes = [], prints = { badge: 0, trays: [], keys: new Map(), taken: new Set() }, person = { answer: 0 };   // what the person clicks
  const page = Object.assign(new EventEmitter(), {
    mainFrame: { parent: null, url: "" }, reloads: 0, crashed: 0, zoom: 0, sent: [], session: { setPermissionRequestHandler(f) { this.request = f; }, setPermissionCheckHandler(f) { this.check = f; } },
    setWindowOpenHandler() {}, executeJavaScript: async (code, gesture) => { page.gesture = !!gesture; }, reload() { this.reloads++; }, forcefullyCrashRenderer() { this.crashed++; },
    send(channel, data) { this.sent.push([channel, data]); }, setZoomLevel(z) { this.zoom = z; }
  });
  class Win extends EventEmitter {
    constructor() { super(); this.webContents = page; this.focused = true; Win.last = this; Win.made = (Win.made || 0) + 1; }
    loadURL(u) { page.mainFrame.url = u; } isDestroyed() { return false; } isFocused() { return this.focused; } isMinimized() { return false; } setProgressBar() {} show() { } focus() { this.focused = true; }
  }
  class Note extends EventEmitter { constructor(o) { super(); notes.push([o, this]); } show() {} static isSupported() { return true; } }
  class Tray { constructor(i) { this.image = i; prints.trays.push(this); } setImage(i) { this.image = i; } setToolTip(x) { this.tip = x; } setContextMenu(m) { this.menu = m; } destroy() { this.gone = true; } }
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, requestSingleInstanceLock: () => true, setName() {}, getVersion: () => "9.9.9", getPath: (k) => k === "logs" ? path.join(home, "logs") : home,
    whenReady: async () => {}, setAboutPanelOptions() {}, setBadgeCount(n) { prints.badge = n; }, quit() { this.emit("before-quit"); }, exit(code) { prints.exit = code; this.emit("exited"); },
    focus() {}, dock: { setMenu(m) { prints.dock = m; } }
  });
  const electron = {
    app, BrowserWindow: Win, Notification: Note, Tray, Menu: { buildFromTemplate: (x) => x, setApplicationMenu(x) { prints.menu = x; } }, ipcMain: new EventEmitter(), shell: { openExternal(u) { prints.opened = u; }, showItemInFolder(f) { prints.revealed = f; } }, nativeTheme: {},
    nativeImage: { createFromPath: (f) => ({ file: path.basename(f), there: fs.existsSync(f), setTemplateImage(on) { this.template = on; }, isEmpty: () => false }) },
    globalShortcut: { register(k, f) { if (prints.taken.has(k)) return false; prints.keys.set(k, f); return true; }, unregister(k) { prints.keys.delete(k); } },
    dialog: { showMessageBoxSync: (_w, o) => { shown.push(o); return person.answer; }, showMessageBox: async (_w, o) => { shown.push(o); return { response: person.answer }; }, showErrorBox: (a, b) => { throw new Error(a + b); } }
  };
  const load = Module._load, keepShell = process.env.SHELL, real = process.platform, before = ["uncaughtExceptionMonitor", "unhandledRejection"].map((k) => [k, process.listeners(k)]);
  process.env.SHELL = "/bin/false";                              // no login shell in a test
  Object.defineProperty(process, "platform", { value: platform });
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ port: 0, ...saved }));
  Module._load = function (id, ...rest) { return id === "electron" ? electron : load.call(this, id, ...rest); };
  t.after(() => { Module._load = load; Object.defineProperty(process, "platform", { value: real }); if (keepShell === undefined) delete process.env.SHELL; else process.env.SHELL = keepShell; for (const [k, was] of before) for (const f of process.listeners(k)) if (!was.includes(f)) process.off(k, f); });
  const req = createRequire(import.meta.url), main = req.resolve("../app/main/main.cjs");
  delete req.cache[main]; req(main);
  while (!page.mainFrame.url) await new Promise((r) => setTimeout(r, 10));
  const quit = async () => { const gone = new Promise((r) => app.once("exited", r)), e = { stopped: false, preventDefault() { this.stopped = true; } }; app.emit("will-quit", e); await gone; return e; };
  t.after(async () => { if (!("exit" in prints)) await quit(); });    // a failed test must not leave its bridge running
  return { home, shown, notes, prints, person, page, Win, app, electron, quit, saved: () => JSON.parse(fs.readFileSync(path.join(home, "settings.json"), "utf8")) };
}

test("main.cjs: a kept run survives Quit, a real quit waits for the bridge, and only the app's page is heard", { timeout: 30000 }, async (t) => {
  const { home, shown, notes, prints, person, page, Win, app, electron } = await startShell(t);
  const url = page.mainFrame.url, win = Win.last, ev = (x = {}) => ({ ...x, stopped: false, preventDefault() { this.stopped = true; } });
  const alive = () => fetch(url).then((r) => r.ok, () => false);

  // Quit, then "Keep working": the window stays and so does the bridge.
  app.quit(); win.emit("close");
  let e = ev(); page.emit("will-prevent-unload", e);
  assert.equal(e.stopped, false); assert.equal(shown.at(-1).message, "The swarm is still working. Quit anyway?");
  assert.equal(await alive(), true, "the kept run still has its bridge");
  // An ordinary reload afterwards is not taken for a quit.
  page.emit("will-prevent-unload", ev()); assert.deepEqual(shown.at(-1).buttons, ["Keep working", "Reload"]);

  // Messages: the app's page only; a notification only while the window is not in front.
  const say = (channel, frame, data) => electron.ipcMain.emit(channel, { sender: page, senderFrame: frame }, data), app1 = { parent: null, url }, note = { kind: "done", title: "The swarm is done" };
  say("swarm:notify", app1, note); assert.equal(notes.length, 0, "in front");
  win.focused = false;
  say("swarm:notify", { parent: null, url: "https://openrouter.ai/auth" }, note); say("swarm:notify", { parent: {}, url }, note); assert.equal(notes.length, 0, "not the app's page");
  say("swarm:busy", { parent: null, url: "https://openrouter.ai/auth" }, { waiting: 5 }); assert.equal(prints.badge, 0);
  say("swarm:notify", app1, note); assert.equal(notes.length, 1);
  say("swarm:busy", app1, { active: true, waiting: 3 }); assert.equal(prints.badge, 3);
  notes[0][1].emit("click"); assert.equal(win.focused, true);
  win.emit("focus"); assert.equal(prints.badge, 0);

  // Sign-in mode ends with the window, and a frame cannot start it.
  const goes = (to) => { const x = ev(); page.emit("will-navigate", x, to); return !x.stopped; };
  page.emit("will-redirect", ev({ url: "https://openrouter.ai/auth", isMainFrame: false })); assert.equal(goes("https://evil.test/"), false);
  assert.equal(goes("https://openrouter.ai/auth"), true); assert.equal(goes("https://idp.test/"), true);
  win.emit("closed"); assert.equal(goes("https://idp.test/"), false, "the latch does not outlive the window");
  app.emit("activate");                                          // the Dock icon opens a new one

  // Permissions, both ways of asking.
  const req = (p, d) => { let r; page.session.request(page, p, (x) => { r = x; }, d); return r; };
  assert.equal(req("fullscreen", { requestingUrl: url, isMainFrame: true }), true); assert.equal(req("media", { requestingUrl: url, isMainFrame: true }), false);
  assert.equal(page.session.check(page, "notifications", new URL(url).origin + "/", { isMainFrame: true }), true);
  assert.equal(page.session.check(null, "notifications", "https://openrouter.ai/", {}), false);

  // Crashes: reload twice, then stop offering. A hang ended by the person is not a crash.
  const settle = () => new Promise((r) => setTimeout(r, 5));
  page.removeAllListeners(); Win.last.emit("closed"); app.emit("activate");   // one window's listeners on the shared stand-in page
  person.answer = 1; Win.last.emit("unresponsive"); await settle(); assert.deepEqual([page.crashed, page.reloads], [1, 1]);
  shown.length = 0; page.emit("render-process-gone", {}, { reason: "killed", exitCode: 9 }); await settle(); assert.equal(shown.length, 0);
  person.answer = 0; for (let i = 0; i < 3; i++) { page.emit("render-process-gone", {}, { reason: "crashed", exitCode: 5 }); await settle(); }
  assert.deepEqual(shown.map((x) => x.buttons), [["Reload", "Quit"], ["Reload", "Quit"], ["Quit"]]); assert.equal(page.reloads, 3);

  // Help menu.
  const help = prints.menu.find((m) => m.role === "help").submenu; const click = (l) => help.find((m) => m.label === l).click();
  click("Release Notes"); assert.match(prints.opened, /\/releases$/); click("Show Log File"); assert.equal(prints.revealed, path.join(home, "logs", "swarm-os.log"));

  // The real quit: held until the bridge is down, then out.
  const gone = new Promise((r) => app.once("exited", r)); e = ev(); app.emit("will-quit", e); assert.equal(e.stopped, true);
  await gone; assert.equal(prints.exit, 0); assert.equal(await alive(), false);
  const text = fs.readFileSync(prints.revealed, "utf8");
  assert.match(text, /start 9\.9\.9[^]*bridge started on port \d+[^]*window not responding[^]*window process gone: crashed[^]*bridge stopped: closed/);
});

/* ---- menu bar, Dock, shortcut, updates and opened files ---- */
const until = async (f, ms = 3000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 5))) { const x = await f(); if (x) return x; } throw new Error("waited too long for " + f); };

test("the status line says how many agents work, what it cost, and when you are needed", () => {
  const say = (b) => { const s = lib.trayState(lib.cleanStatus(b)); return [s.state, s.text]; };
  assert.deepEqual(say(null), ["idle", "Nothing is running"]);
  assert.deepEqual(say({ active: true, agents: 3, cost: 0.12 }), ["working", "3 agents working, $0.12"]);
  assert.deepEqual(say({ active: true, agents: 1, cost: 0 }), ["working", "1 agent working, $0.00"]);
  assert.deepEqual(say({ active: true, cost: 0.001 }), ["working", "Working, under $0.01"]);
  assert.deepEqual(say({ active: true, agents: 2, cost: 0, unknown: true }), ["working", "2 agents working, cost unknown"], "a call nobody can price is never $0");
  assert.deepEqual(say({ active: true, agents: 2, cost: 1.5, unknown: true }), ["working", "2 agents working, $1.50 + unknown"]);
  assert.deepEqual(say({ active: true, agents: 2, cost: 1.5, waiting: 1 }), ["needsYou", "1 approval waiting for you, $1.50"]);
  assert.deepEqual(say({ active: false, waiting: 2 }), ["needsYou", "2 approvals waiting for you"]);
  assert.deepEqual(lib.cleanStatus({ active: "x", agents: 1e9, cost: "nope", unknown: 1, waiting: -1, extra: "<b>" }), { active: true, waiting: 0, agents: 999, cost: 0, unknown: true });
  for (const cost of [Infinity, -1, NaN, {}]) assert.equal(lib.cleanStatus({ cost }).cost, 0);
});

test("versions compare as numbers, and a pre-release comes before its release", () => {
  const c = lib.compareVersions;
  assert.equal(c("1.10.0", "1.9.0"), 1); assert.equal(c("v1.9.0", "1.10.0"), -1); assert.equal(c("1.2.3", "v1.2.3"), 0); assert.equal(c("2.0.0", "1.99.99"), 1);
  assert.equal(c("1.2.0", "1.2.0-beta.1"), 1); assert.equal(c("1.2.0-beta.1", "1.2.0"), -1); assert.equal(c("1.2.0+build", "1.2.0"), 0);
  for (const bad of ["", "1.2", "latest", null, "1.2.3/../../x", "1.2.3 x"]) assert.equal(c(bad, "1.0.0"), null, String(bad));
});

test("the update answer: newest, newer, none published, or could not check", () => {
  const a = (status, body) => lib.updateAnswer(status, body, "1.9.0");
  assert.deepEqual(a(200, { tag_name: "v1.10.0" }), { kind: "newer", version: "1.10.0", url: "https://github.com/CartyChris/swarm-os-mac/releases/tag/v1.10.0" });
  assert.equal(a(200, { tag_name: "v1.9.0" }).kind, "newest"); assert.equal(a(200, { tag_name: "v1.8.0" }).kind, "newest");
  assert.equal(a(200, { tag_name: "v2.0.0-beta.1" }).kind, "newest", "pre-releases are ignored");
  assert.equal(a(200, { tag_name: "v2.0.0", prerelease: true }).kind, "newest"); assert.equal(a(200, { tag_name: "v2.0.0", draft: true }).kind, "newest");
  assert.equal(a(404).kind, "none");
  for (const x of [[500], [403, {}], [200, null], [200, {}], [200, { tag_name: "v2.0.0/../../evil" }], [200, { tag_name: { toString: () => "v2.0.0" } }]]) assert.equal(a(...x).kind, "error", JSON.stringify(x));
  assert.equal(a(200, { tag_name: "v2.0.0", html_url: "https://evil.test/" }).url, "https://github.com/CartyChris/swarm-os-mac/releases/tag/v2.0.0", "the address is ours, not the answer's");
  assert.equal(lib.updatePrompt({ kind: "none" }, "1.9.0").message, "No release has been published yet");
  assert.match(lib.updatePrompt(a(200, { tag_name: "v2.0.0" }), "1.9.0").message, /^Version 2\.0\.0 is available$/);
  assert.equal(lib.dayPassed(0, 5e9), true); assert.equal(lib.dayPassed(5e9, 5e9 + 1000), false); assert.equal(lib.dayPassed(5e9, 5e9 + 864e5), true); assert.equal(lib.dayPassed(9e9, 5e9), true, "a clock that was wrong");
});

test("an opened file must be a plain text file of up to 5 MB, and arrives with its name only", async (t) => {
  const dir = tmpDir(t), put = (n, b) => { fs.writeFileSync(path.join(dir, n), b); return path.join(dir, n); };
  assert.deepEqual(await lib.readTextFile(put("notes.md", "\ufeffh\u00e9llo")), { name: "notes.md", content: "h\u00e9llo" });
  assert.match((await lib.readTextFile(put("pic.png", Buffer.from([137, 80, 78, 71, 0, 255])))).error, /not a plain text file/);
  assert.match((await lib.readTextFile(put("nul.txt", "a\0b"))).error, /not a plain text file/);
  assert.equal((await lib.readTextFile(put("max.txt", Buffer.alloc(5 * 1048576, 97)))).content.length, 5 * 1048576);
  assert.match((await lib.readTextFile(put("big.txt", Buffer.alloc(5 * 1048576 + 1, 97)))).error, /larger than 5 MB/);
  assert.match((await lib.readTextFile(dir)).error, /not a file/); assert.match((await lib.readTextFile(path.join(dir, "gone"))).error, /could not be read/);
  assert.equal((await lib.readTextFile(put("a\nb.txt", "x"))).name, "a b.txt");
});

test("what waits for the page is bounded: the last command and eight files", () => {
  let q = []; for (const name of ["new-chat", "quick-ask"]) q = lib.queueCommand(q, { name });
  for (let i = 0; i < 12; i++) q = lib.queueCommand(q, { name: "file", file: { name: String(i), content: "" } });
  assert.deepEqual(q.map((c) => c.file ? c.file.name : c.name), ["quick-ask", "0", "1", "2", "3", "4", "5", "6", "7"]);
});

test("the menu bar images are 16 and 32 px, black with transparency, and match their script", () => {
  for (const s of ["idle", "working", "needsYou"]) for (const [tail, px] of [["", 16], ["@2x", 32]]) {
    const b = fs.readFileSync(path.join(root, "app", "main", "tray", s + "Template" + tail + ".png"));
    assert.deepEqual([b.readUInt32BE(16), b.readUInt32BE(20), b[24], b[25]], [px, px, 8, 6], s + tail);
  }
});

test("main.cjs on a Mac: menu bar, Dock, File menu, zoom, shortcut, updates and opened files", { timeout: 30000 }, async (t) => {
  const s = await startShell(t, { platform: "darwin", saved: { quickAskKey: "nonsense", zoom: 99 } }), { prints, page, app, shown, person, home } = s, url = page.mainFrame.url;
  const say = (channel, data, frame = { parent: null, url }) => s.electron.ipcMain.emit(channel, { sender: page, senderFrame: frame }, data);
  const menu = (l) => prints.menu.find((m) => m.label === l).submenu, item = (list, l) => list.find((m) => m.label === l), names = (list) => list.filter((m) => m.label).map((m) => m.label);
  const tray = () => prints.trays.at(-1), sent = () => page.sent.splice(0);

  // The menu bar item follows the run; only the app's own page is believed.
  assert.equal(tray().image.file, "idleTemplate.png"); assert.equal(tray().image.there, true); assert.equal(tray().image.template, true);
  assert.deepEqual(names(tray().menu), ["Nothing is running", "Open Swarm OS", "New Chat", "Quit"]); assert.equal(tray().menu[0].enabled, false);
  assert.deepEqual(names(prints.dock), ["New Chat"]);
  say("swarm:busy", { active: true, agents: 3, cost: 0.12 }, { parent: {}, url }); assert.equal(tray().image.file, "idleTemplate.png");
  say("swarm:busy", { active: true, agents: 3, cost: 0.12 });
  assert.equal(tray().image.file, "workingTemplate.png"); assert.deepEqual(names(tray().menu), ["3 agents working, $0.12", "Open Swarm OS", "New Chat", "Stop the Run", "Quit"]); assert.deepEqual(names(prints.dock), ["New Chat", "Stop the Run"]);
  say("swarm:busy", { active: true, agents: 3, cost: 0.12, waiting: 1 }); assert.equal(tray().image.file, "needsYouTemplate.png");

  // Commands wait until the page says it is listening, and again after a reload.
  item(tray().menu, "New Chat").click(); assert.deepEqual(page.sent, []);
  say("swarm:ready", null, { parent: null, url: "https://openrouter.ai/auth" }); assert.deepEqual(page.sent, []);
  say("swarm:ready"); assert.deepEqual(sent(), [["swarm:command", { name: "new-chat" }]]);
  item(prints.dock, "Stop the Run").click(); assert.deepEqual(sent(), [["swarm:command", { name: "stop" }]]);
  page.mainFrame.url = "https://openrouter.ai/auth"; item(menu("File"), "New Chat").click(); assert.deepEqual(sent(), [], "never to another site");
  page.mainFrame.url = url; page.emit("did-navigate"); assert.equal(tray().image.file, "idleTemplate.png"); say("swarm:ready"); assert.equal(sent().length, 1);
  assert.deepEqual(names(menu("File")), ["New Chat", "Import Workspace...", "Export Backup..."]); assert.equal(item(menu("File"), "New Chat").accelerator, "CommandOrControl+N");
  item(menu("File"), "Export Backup...").click(); assert.deepEqual(sent(), [["swarm:command", { name: "export" }]]);
  page.gesture = false; item(menu("File"), "Import Workspace...").click(); assert.deepEqual(await until(() => page.sent.length && sent()), [["swarm:command", { name: "import" }]]); assert.equal(page.gesture, true, "a file dialog needs a click the page can see");

  // Zoom is remembered, and a damaged setting is not applied.
  page.emit("did-finish-load"); assert.equal(page.zoom, 5);
  item(menu("View"), "Actual Size").click(); assert.equal(page.zoom, 0); item(menu("View"), "Zoom In").click(); item(menu("View"), "Zoom In").click(); item(menu("View"), "Zoom Out").click(); assert.equal(page.zoom, .5); assert.equal(s.saved().zoom, .5);

  // Quick ask: off at first; one of four; a taken one is said and does not stick.
  const quick = () => item(menu("SWARM OS"), "Quick Ask Shortcut").submenu, on = () => quick().find((m) => m.checked).label;
  assert.equal(prints.keys.size, 0); assert.equal(quick().length, 5); assert.equal(on(), "Off");
  await quick()[1].click(); assert.deepEqual([...prints.keys.keys()], ["CommandOrControl+Alt+Space"]); assert.equal(on(), "Option-Command-Space"); assert.equal(s.saved().quickAsk, true);
  prints.keys.get("CommandOrControl+Alt+Space")(); assert.deepEqual(sent(), [["swarm:command", { name: "quick-ask" }]]);
  prints.taken.add("Control+Alt+Space"); shown.length = 0; await quick()[2].click();
  assert.match(shown[0].message, /could not be set/); assert.equal(on(), "Option-Command-Space"); assert.deepEqual([...prints.keys.keys()], ["CommandOrControl+Alt+Space"], "the old one still works");
  await quick()[0].click(); assert.equal(prints.keys.size, 0); assert.equal(on(), "Off"); await quick()[3].click(); assert.equal(prints.keys.size, 1);

  // Show in Menu Bar.
  item(menu("SWARM OS"), "Show in Menu Bar").click(); assert.equal(tray().gone, true); assert.equal(s.saved().showTray, false); assert.equal(prints.trays.length, 1);
  item(menu("SWARM OS"), "Show in Menu Bar").click(); assert.equal(prints.trays.length, 2); assert.equal(s.saved().showTray, true);

  // Updates: one plain request, and only a page in the browser ever opens.
  const realFetch = globalThis.fetch, asked = []; let reply = [200, { tag_name: "v10.0.0" }]; t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (u, o) => { if (!/^https:/.test(u)) return realFetch(u, o); asked.push([String(u), o]); if (!reply) throw new Error("offline"); return { status: reply[0], json: async () => reply[1] }; };
  const check = async () => { shown.length = 0; await item(menu("SWARM OS"), "Check for Updates...").click(); return shown[0]; };
  person.answer = 1; const newer = await check(); assert.equal(newer.message, "Version 10.0.0 is available"); assert.deepEqual(newer.buttons, ["Download", "Release Notes", "Later"]);
  assert.equal(prints.opened, "https://github.com/CartyChris/swarm-os-mac/releases/tag/v10.0.0");
  assert.equal(asked[0][0], "https://api.github.com/repos/CartyChris/swarm-os-mac/releases/latest"); assert.deepEqual(asked[0][1].headers, { "User-Agent": "swarm-os", Accept: "application/vnd.github+json" }); assert.equal(asked[0][1].method, undefined); assert.equal(asked[0][1].body, undefined);
  prints.opened = ""; person.answer = 2; await check(); assert.equal(prints.opened, "", "Later opens nothing"); person.answer = 0;
  reply = [404]; assert.equal((await check()).message, "No release has been published yet"); reply = null; assert.match((await check()).message, /^Could not check/); reply = [200, { tag_name: "v9.9.9" }]; assert.match((await check()).message, /newest version/);
  const daily = item(menu("SWARM OS"), "Check Daily"); assert.equal(daily.checked, false); asked.length = 0; daily.click(); assert.equal(s.saved().checkDaily, true); assert.equal(asked.length, 0, "already checked today");

  // Files: read here, handed to the page, never opened by it.
  const f = path.join(home, "run.json"); fs.writeFileSync(f, '{"a":1}'); let kept = false;
  app.emit("open-file", { preventDefault() { kept = true; } }, f); assert.equal(kept, true);
  assert.deepEqual(await until(() => page.sent.length && sent()), [["swarm:command", { name: "file", file: { name: "run.json", content: '{"a":1}' } }]]);
  shown.length = 0; app.emit("open-file", { preventDefault() {} }, home); await until(() => shown.length); assert.match(shown[0].message, /was not opened/); assert.deepEqual(sent(), []);

  // With the window closed, a command opens one and waits for its page.
  s.Win.last.emit("closed"); const made = s.Win.made; item(prints.dock, "New Chat").click(); assert.equal(s.Win.made, made + 1); assert.deepEqual(sent(), []); say("swarm:ready"); assert.equal(sent().length, 1);

  await s.quit(); assert.equal(prints.keys.size, 0, "the shortcut is released on quit");
  assert.doesNotMatch(fs.readFileSync(path.join(home, "logs", "swarm-os.log"), "utf8"), /run\.json/);
});

test("the preload hands the page commands only on the app's own origin, and passes counts, not words", (t) => {
  const load = Module._load, req = createRequire(import.meta.url), file = req.resolve("../app/main/preload.cjs"); t.after(() => { Module._load = load; });
  const run = (native) => {
    const ipcRenderer = Object.assign(new EventEmitter(), { sent: [], sendSync: () => native, send(...x) { this.sent.push(x); } }); let api = null;
    Module._load = function (id, ...rest) { return id === "electron" ? { ipcRenderer, contextBridge: { exposeInMainWorld: (_n, x) => { api = x; } } } : load.call(this, id, ...rest); };
    delete req.cache[file]; req(file); return { api, ipcRenderer };
  };
  assert.equal(run(null).api, null);
  const { api, ipcRenderer } = run({ token: "t" }), got = []; api.onCommand(() => got.push("old")); api.onCommand((c) => got.push(c));
  assert.deepEqual(ipcRenderer.sent, [["swarm:ready"], ["swarm:ready"]]); ipcRenderer.emit("swarm:command", {}, { name: "stop" }); assert.deepEqual(got, [{ name: "stop" }], "one listener, without the event");
  ipcRenderer.sent.length = 0; api.setBusy({ active: 1, agents: "2", cost: "x", title: "PRIVATE" }); assert.deepEqual(ipcRenderer.sent, [["swarm:busy", { active: true, waiting: 0, agents: 2, cost: 0, unknown: false }]]);
});

test("main.cjs: a daily check is quiet unless there is news, and says it once", { timeout: 30000 }, async (t) => {
  const realFetch = globalThis.fetch; let asked = 0; t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async (u, o) => { if (!/^https:/.test(u)) return realFetch(u, o); asked++; return { status: 200, json: async () => ({ tag_name: "v10.0.0" }) }; };
  const s = await startShell(t, { platform: "darwin", saved: { checkDaily: true } });
  await until(() => s.shown.length); assert.equal(s.shown[0].message, "Version 10.0.0 is available"); assert.equal(asked, 1); assert.equal(s.saved().toldVersion, "10.0.0"); assert.ok(s.saved().lastCheck > 0);
  await s.quit();
  const again = await startShell(t, { platform: "darwin", saved: { checkDaily: true, toldVersion: "10.0.0" } });
  await until(() => asked === 2); await new Promise((r) => setTimeout(r, 30)); assert.equal(again.shown.length, 0, "told once"); await again.quit();
  const today = await startShell(t, { platform: "darwin", saved: { checkDaily: true, lastCheck: Date.now() - 1000 } }); await new Promise((r) => setTimeout(r, 50)); assert.equal(asked, 2, "at most once a day"); await today.quit();
  const off = await startShell(t, { platform: "darwin" }); await new Promise((r) => setTimeout(r, 50)); assert.equal(asked, 2, "off unless ticked"); await off.quit();
});

/* ---- release readiness ---- */
test("package.json, the lock file, the bridge and the page carry the same version", () => {
  const v = JSON.parse(read("package.json")).version, lock = JSON.parse(read("package-lock.json"));
  assert.match(v, /^\d+\.\d+\.\d+$/);
  assert.deepEqual({
    lock: lock.version, lockRoot: lock.packages[""].version,
    bridge: /^export const VERSION = "([^"]+)"/m.exec(read("bridge", "swarm-bridge.mjs"))?.[1],
    page: /^const APP_VERSION = "([^"]+)"/m.exec(read("app", "renderer", "swarm-os.html"))?.[1]
  }, { lock: v, lockRoot: v, bridge: v, page: v });
});

test("the changelog opens with an Unreleased section", () => {
  assert.equal(/^## \[([^\]]+)\]/m.exec(read("CHANGELOG.md"))?.[1], "Unreleased");
});
