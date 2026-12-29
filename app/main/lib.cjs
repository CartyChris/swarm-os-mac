/*
 * The Mac shell's decisions, free of Electron so they can be tested with plain
 * Node (test/mac-shell.test.mjs). main.cjs wires them to the real app.
 */
const nodeFs = require("node:fs");
const path = require("node:path");

/* ------------------------------------------------------ leaving and crashing */
/* The page objects to being unloaded while a run is going. Say what is really
   about to happen: on a Mac, closing the window does not quit the app. */
function leavePrompt({ quitting = false, closing = false, platform = process.platform }) {
  const verb = quitting || (closing && platform !== "darwin") ? "Quit" : closing ? "Close" : "Reload";
  return {
    type: "warning", buttons: ["Keep working", verb], defaultId: 0, cancelId: 0, noLink: true,
    message: "The swarm is still working. " + verb + " anyway?",
    detail: "The run stops where it is."
  };
}

/* Resolves to "closed", "timeout" or "error"; never rejects and never hangs. */
function closeWithin(close, ms) {
  let timer;
  const work = (async () => { await close(); return "closed"; })().catch(() => "error");
  const limit = new Promise((r) => { timer = setTimeout(r, ms, "timeout"); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/* A page that keeps crashing is not helped by reloading it again. */
function crashCounter({ max = 3, windowMs = 5 * 60e3 } = {}) {
  let times = [];
  return { mayReload(now = Date.now()) { times = times.filter((t) => now - t < windowMs); times.push(now); return times.length < max; } };
}

function crashPrompt(mayReload) {
  return {
    type: "error", buttons: mayReload ? ["Reload", "Quit"] : ["Quit"], defaultId: 0, cancelId: mayReload ? 1 : 0, noLink: true,
    message: mayReload ? "The SWARM OS window stopped working" : "The SWARM OS window keeps crashing",
    detail: mayReload ? "Reload to carry on. Saved chats and artifacts are still there; a run that was going has ended."
      : "Quit and open it again. Help > Show Log File has the details."
  };
}

/* ------------------------------------------------------------------- the log */
/* Callers only pass fixed text, but this file gets attached to bug reports. */
function scrub(text, secrets = []) {
  let s = String(text);
  for (const x of secrets) if (x) s = s.split(x).join("[hidden]");
  return s
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/@]*@)?([^\s?#)]*)(?:[?#][^\s)]*)?/gi, "$1$2")
    .replace(/\bBearer\s+\S+/gi, "Bearer [hidden]")
    .replace(/\b(?:sk|pk|rk|gsk|ghp|gho|ghs|xai|hf)[-_][\w-]{8,}/g, "[hidden]")
    .replace(/[\w-]{40,}/g, "[hidden]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
}

function createLog({ dir, secrets = [], maxBytes = 1024 * 1024, fs = nodeFs, now = Date.now }) {
  const file = path.join(dir, "swarm-os.log");
  return {
    file,
    write(text) {
      try {
        const line = new Date(now()).toISOString() + " " + scrub(text, secrets).slice(0, 2000) + "\n";
        fs.mkdirSync(dir, { recursive: true });
        let size = 0; try { size = fs.statSync(file).size; } catch { /* first line */ }
        if (size && size + Buffer.byteLength(line) > maxBytes) fs.renameSync(file, path.join(dir, "swarm-os.old.log"));
        fs.appendFileSync(file, line);
      } catch { /* read-only disk */ }
    }
  };
}

/* Name, code and stack places. Not the message: the bridge runs in this
   process, and errors such as JSON.parse's quote the input they choked on. */
function errorLine(e) {
  if (!(e instanceof Error)) return "not an Error: " + typeof e;
  const word = (x) => String(x || "").replace(/[^\w.-]/g, "").slice(0, 60);
  const stack = String(e.stack || "").split(String(e.message || "\0")).pop();
  const places = stack.split("\n").filter((l) => /^\s+at .*:\d+/.test(l)).slice(0, 6).map((l) => l.trim());
  return [word(e.name) || "Error", word(e.code), places.join(" | ")].filter(Boolean).join(" ");
}

/* ------------------------------------------------------------ who may do what */
/* http only: a blob: URL reports the origin that made it, and may be an artifact. */
function sameOrigin(url, appUrl) {
  try { const u = new URL(url); return u.protocol === "http:" && u.origin === new URL(appUrl).origin; } catch { return false; }
}
const isAppFrame = (frame, appUrl) => !!frame && !frame.parent && sameOrigin(frame.url, appUrl);

const isOpenRouterAuth = (url) => { try { const x = new URL(url); return x.protocol === "https:" && x.hostname === "openrouter.ai" && /^\/auth(\/|$)/.test(x.pathname); } catch { return false; } };

/* Only the app's own origin and OpenRouter's sign-in load in the window.
   Signing in there can hop through Google, GitHub or an identity provider, so
   until the window comes back any https page may load. None of them get the
   pairing: that is answered only for the app's own origin. */
function navPolicy(appUrl) {
  let signingIn = false;
  const allows = (url) => {
    if (sameOrigin(url, appUrl())) { signingIn = false; return true; }
    if (isOpenRouterAuth(url)) { signingIn = true; return true; }
    return signingIn && /^https:/i.test(url);
  };
  return {
    allows,
    // A frame inside the page must not be able to switch sign-in on for the whole window.
    blocksRedirect: (url, isMainFrame) => isMainFrame !== false && !allows(url),
    reset() { signingIn = false; }
  };
}

const PERMISSIONS = new Set(["fullscreen", "pointerLock", "clipboard-sanitized-write", "notifications"]);
function allowPermission(permission, { requestingUrl, isMainFrame } = {}, appUrl) {
  return PERMISSIONS.has(permission) && isMainFrame !== false && sameOrigin(requestingUrl, appUrl);
}

/* -------------------------------------------------------- calling you back */
const KINDS = new Set(["done", "needs-you", "failed"]);
const line = (x, max) => (typeof x === "string" ? x : "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
function cleanNotice(n) {
  const title = line(n && n.title, 120);
  return n && KINDS.has(n.kind) && title ? { kind: n.kind, title, body: line(n.body, 240) } : null;
}
function cleanBusy(b) {
  return { active: !!(b && b.active), waiting: Math.max(0, Math.min(99, Math.trunc(Number(b && b.waiting)) || 0)) };
}
/* progress: 2 is Electron's "indeterminate", -1 removes the bar, null leaves it alone (the Mac has the badge). */
function busyDisplay({ active, waiting }, focused, platform = process.platform) {
  return { badge: focused ? 0 : waiting, progress: platform === "darwin" ? null : active ? 2 : -1 };
}

/* ------------------------------------------------- the menu bar and the Dock */
/* What the page says about a run, for the status line: counts and one amount, nothing it could write a sentence with. */
function cleanStatus(b) {
  const cost = Number(b && b.cost);
  return { ...cleanBusy(b), agents: Math.max(0, Math.min(999, Math.trunc(Number(b && b.agents)) || 0)), cost: cost > 0 && cost < 1e6 ? cost : 0, unknown: !!(b && b.unknown) };
}
function trayState({ active, waiting, agents, cost, unknown }) {
  const known = cost > 0 && cost < 0.01 ? "under $0.01" : "$" + cost.toFixed(2);
  const spent = !active ? "" : ", " + (!unknown ? known : cost ? known + " + unknown" : "cost unknown");
  if (waiting) return { state: "needsYou", text: waiting + (waiting === 1 ? " approval" : " approvals") + " waiting for you" + spent };
  if (!active) return { state: "idle", text: "Nothing is running" };
  return { state: "working", text: (agents ? agents + (agents === 1 ? " agent working" : " agents working") : "Working") + spent };
}

/* Zoom levels are Chromium's: 0 is 100 %, each whole step is 20 %. */
const zoomLevel = (n) => Math.max(-3, Math.min(5, Number(n) || 0));

/* The page may not be listening yet. Keeps the newest command and the first eight files. */
const MAX_FILES = 8;
function queueCommand(queue, cmd) {
  if (cmd.name !== "file") return [cmd, ...queue.filter((c) => c.name === "file")];
  return queue.filter((c) => c.name === "file").length < MAX_FILES ? [...queue, cmd] : queue;
}

const QUICK_ASK_KEYS = [
  ["CommandOrControl+Alt+Space", "Option-Command-Space"], ["Control+Alt+Space", "Control-Option-Space"],
  ["Shift+CommandOrControl+Space", "Shift-Command-Space"], ["CommandOrControl+Alt+J", "Option-Command-J"]
];

/* ----------------------------------------------------------- opened files */
const MAX_OPEN = 5 * 1024 * 1024;
/* { name, content } or { name, error }. Never the path: the page has no use for it. */
async function readTextFile(file, { fs = nodeFs.promises } = {}) {
  const name = line(path.basename(String(file)), 200) || "file";
  try {
    const st = await fs.stat(file);
    if (!st.isFile()) return { name, error: "It is not a file." };
    if (st.size > MAX_OPEN) return { name, error: "It is larger than 5 MB. File > Import Workspace... takes larger ones." };
    const bytes = (await fs.readFile(file)).subarray(0, MAX_OPEN);
    let content = null; try { content = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { /* not UTF-8 */ }
    return content === null || content.includes("\0") ? { name, error: "It is not a plain text file." } : { name, content };
  } catch { return { name, error: "It could not be read." }; }
}

/* ---------------------------------------------------------------- updates */
const RELEASES = "https://github.com/CartyChris/swarm-os-mac/releases";
const UPDATE_URL = "https://api.github.com/repos/CartyChris/swarm-os-mac/releases/latest";
const parseVersion = (v) => {
  const m = typeof v === "string" && /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(-[0-9A-Za-z.-]{1,60})?(?:\+[0-9A-Za-z.-]{1,60})?$/.exec(v);
  return m ? { nums: [+m[1], +m[2], +m[3]], pre: m[4] || "" } : null;
};
/* 1, 0 or -1, or null when either is not a version. Two pre-releases of one version count as equal. */
function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b); if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] > y.nums[i] ? 1 : -1;
  return Math.sign(!x.pre - !y.pre);
}
/* Reads GitHub's answer. The address to open is built here from a checked version, never taken from the answer. */
function updateAnswer(status, body, current) {
  if (status === 404) return { kind: "none" };
  const tag = body && body.tag_name, order = status === 200 ? compareVersions(tag, current) : null;
  if (order === null) return { kind: "error" };
  if (order < 1 || parseVersion(tag).pre || body.prerelease || body.draft) return { kind: "newest" };
  return { kind: "newer", version: tag.replace(/^v/, ""), url: RELEASES + "/tag/" + encodeURIComponent(tag) };
}
function updatePrompt(a, current) {
  if (a.kind === "newer") return { type: "info", buttons: ["Download", "Release Notes", "Later"], defaultId: 0, cancelId: 2, noLink: true, message: "Version " + a.version + " is available", detail: "You have " + current + ". Both buttons open its release page in your browser. Nothing is installed by itself." };
  const [message, detail] = a.kind === "newest" ? ["You have the newest version", "SWARM OS " + current] : a.kind === "none" ? ["No release has been published yet", "You have " + current + "."] : ["Could not check for updates", "GitHub did not answer as expected. Check your connection and try again later."];
  return { type: "info", buttons: ["OK"], defaultId: 0, noLink: true, message, detail };
}
/* A time in the future is from a clock that was wrong, so it does not hold the check back. */
const dayPassed = (last, now = Date.now()) => !(last > 0 && last <= now && now - last < 864e5);

module.exports = { leavePrompt, closeWithin, crashCounter, crashPrompt, scrub, createLog, errorLine, sameOrigin, isAppFrame, navPolicy, allowPermission, cleanNotice, cleanBusy, busyDisplay,
  cleanStatus, trayState, zoomLevel, queueCommand, QUICK_ASK_KEYS, readTextFile, UPDATE_URL, compareVersions, updateAnswer, updatePrompt, dayPassed };
