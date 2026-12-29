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
test("main.cjs: a kept run survives Quit, a real quit waits for the bridge, and only the app's page is heard", { timeout: 30000 }, async (t) => {
  const home = tmpDir(t), shown = [], notes = [], prints = { badge: 0 };
  let answer = 0;                                                // what the person clicks
  const page = Object.assign(new EventEmitter(), {
    mainFrame: { parent: null, url: "" }, reloads: 0, crashed: 0, session: { setPermissionRequestHandler(f) { this.request = f; }, setPermissionCheckHandler(f) { this.check = f; } },
    setWindowOpenHandler() {}, executeJavaScript: async () => {}, reload() { this.reloads++; }, forcefullyCrashRenderer() { this.crashed++; }
  });
  class Win extends EventEmitter {
    constructor() { super(); this.webContents = page; this.focused = true; Win.last = this; }
    loadURL(u) { page.mainFrame.url = u; } isDestroyed() { return false; } isFocused() { return this.focused; } isMinimized() { return false; } setProgressBar() {} show() { } focus() { this.focused = true; }
  }
  class Note extends EventEmitter { constructor(o) { super(); notes.push([o, this]); } show() {} static isSupported() { return true; } }
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true, requestSingleInstanceLock: () => true, setName() {}, getVersion: () => "9.9.9", getPath: (k) => k === "logs" ? path.join(home, "logs") : home,
    whenReady: async () => {}, setAboutPanelOptions() {}, setBadgeCount(n) { prints.badge = n; }, quit() { this.emit("before-quit"); }, exit(code) { prints.exit = code; this.emit("exited"); }
  });
  const electron = {
    app, BrowserWindow: Win, Notification: Note, Menu: { buildFromTemplate: (x) => (prints.menu = x), setApplicationMenu() {} }, ipcMain: new EventEmitter(), shell: { openExternal(u) { prints.opened = u; }, showItemInFolder(f) { prints.revealed = f; } }, nativeTheme: {},
    dialog: { showMessageBoxSync: (_w, o) => { shown.push(o); return answer; }, showMessageBox: async (_w, o) => { shown.push(o); return { response: answer }; }, showErrorBox: (a, b) => { throw new Error(a + b); } }
  };
  const load = Module._load, keepShell = process.env.SHELL, before = ["uncaughtExceptionMonitor", "unhandledRejection"].map((k) => [k, process.listeners(k)]);
  process.env.SHELL = "/bin/false";                              // no login shell in a test
  fs.writeFileSync(path.join(home, "settings.json"), JSON.stringify({ port: 0 }));
  Module._load = function (id, ...rest) { return id === "electron" ? electron : load.call(this, id, ...rest); };
  t.after(() => { Module._load = load; if (keepShell === undefined) delete process.env.SHELL; else process.env.SHELL = keepShell; for (const [k, was] of before) for (const f of process.listeners(k)) if (!was.includes(f)) process.off(k, f); });
  createRequire(import.meta.url)("../app/main/main.cjs");
  while (!page.mainFrame.url) await new Promise((r) => setTimeout(r, 10));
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
  answer = 1; Win.last.emit("unresponsive"); await settle(); assert.deepEqual([page.crashed, page.reloads], [1, 1]);
  shown.length = 0; page.emit("render-process-gone", {}, { reason: "killed", exitCode: 9 }); await settle(); assert.equal(shown.length, 0);
  answer = 0; for (let i = 0; i < 3; i++) { page.emit("render-process-gone", {}, { reason: "crashed", exitCode: 5 }); await settle(); }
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
