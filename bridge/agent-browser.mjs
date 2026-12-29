/*
 * SWARM OS agent browser — a zero-dependency Chrome DevTools Protocol client.
 *
 * Runs unchanged in Node 22+ (global WebSocket) and in a browser page, so the
 * same code drives Chrome launched by the local bridge and a remote browser
 * (any CDP WebSocket URL) opened straight from the web app.
 *
 * What an agent gets is deliberately small: open a URL, read the page as text
 * plus a numbered list of the things it can act on, click or type into one of
 * those by number, scroll, go back, take a screenshot. Every page's text is
 * untrusted data — callers wrap it before a model sees it.
 *
 * Live view: startScreencast() streams JPEG frames (Page.startScreencast), the
 * same in a visible window and in headless mode.
 */

const DEFAULT_TIMEOUT = 20000;

/* One WebSocket, many targets (flatten mode: sessionId on each message). */
export class Cdp {
  constructor(wsUrl, WS = globalThis.WebSocket) {
    if (!WS) throw new Error("No WebSocket implementation available (Node 22+ or a browser is required).");
    this.wsUrl = wsUrl; this.WS = WS;
    this.nextId = 1; this.pending = new Map(); this.listeners = new Set(); this.closed = false;
  }
  open(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const ws = new this.WS(this.wsUrl);
      this.ws = ws;
      const t = setTimeout(() => { try { ws.close(); } catch { /* gone */ } reject(new Error("CDP connection timed out: " + redactUrl(this.wsUrl))); }, timeoutMs);
      ws.onopen = () => { clearTimeout(t); resolve(this); };
      ws.onerror = () => { clearTimeout(t); reject(new Error("CDP connection failed: " + redactUrl(this.wsUrl))); };
      ws.onclose = () => {
        this.closed = true;
        for (const [, p] of this.pending) p.reject(new Error("The browser connection closed."));
        this.pending.clear();
        for (const fn of this.listeners) { try { fn({ method: "__closed" }); } catch { /* listener */ } }
      };
      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data)); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id); this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || "CDP error")); else p.resolve(msg.result || {});
          return;
        }
        if (msg.method) for (const fn of this.listeners) { try { fn(msg); } catch { /* listener */ } }
      };
    });
  }
  send(method, params = {}, sessionId, timeoutMs = DEFAULT_TIMEOUT) {
    if (this.closed) return Promise.reject(new Error("The browser connection is closed."));
    const id = this.nextId++;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { if (this.pending.delete(id)) reject(new Error(method + " timed out")); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      try { this.ws.send(JSON.stringify(msg)); } catch (e) { clearTimeout(t); this.pending.delete(id); reject(e); }
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  waitFor(method, sessionId, timeoutMs = DEFAULT_TIMEOUT, pred = () => true) {
    return new Promise((resolve) => {
      const off = this.on((m) => {
        if (m.method === "__closed") { off(); clearTimeout(t); return resolve(null); }
        if (m.method === method && (!sessionId || m.sessionId === sessionId) && pred(m.params || {})) { off(); clearTimeout(t); resolve(m.params || {}); }
      });
      const t = setTimeout(() => { off(); resolve(null); }, timeoutMs);
    });
  }
  close() { this.closed = true; try { this.ws.close(); } catch { /* gone */ } }
}

export function redactUrl(u) {
  try { const x = new URL(u); for (const k of [...x.searchParams.keys()]) if (/key|token|auth|secret|password/i.test(k)) x.searchParams.set(k, "•••"); if (x.password) x.password = "•••"; return x.toString(); }
  catch { return String(u).replace(/([?&](?:api[-_]?key|token|auth|secret)=)[^&]+/gi, "$1•••"); }
}

/* Is this host something an agent should not open unless you allowed local
   addresses: loopback, private and carrier-grade ranges, link-local,
   .local/.internal names. The same rules as isPrivateHost in api/bridge.js:
   change both. */
export function isPrivateHost(host) {
  let h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "").replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h.includes(":")) {
    try { h = new URL("http://[" + h + "]").hostname.slice(1, -1); } catch { return true; }   // one spelling per address
    const v4 = h.match(/^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);           // an IPv4 address in IPv6 clothes
    if (!v4) return /^::[0-9a-f]{0,4}$/.test(h) || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h);
    const [a, b] = [parseInt(v4[1], 16), parseInt(v4[2], 16)];
    h = [a >> 8, a & 255, b >> 8, b & 255].join(".");
  }
  return /^\d+\.\d+\.\d+\.\d+$/.test(h) && /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h);
}
/* A public name can point to a private address, so names are looked up first.
   A web page has no DNS to ask: there, only the name itself can be checked. */
async function nodeLookup(host) {
  if (typeof process === "undefined" || !process.versions?.node) return null;
  return (await import("node:dns/promises")).lookup(host, { all: true });
}

/* Runs in the page: number everything an agent could act on, remember the
   elements by index for click()/type(), and return a compact text view. */
const SNAPSHOT_JS = `(() => {
  const SEL = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=menuitem],[role=tab],[role=option],[role=switch],[contenteditable=""],[contenteditable="true"],[onclick]';
  const visible = (el) => { const r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) return false; const s = getComputedStyle(el); return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05; };
  const els = Array.from(document.querySelectorAll(SEL)).filter(visible).slice(0, 250);
  window.__swarmEls = els;
  const label = (el) => {
    const id = el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
    return (el.getAttribute("aria-label") || (id && id.innerText) || el.innerText || el.value || el.getAttribute("placeholder") || el.title || el.getAttribute("alt") || el.name || "").trim().replace(/\\s+/g, " ").slice(0, 90);
  };
  const vh = innerHeight;
  const elements = els.map((el, i) => {
    const r = el.getBoundingClientRect();
    const o = { i, tag: el.tagName.toLowerCase(), name: label(el) };
    const role = el.getAttribute("role"); if (role) o.role = role;
    if (el.type && /^(input|button|select)$/i.test(el.tagName)) o.type = el.type;
    if (el.href) o.href = String(el.href).slice(0, 200);
    if (el.disabled) o.disabled = true;
    if (el.checked) o.checked = true;
    if (r.bottom < 0 || r.top > vh) o.offscreen = true;
    return o;
  });
  const text = document.body ? document.body.innerText.replace(/[ \\t]+\\n/g, "\\n").replace(/\\n{3,}/g, "\\n\\n").slice(0, 8000) : "";
  return { url: location.href, title: document.title, elements, text, scroll: { y: Math.round(scrollY), height: document.documentElement.scrollHeight, viewport: vh } };
})()`;

const POINT_JS = (i) => `(() => { const el = (window.__swarmEls || [])[${Number(i)}];
  if (!el || !el.isConnected) return null;
  el.scrollIntoView({ block: "center", inline: "center" });
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, tag: el.tagName.toLowerCase() }; })()`;

const FOCUS_JS = (i, clear) => `(() => { const el = (window.__swarmEls || [])[${Number(i)}];
  if (!el || !el.isConnected) return false;
  el.scrollIntoView({ block: "center" }); el.focus();
  if (${clear ? "true" : "false"} && "value" in el) { el.value = ""; el.dispatchEvent(new Event("input", { bubbles: true })); }
  if (el.isContentEditable && ${clear ? "true" : "false"}) el.textContent = "";
  return true; })()`;

const KEYS = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 }
};

export class AgentBrowser {
  /* wsUrl: a browser-level CDP WebSocket (ws://…/devtools/browser/<id>, or a
     provider's wss:// endpoint). allowLocal: let pages on private addresses
     load (off by default, so an agent cannot reach your router or intranet).
     own: this browser was started for the agent alone, so every tab in it may
     be guarded; in anyone else's browser only the agent's tab is touched. */
  static async connect(wsUrl, opts = {}) {
    const b = new AgentBrowser(opts);
    b.cdp = await new Cdp(wsUrl, opts.WebSocket).open(opts.connectTimeoutMs || 15000);
    b.cdp.on((m) => b._event(m));
    await b._attach();
    return b;
  }
  constructor(opts = {}) {
    this.allowLocal = !!opts.allowLocal; this.own = !!opts.own; this.popups = new Map();   // session -> target of a tab the page opened
    this.onFrame = null; this.frame = null; this.frameSeq = 0; this.casting = false;
    this.viewport = { width: opts.width || 1280, height: opts.height || 800 };
    this.lookup = opts.lookup || nodeLookup; this.looked = new Map();
    this.log = opts.log || (() => {});
    this.closedReason = null;
  }
  async _attach() {
    let targets = [];
    try { targets = (await this.cdp.send("Target.getTargets")).targetInfos || []; } catch { /* some providers restrict it */ }
    let page = targets.find((t) => t.type === "page" && !/^devtools:|^chrome-extension:/.test(t.url));
    let targetId = page && page.targetId;
    if (!targetId) targetId = (await this.cdp.send("Target.createTarget", { url: "about:blank" })).targetId;
    this.targetId = targetId;
    this.session = (await this.cdp.send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    const s = this.session;
    await this.cdp.send("Page.enable", {}, s);
    await this.cdp.send("Runtime.enable", {}, s).catch(() => {});
    await this.cdp.send("Emulation.setDeviceMetricsOverride", { width: this.viewport.width, height: this.viewport.height, deviceScaleFactor: 1, mobile: false }, s).catch(() => {});
    await this._guard(s);
    await this.setLocal(this.allowLocal);
    if (this.own) await this.cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "page" }] });
  }
  /* A WebSocket never passes _paused. Chrome itself checks the address it really
     connects to (Local Network Access) and asks; the answer is given here for
     every page. Versions without that check refuse the command: nothing is lost. */
  async setLocal(on) {
    this.allowLocal = !!on;
    if (!this.own) return;                          // it would change every tab of a browser that is not ours
    for (const name of ["local-network-access", "local-network", "loopback-network"]) await this.cdp.send("Browser.setPermission", { permission: { name }, setting: on ? "granted" : "denied" }).catch(() => {});
  }
  /* Every request a page makes passes through _paused, redirects included, and so
     do those of its cross-site frames, which are targets of their own. */
  async _guard(s) {
    await this.cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, s).catch(() => { this.noFetch = true; });
    await this.cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, s).catch(() => {});
  }
  async _paused(p, s) {
    let why = null;
    try {
      const u = new URL(p.request.url);
      if (/^(file|chrome|chrome-extension|view-source):$/.test(u.protocol)) why = "only http and https pages can be opened";
      else if (/^https?:$/.test(u.protocol)) await this._checkAddress(u.hostname);
    } catch (e) { why = String(e.message || e); }
    if (why && p.resourceType === "Document") { this.lastBlocked = p.request.url; this.blockedWhy = why; }
    // A tab the page opened: the agent only sees its own, so a page that may load loads there and the new tab goes.
    const tab = p.resourceType === "Document" && p.request.method === "GET" && this.popups.get(s);
    if (tab && tab === p.frameId) {
      this.popups.delete(s);
      await this.cdp.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "Aborted" }, s).catch(() => {});
      await this.cdp.send("Target.closeTarget", { targetId: tab }).catch(() => {});
      if (!why) await this.cdp.send("Page.navigate", { url: p.request.url }, this.session).catch(() => {});
      return;
    }
    await this.cdp.send(why ? "Fetch.failRequest" : "Fetch.continueRequest", why ? { requestId: p.requestId, errorReason: "BlockedByClient" } : { requestId: p.requestId }, s).catch(() => {});
  }
  /* Throws unless every address behind this host is public (or local ones are allowed). */
  async _checkAddress(host) {
    if (this.allowLocal) return;
    const allow = " Allow local addresses in the Browser view if you meant it.";
    if (isPrivateHost(host)) throw new Error("Local and private addresses are blocked for the agent browser (" + host + ")." + allow);
    const now = Date.now();
    let hit = this.looked.get(host);
    if (!hit || now - hit.at > 10000) {              // short: a name can be pointed elsewhere at any time
      if (this.looked.size > 500) this.looked.clear();
      hit = { at: now, answer: Promise.resolve(this.lookup(host)).then((list) => ({ list }), () => ({ failed: true })) };
      this.looked.set(host, hit);
    }
    const { list, failed } = await hit.answer;
    // Unknown is not public: the browser may resolve what this machine could not.
    if (failed || (list && !list.length)) throw new Error("Blocked: the address of " + host + " could not be looked up. Check the spelling and the connection.");
    if (list && list.some((a) => isPrivateHost(a.address))) throw new Error("Blocked: " + host + " points to a private address." + allow);
  }
  _event(m) {
    if (m.method === "__closed") { this.closedReason = this.closedReason || "The browser went away."; return; }
    if (m.method === "Fetch.requestPaused") { this._paused(m.params, m.sessionId); return; }
    if (m.method === "Target.detachedFromTarget") { this.popups.delete(m.params.sessionId); return; }
    if (m.method === "Target.attachedToTarget" && (m.sessionId || m.params.targetInfo.targetId !== this.targetId)) {   // a frame, a worker or another tab, held until it is guarded
      const s = m.params.sessionId, t = m.params.targetInfo;
      if (!m.sessionId && t.openerId) this.popups.set(s, t.targetId);
      this._guard(s).then(() => this.cdp.send("Runtime.runIfWaitingForDebugger", {}, s)).catch(() => {});
      return;
    }
    if (m.sessionId !== this.session) return;
    if (m.method === "Page.screencastFrame") {
      const p = m.params;
      this.cdp.send("Page.screencastFrameAck", { sessionId: p.sessionId }, this.session).catch(() => {});
      this.frame = { data: p.data, meta: p.metadata, seq: ++this.frameSeq, at: Date.now() };
      if (this.onFrame) { try { this.onFrame(this.frame); } catch { /* viewer */ } }
    }
  }
  _check(url) {
    let u;
    try { u = new URL(String(url)); } catch { throw new Error("That is not a valid URL."); }
    if (u.protocol === "about:" && u.href === "about:blank") return u.href;
    if (!/^https?:$/.test(u.protocol)) throw new Error("Only http and https pages can be opened.");
    if (!this.allowLocal && isPrivateHost(u.hostname)) throw new Error("Local and private addresses are blocked for the agent browser (" + u.hostname + "). Allow local addresses in the Browser view if you meant it.");
    return u.href;
  }
  async _eval(expr, timeoutMs) {
    const r = await this.cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, this.session, timeoutMs);
    if (r.exceptionDetails) throw new Error("Page script failed: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text || "error").slice(0, 200));
    return r.result ? r.result.value : undefined;
  }
  async _settle(ms = 600) {
    // Give a click a moment to start a navigation, then wait for it if one began.
    const nav = this.cdp.waitFor("Page.frameStartedLoading", this.session, ms);
    const started = await nav;
    if (started) await this.cdp.waitFor("Page.loadEventFired", this.session, 15000);
  }
  async open(url) {
    const href = this._check(url);
    if (href !== "about:blank") await this._checkAddress(new URL(href).hostname);
    this.lastBlocked = null;
    const load = this.cdp.waitFor("Page.loadEventFired", this.session, 25000);
    const r = await this.cdp.send("Page.navigate", { url: href }, this.session, 30000);
    if (r.errorText) throw new Error(this.lastBlocked ? "Blocked: " + this.lastBlocked + ": " + this.blockedWhy : "Could not open " + href + ": " + r.errorText);
    await load;
    return this.info();
  }
  async info() { return this._eval("({ url: location.href, title: document.title })"); }
  async snapshot() { return this._eval(SNAPSHOT_JS, 20000); }
  async click(index) {
    const pt = await this._eval(POINT_JS(index));
    if (!pt) throw new Error("No element " + index + " on the page any more. Take a new snapshot.");
    const base = { x: pt.x, y: pt.y, button: "left", clickCount: 1 };
    await this.cdp.send("Input.dispatchMouseEvent", { ...base, type: "mouseMoved" }, this.session);
    await this.cdp.send("Input.dispatchMouseEvent", { ...base, type: "mousePressed" }, this.session);
    await this.cdp.send("Input.dispatchMouseEvent", { ...base, type: "mouseReleased" }, this.session);
    await this._settle();
    return { clicked: index, tag: pt.tag, ...(await this.info()) };
  }
  async clickAt(x, y) {
    const base = { x: Number(x), y: Number(y), button: "left", clickCount: 1 };
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await this.cdp.send("Input.dispatchMouseEvent", { ...base, type }, this.session);
    await this._settle();
    return this.info();
  }
  async type(index, text, opts = {}) {
    const ok = await this._eval(FOCUS_JS(index, opts.clear !== false));
    if (!ok) throw new Error("No element " + index + " on the page any more. Take a new snapshot.");
    if (text) await this.cdp.send("Input.insertText", { text: String(text) }, this.session);
    if (opts.submit) { await this.press("Enter"); }
    return { typed: String(text || "").length, into: index, ...(await this.info()) };
  }
  async press(key) {
    const k = KEYS[key];
    if (!k) throw new Error("Unknown key " + key + ". Use one of " + Object.keys(KEYS).join(", ") + ".");
    await this.cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...k }, this.session);
    await this.cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...k, text: undefined }, this.session);
    await this._settle();
    return this.info();
  }
  async scroll(direction = "down", amount = 0.8) {
    const sign = /up|top/.test(direction) ? -1 : 1;
    const top = direction === "top", bottom = direction === "bottom";
    await this._eval(top ? "scrollTo(0, 0)" : bottom ? "scrollTo(0, document.documentElement.scrollHeight)" : `scrollBy(0, ${sign} * innerHeight * ${Number(amount) || 0.8})`);
    return this._eval("({ y: Math.round(scrollY), height: document.documentElement.scrollHeight, viewport: innerHeight })");
  }
  async back() {
    const h = await this.cdp.send("Page.getNavigationHistory", {}, this.session);
    if (!h || h.currentIndex <= 0) return { ...(await this.info()), note: "Nothing to go back to." };
    const load = this.cdp.waitFor("Page.loadEventFired", this.session, 15000);
    await this.cdp.send("Page.navigateToHistoryEntry", { entryId: h.entries[h.currentIndex - 1].id }, this.session);
    await load;
    return this.info();
  }
  async text(max = 20000) { return this._eval(`(document.body ? document.body.innerText : "").slice(0, ${Number(max) || 20000})`); }
  async screenshot(opts = {}) {
    const r = await this.cdp.send("Page.captureScreenshot", { format: opts.format || "jpeg", quality: opts.quality || 70, captureBeyondViewport: false }, this.session, 30000);
    return r.data;   // base64
  }
  async startScreencast(onFrame, opts = {}) {
    this.onFrame = onFrame || this.onFrame;
    if (this.casting) return;
    this.casting = true;
    await this.cdp.send("Page.startScreencast", { format: "jpeg", quality: opts.quality || 55, maxWidth: opts.maxWidth || this.viewport.width, maxHeight: opts.maxHeight || this.viewport.height, everyNthFrame: 1 }, this.session);
  }
  async stopScreencast() {
    if (!this.casting) return;
    this.casting = false;
    await this.cdp.send("Page.stopScreencast", {}, this.session).catch(() => {});
  }
  /* One verb in, one JSON-able result out: what the bridge and the page call. */
  async act(action, a = {}) {
    switch (action) {
      case "open": return this.open(a.url);
      case "snapshot": return this.snapshot();
      case "click": return a.index != null ? this.click(a.index) : this.clickAt(a.x, a.y);
      case "type": return this.type(a.index, a.text, { submit: !!a.submit, clear: a.clear });
      case "press": return this.press(a.key);
      case "scroll": return this.scroll(a.direction, a.amount);
      case "back": return this.back();
      case "text": return { text: await this.text(a.max) };
      case "screenshot": return { image: await this.screenshot(a), format: "jpeg" };
      case "info": return this.info();
      default: throw new Error("Unknown browser action: " + action);
    }
  }
  async close() {
    try { await this.stopScreencast(); } catch { /* closing */ }
    this.cdp.close();
  }
}
