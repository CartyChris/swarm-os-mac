/*
 * SWARM OS for Mac — the native shell.
 *
 * What this adds over opening the HTML file in a browser:
 *   - the bridge runs inside the app: no terminal, no token to paste
 *   - your login shell's PATH and environment are picked up, so the CLIs and
 *     API keys your terminal knows about are found (a Finder-launched app
 *     otherwise sees only /usr/bin:/bin:/usr/sbin:/sbin)
 *   - the page lives at a stable http://127.0.0.1 origin, so its IndexedDB
 *     survives restarts and OpenRouter's OAuth redirect has somewhere to land
 *   - CLI agents and sandboxes are switched on and off from the menu bar
 */
const { app, BrowserWindow, Menu, Notification, Tray, dialog, globalShortcut, ipcMain, nativeImage, shell, nativeTheme } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const lib = require("./lib.cjs");

const REPO_URL = "https://github.com/CartyChris/swarm-os-mac";
const DEFAULT_PORT = 17787;
const SMOKE = process.env.SWARM_SMOKE === "1";
const isMac = process.platform === "darwin";

const primary = SMOKE || app.requestSingleInstanceLock();
if (!primary) app.quit();

/* ------------------------------------------------------------- settings */
const settingsFile = () => path.join(app.getPath("userData"), "settings.json");
function loadSettings() {
  const dflt = { allowCli: false, allowSandbox: false, allowTerminal: false, allowBrowser: false, port: DEFAULT_PORT, bounds: null,
    zoom: 0, showTray: true, quickAsk: false, quickAskKey: lib.QUICK_ASK_KEYS[0][0], checkDaily: false, lastCheck: 0, toldVersion: "" };
  try { return { ...dflt, ...JSON.parse(fs.readFileSync(settingsFile(), "utf8")) }; } catch { return dflt; }
}
function saveSettings() {
  try { fs.mkdirSync(path.dirname(settingsFile()), { recursive: true }); fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2)); } catch { /* read-only disk */ }
}
let settings;

/* ------------------------------------------------------ login-shell env
 * Ask the user's own shell for its environment once, the way a terminal would
 * see it. Bounded by a timeout; on any failure fall back to the usual install
 * locations so Homebrew and npm-global binaries are still found.
 */
function loginShellEnv() {
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (k.startsWith("ELECTRON_") || k === "NODE_OPTIONS") delete base[k];
  if (process.platform === "win32") return base;
  const home = app.getPath("home");
  const extra = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", path.join(home, ".local", "bin"),
    path.join(home, ".npm-global", "bin"), path.join(home, ".bun", "bin"), path.join(home, ".cargo", "bin"), path.join(home, ".volta", "bin")];
  const withExtra = (env) => {
    const parts = (env.PATH || "").split(":").filter(Boolean);
    for (const d of extra) if (!parts.includes(d) && fs.existsSync(d)) parts.push(d);
    return { ...env, PATH: parts.join(":") };
  };
  if (SMOKE) return withExtra(base);
  const shellBin = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  const marker = "__SWARM_ENV_" + crypto.randomBytes(4).toString("hex") + "__";
  try {
    const r = spawnSync(shellBin, ["-ilc", `printf '%s' "${marker}"; env -0`], {
      encoding: "utf8", timeout: 6000, env: base, stdio: ["ignore", "pipe", "ignore"]
    });
    const out = String(r.stdout || "");
    const at = out.indexOf(marker);
    if (r.status === 0 && at >= 0) {
      const env = {};
      for (const pair of out.slice(at + marker.length).split("\0")) {
        const i = pair.indexOf("=");
        if (i > 0) env[pair.slice(0, i)] = pair.slice(i + 1);
      }
      if (env.PATH) {
        for (const k of Object.keys(env)) if (k.startsWith("ELECTRON_") || k === "_" || k === "SHLVL" || k === "PWD" || k === "OLDPWD") delete env[k];
        return withExtra({ ...base, ...env });
      }
    }
  } catch { /* fall through */ }
  return withExtra(base);
}

/* ------------------------------------------------------------------- log
 * A plain file for "what happened?": starts, bridge, crashes. Fixed text only.
 */
let log = { file: "", write() {} };
function openLog() {
  log = lib.createLog({ dir: SMOKE ? path.join(app.getPath("userData"), "logs") : app.getPath("logs"), secrets: [token] });
  log.write("start " + app.getVersion() + " Electron " + process.versions.electron + " " + process.platform + "/" + process.arch);
  // The monitor only watches: Electron's own error window still appears.
  process.on("uncaughtExceptionMonitor", (e) => log.write("main process error: " + lib.errorLine(e)));
  process.on("unhandledRejection", (e) => { log.write("main process rejection: " + lib.errorLine(e)); console.error("Unhandled rejection:", e); });
}

/* ---------------------------------------------------------------- bridge */
let bridge = null, bridgeMod = null, shellEnv = null;
const token = crypto.randomBytes(24).toString("base64url");     // new every launch

function resourcePath(...p) {
  // Packaged: bridge/ and app/renderer are asar-unpacked so Node can import
  // and read them as ordinary files.
  const root = path.join(__dirname, "..", "..");
  return path.join(root.replace(/app\.asar(?=$|[\\/])/, "app.asar.unpacked"), ...p);
}

async function startBridge(port) {
  if (!bridgeMod) bridgeMod = await import(pathToFileURL(resourcePath("bridge", "swarm-bridge.mjs")).href);
  if (!shellEnv) shellEnv = loginShellEnv();
  const b = await bridgeMod.startBridge({
    port, token, env: shellEnv, native: true, quiet: !SMOKE && app.isPackaged,
    allowCli: settings.allowCli, allowSandbox: settings.allowSandbox,
    allowTerminal: !!settings.allowTerminal, allowBrowser: !!settings.allowBrowser,
    serveApp: resourcePath("app", "renderer", "swarm-os.html"),
    cwd: app.getPath("home")
  });
  log.write("bridge started on port " + b.port);
  return b;
}

async function bootBridge() {
  try {
    bridge = await startBridge(settings.port);
  } catch (e) {
    if (e.code !== "EADDRINUSE") throw e;
    // Another process holds the usual port. A different port is a different
    // origin, so the page's saved data will not be visible this session — say so.
    bridge = await startBridge(0);
    if (!SMOKE) dialog.showMessageBox({
      type: "warning", message: "Port " + settings.port + " is busy",
      detail: "SWARM OS is running on port " + bridge.port + " for this session. Chats and settings saved under the usual port will be back once port " + settings.port + " is free (quit whatever is using it and restart SWARM OS)."
    });
  }
}

async function restartBridge() {
  const port = bridge ? bridge.port : settings.port;
  if (bridge) { await bridge.close(); log.write("bridge stopped to restart"); }
  bridge = await startBridge(port);
  // Let the page see the new switches straight away.
  if (win && !win.isDestroyed()) win.webContents.executeJavaScript("window.SWARM && SWARM.bridgeHello(true).then(() => SWARM.render())").catch(() => {});
}

/* ---------------------------------------------------------------- window */
let win = null;
const appUrl = () => bridge && bridge.url;
const sameOrigin = (u) => lib.sameOrigin(u, appUrl());
const nav = lib.navPolicy(appUrl);

/* ----------------------------------------------- closing, crashes, hangs */
let quitting = false, closing = false;   // which of the two the page is objecting to; neither means a reload
let restartingPage = false;              // we ended a hung page on purpose: its "crash" is expected
const crashes = lib.crashCounter();

function watchWindow(w) {
  const wc = w.webContents;
  // The page's beforeunload objects while a run is going. Without an answer
  // here Electron cancels the close and shows nothing.
  w.on("close", () => { closing = true; });
  wc.on("will-prevent-unload", (e) => {
    if (SMOKE) return e.preventDefault();                       // here preventDefault means "leave anyway"
    const leave = dialog.showMessageBoxSync(w, lib.leavePrompt({ quitting, closing })) === 1;
    if (leave) e.preventDefault(); else quitting = false;
    closing = false;
  });

  wc.on("render-process-gone", async (_e, d) => {
    pageReady = false; setBusy(null);
    if (restartingPage) { restartingPage = false; return; }
    if (d.reason === "clean-exit" || quitting) return;
    log.write("window process gone: " + d.reason + " (exit code " + d.exitCode + ")");
    if (SMOKE) return;
    const mayReload = crashes.mayReload();
    const r = await dialog.showMessageBox(w, lib.crashPrompt(mayReload));
    if (w.isDestroyed()) return;
    if (mayReload && r.response === 0) wc.reload(); else app.quit();
  });

  let hang = null;                                              // closes the question if the page recovers by itself
  w.on("unresponsive", async () => {
    if (SMOKE || hang) return;
    log.write("window not responding");
    hang = new AbortController();
    const r = await dialog.showMessageBox(w, {
      type: "warning", buttons: ["Wait", "Reload"], defaultId: 0, cancelId: 0, noLink: true, signal: hang.signal,
      message: "SWARM OS is not responding", detail: "It may be busy. Reloading ends a run that is still going."
    });
    hang = null;
    if (r.response !== 1 || w.isDestroyed()) return;
    log.write("window reloaded after a hang");
    restartingPage = true; quitting = closing = false;
    wc.forcefullyCrashRenderer();                               // a stuck page cannot answer an ordinary reload
    wc.reload();
  });
  w.on("responsive", () => { if (hang) hang.abort(); });
  wc.on("did-finish-load", () => { restartingPage = false; wc.setZoomLevel(lib.zoomLevel(settings.zoom)); });
}

function createWindow() {
  nav.reset(); closing = false;
  const b = settings.bounds || { width: 1440, height: 920 };
  win = new BrowserWindow({
    ...b, minWidth: 860, minHeight: 560, show: false,
    title: "SWARM OS", backgroundColor: "#05070d",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: true,
      backgroundThrottling: !SMOKE
    }
  });
  win.once("ready-to-show", () => { if (!SMOKE) win.show(); });

  watchWindow(win);

  // Every link the policy does not allow opens in the default browser.
  win.webContents.on("will-navigate", (e, url) => {
    if (nav.allows(url)) return;
    e.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });
  win.webContents.on("will-redirect", (e) => { if (nav.blocksRedirect(e.url, e.isMainFrame)) e.preventDefault(); });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url) && !sameOrigin(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  const ses = win.webContents.session;
  ses.setPermissionRequestHandler((_wc, perm, cb, d) => cb(lib.allowPermission(perm, d, appUrl())));
  ses.setPermissionCheckHandler((_wc, perm, origin, d) => lib.allowPermission(perm, { requestingUrl: origin, isMainFrame: d && d.isMainFrame }, appUrl()));

  let persistTimer = null;
  const persist = () => {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      if (win && !win.isDestroyed() && !win.isMinimized() && !win.isFullScreen()) { settings.bounds = win.getBounds(); saveSettings(); }
    }, 400);
  };
  win.on("resize", persist); win.on("move", persist);
  win.on("focus", showBusy); win.on("blur", showBusy);
  win.webContents.on("did-navigate", () => { pageReady = false; setBusy(null); });      // a reloaded page has no run until it says so
  win.on("closed", () => { win = null; pageReady = closing = false; nav.reset(); setBusy(null); });
  win.loadURL(bridge.url + "/");
}

/* The page's preload asks for the pairing — answered only for our own origin,
   so a page the window is briefly showing (OpenRouter sign-in) never gets it. */
ipcMain.on("swarm:native", (e) => {
  const url = e.senderFrame && e.senderFrame.url;
  e.returnValue = sameOrigin(url || "")
    ? { bridgeUrl: bridge.url, token, platform: process.platform, appVersion: app.getVersion() }
    : null;
});

/* ------------------------------------------------------ calling you back */
let busy = lib.cleanStatus(null);
const notices = new Set();               // held until closed, or their click handler is garbage collected
const fromApp = (e) => !!win && e.sender === win.webContents && lib.isAppFrame(e.senderFrame, appUrl());

function setBusy(b) { busy = lib.cleanStatus(b); showBusy(); }
function showBusy() {
  const open = win && !win.isDestroyed(), d = lib.busyDisplay(busy, !!open && win.isFocused());
  app.setBadgeCount(d.badge);
  if (open && d.progress !== null) win.setProgressBar(d.progress);
  paintStatus();
}
function focusWindow() { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } }

ipcMain.on("swarm:busy", (e, b) => { if (fromApp(e)) setBusy(b); });
ipcMain.on("swarm:notify", (e, raw) => {
  const n = fromApp(e) && lib.cleanNotice(raw);
  if (!n || SMOKE || win.isFocused() || !Notification.isSupported()) return;
  const note = new Notification({ title: n.title, body: n.body });
  notices.add(note);
  note.on("click", () => { notices.delete(note); focusWindow(); });
  note.on("close", () => notices.delete(note));
  note.show();
});

/* ----------------------------------------- asking the page to do things
 * Menus, the shortcut and opened files all end in one message to the page. It
 * is sent only while the window shows the app's own origin and that page has
 * said it is listening; until then it waits here.
 */
let pageReady = false, outbox = [];
const commands = { newChat: { name: "new-chat" }, quickAsk: { name: "quick-ask" }, stop: { name: "stop" }, import: { name: "import" }, export: { name: "export" } };
const listening = () => pageReady && !!win && !win.isDestroyed() && lib.isAppFrame(win.webContents.mainFrame, appUrl());

function tell(cmd) { outbox = lib.queueCommand(outbox, cmd); flush(); }
function flush() {
  if (!listening()) return;
  for (const cmd of outbox.splice(0)) {
    const send = () => { if (listening()) win.webContents.send("swarm:command", cmd); };
    // Chromium opens a file dialog only after a click it saw, and a menu click is not one.
    if (cmd === commands.import) win.webContents.executeJavaScript("0", true).then(send, send); else send();
  }
}
ipcMain.on("swarm:ready", (e) => { if (fromApp(e)) { pageReady = true; flush(); } });

function openWindow() {
  if (!win) { if (bridge) createWindow(); return; }
  if (SMOKE) return;
  if (isMac) app.focus({ steal: true });                        // another app is in front when this comes from the menu bar or the shortcut
  focusWindow();
}
const tellOpen = (cmd) => { openWindow(); tell(cmd); };
const box = (o) => win ? dialog.showMessageBox(win, o) : dialog.showMessageBox(o);

/* Files dropped on the Dock icon or opened with the app: read here, shown in
   the page's import question, and added only if the person says so there. */
async function openFile(file) {
  const { name, content, error } = await lib.readTextFile(file);
  await app.whenReady();
  if (error) return box({ type: "info", buttons: ["OK"], message: "\u201c" + name + "\u201d was not opened", detail: error });
  tellOpen({ name: "file", file: { name, content } });
}
app.on("open-file", (e, file) => { e.preventDefault(); if (primary) openFile(file); });

/* ------------------------------------------------- menu bar item and Dock */
let tray = null, painted = "";
const trayImage = (state) => { const i = nativeImage.createFromPath(path.join(__dirname, "tray", state + "Template.png")); i.setTemplateImage(true); return i; };   // finds the @2x one itself
function paintStatus() {
  if (!isMac) return;
  const { state, text } = lib.trayState(busy), key = [state, text, busy.active, settings.showTray].join("|");
  if (key === painted) return;                                  // replacing a menu closes it under the pointer
  painted = key;
  const work = [
    { label: "New Chat", click: () => tellOpen(commands.newChat) },
    ...(busy.active ? [{ label: "Stop the Run", click: () => tell(commands.stop) }] : [])
  ];
  app.dock.setMenu(Menu.buildFromTemplate(work));
  if (!settings.showTray) { if (tray) tray.destroy(); tray = null; return; }
  if (tray) tray.setImage(trayImage(state)); else tray = new Tray(trayImage(state));
  tray.setToolTip("SWARM OS: " + text);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: text, enabled: false }, { type: "separator" },
    { label: "Open Swarm OS", click: openWindow }, ...work, { type: "separator" },
    { label: "Quit", click: () => app.quit() }
  ]));
}

/* --------------------------------------------------------------- quick ask */
let hotkey = "";                                                // the one that is registered now
function setHotkey(key) {
  if (hotkey) globalShortcut.unregister(hotkey);
  hotkey = "";
  if (!key) return true;
  let ok = false; try { ok = globalShortcut.register(key, () => tellOpen(commands.quickAsk)); } catch { /* not a key this system knows */ }
  if (ok) hotkey = key;
  return ok;
}
async function chooseHotkey(key) {
  const was = hotkey, ok = setHotkey(key);
  if (!ok) setHotkey(was);
  settings.quickAsk = !!hotkey; if (hotkey) settings.quickAskKey = hotkey;
  saveSettings(); buildMenu();
  if (!ok) await box({ type: "warning", buttons: ["OK"], message: "That shortcut could not be set", detail: "macOS or another app is using it. " + (hotkey ? "The one you had still works." : "Quick ask is off. Choose another one under SWARM OS > Quick Ask Shortcut.") });
}

/* ----------------------------------------------------------------- updates
 * One request to GitHub's public release page, with nothing about you or this
 * Mac in it. It never downloads: the buttons open the page in your browser.
 */
let checking = false;
async function checkUpdates({ quiet = false } = {}) {
  if (checking) return;
  checking = true; settings.lastCheck = Date.now(); saveSettings();
  let answer = { kind: "error" };
  try {
    // Node's fetch, not the window's session: no cookies, and a redirect is refused.
    const r = await fetch(lib.UPDATE_URL, { headers: { "User-Agent": "swarm-os", Accept: "application/vnd.github+json" }, redirect: "error", signal: AbortSignal.timeout(10000) });
    answer = lib.updateAnswer(r.status, r.status === 200 ? await r.json() : null, app.getVersion());
  } catch { /* offline, or not JSON */ }
  checking = false;
  if (quiet && (answer.kind !== "newer" || answer.version === settings.toldVersion)) return;
  if (answer.kind === "newer") { settings.toldVersion = answer.version; saveSettings(); }
  const { response } = await box(lib.updatePrompt(answer, app.getVersion()));
  if (answer.kind === "newer" && response < 2) shell.openExternal(answer.url);
}
function dailyCheck() { if (!SMOKE && settings.checkDaily && !busy.active && lib.dayPassed(settings.lastCheck)) checkUpdates({ quiet: true }); }

/* ---------------------------------------------------------------- zoom */
function zoom(level) {
  if (!win) return;
  settings.zoom = lib.zoomLevel(level); saveSettings();
  win.webContents.setZoomLevel(settings.zoom);
}

/* ------------------------------------------------------------------ menu */
async function toggle(key, label, warning) {
  if (!settings[key]) {
    const r = await dialog.showMessageBox(win, {
      type: "warning", buttons: ["Allow", "Cancel"], defaultId: 1, cancelId: 1,
      message: "Allow " + label + "?", detail: warning
    });
    if (r.response !== 0) return buildMenu();
  }
  settings[key] = !settings[key];
  saveSettings();
  await restartBridge();
  buildMenu();
}

function buildMenu() {
  const flip = (key, then) => () => { settings[key] = !settings[key]; saveSettings(); buildMenu(); then(); };
  const fileItems = [
    { label: "New Chat", accelerator: "CommandOrControl+N", click: () => tellOpen(commands.newChat) },
    { type: "separator" },
    { label: "Import Workspace...", click: () => tellOpen(commands.import) },
    { label: "Export Backup...", click: () => tellOpen(commands.export) }
  ];
  const template = [
    ...(isMac ? [{
      label: "SWARM OS",
      submenu: [
        { role: "about" },
        { label: "Check for Updates...", click: () => checkUpdates() },
        { label: "Check Daily", type: "checkbox", checked: !!settings.checkDaily, click: flip("checkDaily", dailyCheck) },
        { type: "separator" },
        { label: "Show in Menu Bar", type: "checkbox", checked: !!settings.showTray, click: flip("showTray", paintStatus) },
        { label: "Quick Ask Shortcut", submenu: [["", "Off"], ...lib.QUICK_ASK_KEYS].map(([key, label]) => ({ label, type: "radio", checked: key === hotkey, click: () => chooseHotkey(key) })) },
        { type: "separator" },
        { label: "Allow CLI Agents", type: "checkbox", checked: !!settings.allowCli,
          click: () => toggle("allowCli", "CLI agents", "The swarm will be able to launch the coding CLIs installed on this Mac (Claude Code, Codex, Gemini CLI, Kimi, Continue CLI) with prompts it writes. They run as you, with your subscriptions and your file access. Some run in auto-approve mode.") },
        { label: "Allow Sandboxes", type: "checkbox", checked: !!settings.allowSandbox,
          click: () => toggle("allowSandbox", "sandboxes", "Agents will be able to run shell commands inside throwaway folders under ~/.swarm-os/sandboxes. A denylist blocks the obviously destructive commands, but this is not a security boundary — commands run as you.") },
        { type: "separator" },
        { label: "Open Skills Folder", click: () => { const d = path.join(app.getPath("home"), ".swarm-os", "skills"); fs.mkdirSync(d, { recursive: true }); shell.openPath(d); } },
        { label: "Allow Terminal", type: "checkbox", checked: !!settings.allowTerminal,
          click: () => toggle("allowTerminal", "the terminal", "The app and its agents get a real shell on this Mac, starting in ~/swarm-os-workspace, through a small python3 helper bound to 127.0.0.1. Commands run as you. Coding CLIs can reach the same shell through the bridge's MCP server.") },
        { label: "Allow Agent Browser", type: "checkbox", checked: !!settings.allowBrowser,
          click: () => toggle("allowBrowser", "the agent browser", "Agents will be able to drive a Chrome, Edge or Brave with its own separate profile (headless, or visible in Live mode). Local and private network addresses are blocked unless you allow them in the app.") },
        { label: "Restart Bridge", click: () => restartBridge() },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" }, { role: "hideOthers" }, { role: "unhide" },
        { type: "separator" },
        { role: "quit" }
      ]
    }] : []),
    { label: "File", submenu: [...fileItems, ...(isMac ? [] : [{ type: "separator" }, { role: "quit" }])] },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { role: "reload" }, { role: "forceReload" }, { role: "toggleDevTools" },
        { type: "separator" },
        // Not the built-in zoom items: those cannot be remembered.
        { label: "Actual Size", accelerator: "CommandOrControl+0", click: () => zoom(0) },
        { label: "Zoom In", accelerator: "CommandOrControl+Plus", click: () => zoom(settings.zoom + .5) },
        { label: "Zoom In (=)", accelerator: "CommandOrControl+=", visible: false, click: () => zoom(settings.zoom + .5) },
        { label: "Zoom Out", accelerator: "CommandOrControl+-", click: () => zoom(settings.zoom - .5) },
        { type: "separator" },
        { role: "togglefullscreen" }
      ]
    },
    { role: "windowMenu" },
    {
      role: "help",
      submenu: [
        { label: "Release Notes", click: () => shell.openExternal(REPO_URL + "/releases") },
        { label: "Show Log File", click: () => shell.showItemInFolder(log.file) },
        { type: "separator" },
        { label: "SWARM OS on GitHub", click: () => shell.openExternal(REPO_URL) },
        { label: "Get Ollama (free local models)", click: () => shell.openExternal("https://ollama.com/download") },
        { label: "Continue CLI", click: () => shell.openExternal("https://docs.continue.dev/guides/cli") }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ----------------------------------------------------------- smoke test
 * SWARM_SMOKE=1 launches headless, waits for the page to boot and pair, runs
 * the app's own selfTest(), prints one JSON line and exits 0 or 1. CI runs
 * this against the packaged .app on a real macOS runner.
 */
async function smoke() {
  const deadline = Date.now() + 60000;
  let r = null;
  while (Date.now() < deadline) {
    r = await win.webContents.executeJavaScript(`(() => {
      const S = window.SWARM; if (!S || !S.state.ready) return null;
      const t = S.selfTest();
      return { ready: true, native: !!S.NATIVE, bridge: S.state.bridge.connected, bridgeNative: !!S.state.bridge.native,
               shell: typeof swarmNative.notify === "function" && typeof swarmNative.setBusy === "function",
               pass: t.pass, fail: t.fail, total: t.results.length, failures: t.results.filter(x => !x.pass).map(x => x.name + ": " + x.detail) };
    })()`).catch(() => null);
    if (r) break;
    await new Promise((res) => setTimeout(res, 500));
  }
  // What the page is really allowed, and whether a waiting approval reached the badge.
  const seen = r && await win.webContents.executeJavaScript(`(async () => {
    const ask = async (name) => { try { return (await navigator.permissions.query({ name })).state } catch (e) { return String(e.message || e) } };
    const p = { notifications: await ask("notifications"), geolocation: await ask("geolocation") };
    swarmNative.setBusy({ active: true, waiting: 2 });
    return p;
  })()`).catch((e) => ({ error: String(e && e.message || e) }));
  for (let i = 0; seen && i < 20 && busy.waiting !== 2; i++) await new Promise((res) => setTimeout(res, 100));
  Object.assign(r || {}, { permissions: seen, waiting: busy.waiting, logged: fs.existsSync(log.file) && /bridge started/.test(fs.readFileSync(log.file, "utf8")) });
  if (r) Object.assign(r, await smokeMenus());
  const ok = !!(r && r.shell && r.waiting === 2 && r.logged && r.permissions.notifications === "granted" && r.permissions.geolocation === "denied" && r.native && r.bridge && r.bridgeNative && r.fail === 0 && r.pass > 40 && r.pass === r.total);
  console.log("SWARM_SMOKE " + JSON.stringify({ ok, platform: process.platform, arch: process.arch, electron: process.versions.electron, ...r }));
  // Leave the way a person would, with a run going: the page objects, the
  // shell overrules it without a dialog, and the bridge closes last.
  exitCode = ok ? 0 : 1;
  setTimeout(() => { console.log("SWARM_SMOKE_QUIT " + JSON.stringify({ ok: false, bridge: "never reached" })); app.exit(1); }, 20000);
  await win.webContents.executeJavaScript("SWARM.RUN.active = true; 0", true).catch(() => {});
  app.quit();
}

/* The parts only a real window can show: a menu command and an opened file
   reach the page, a menu click counts as one there, and the images load. */
async function smokeMenus() {
  const js = (code) => win.webContents.executeJavaScript(code).catch(() => null);
  const until = async (code) => { for (let i = 0; i < 50; i++) { if (await js(code)) return true; await new Promise((res) => setTimeout(res, 100)); } return false; };
  const chat = await js("SWARM.state.currentSessionId");
  tell(commands.newChat);
  const command = await until("SWARM.state.currentSessionId !== " + JSON.stringify(chat));
  await win.webContents.executeJavaScript("0", true).catch(() => {});
  const gesture = await js("navigator.userActivation.isActive");
  const file = path.join(app.getPath("userData"), "smoke-notes.txt"); fs.writeFileSync(file, "smoke");
  app.emit("open-file", { preventDefault() {} }, file);
  const opened = await until("/smoke-notes\\.txt/.test(document.querySelector('dialog.data-ask[open]')?.textContent)");
  await js("document.querySelector('dialog.data-ask')?.close()");
  zoom(.5); const zoomed = win.webContents.getZoomLevel() === .5; zoom(0);
  const out = { command, gesture, opened, zoomed, title: await js("document.title") };
  if (isMac) Object.assign(out, {
    menuBar: !!tray && !tray.isDestroyed() && ["idle", "working", "needsYou"].every((x) => !trayImage(x).isEmpty() && trayImage(x).isTemplateImage()),
    shortcuts: lib.QUICK_ASK_KEYS.filter(([k]) => setHotkey(k)).length   // for the report only: another app may hold one
  });
  setHotkey("");
  return out;
}

/* ------------------------------------------------------------- lifecycle */
app.setName("SWARM OS");
if (primary) openLog();
app.on("second-instance", focusWindow);

app.whenReady().then(async () => {
  if (!primary) return;
  settings = loadSettings();
  settings.zoom = lib.zoomLevel(settings.zoom);
  if (!lib.QUICK_ASK_KEYS.some(([k]) => k === settings.quickAskKey)) settings.quickAskKey = lib.QUICK_ASK_KEYS[0][0];
  nativeTheme.themeSource = "dark";
  app.setAboutPanelOptions({
    applicationName: "SWARM OS", applicationVersion: app.getVersion(),
    credits: "Agentic super harness with a built-in bridge. Local-model support follows Continue (continue.dev, Apache-2.0).",
    website: REPO_URL
  });
  try { await bootBridge(); }
  catch (e) {
    log.write("bridge did not start: " + lib.errorLine(e));
    dialog.showErrorBox("SWARM OS could not start its bridge", String(e && e.stack || e));
    app.exit(1); return;
  }
  buildMenu();
  if (!win) createWindow();                                     // a file opened at launch may have made it
  paintStatus();
  if (isMac && !SMOKE && settings.quickAsk) chooseHotkey(settings.quickAskKey);
  dailyCheck(); setInterval(dailyCheck, 36e5).unref();
  if (SMOKE) win.webContents.once("did-finish-load", () => { smoke(); });
  app.on("activate", () => { if (!win) createWindow(); });
});

app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("before-quit", () => { quitting = true; });
app.on("will-quit", () => { setHotkey(""); });
/* The bridge goes last. Closing it any earlier would leave a run you chose to
   keep without its models. */
let stopping = false, exitCode = 0;
app.on("will-quit", async (e) => {
  if (!bridge) return;
  e.preventDefault();
  if (stopping) return;
  stopping = true;
  const how = await lib.closeWithin(() => bridge.close(), 5000);
  log.write("bridge stopped: " + how); log.write("quit");
  if (SMOKE) console.log("SWARM_SMOKE_QUIT " + JSON.stringify({ ok: how === "closed", bridge: how }));
  app.exit(exitCode);
});
