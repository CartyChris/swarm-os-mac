/*
 * SWARM OS cloud bridge: the bridge for the web app when it is hosted on
 * Vercel. It speaks the same /v1/hello and /v1/proxy protocol as the local
 * bridge (vercel.json rewrites /v1/* here), so the page needs no special case.
 *
 * What it is for, on a phone or any browser:
 *   - reaching providers that refuse browser requests (z.ai, Cerebras, Tavily,
 *     Moonshot's Anthropic surface, TypeSafe);
 *   - keeping API keys in Vercel environment variables instead of on each
 *     device: set OPENROUTER_API_KEY, ANTHROPIC_API_KEY, … and the bridge
 *     attaches them server-side, never sending them to the browser.
 *
 * What it deliberately is not: it cannot run coding CLIs, sandboxes, or see
 * local model servers (that is the Mac app's built-in bridge). It refuses
 * loopback and private addresses outright, only speaks https upstream, only to
 * allow-listed hosts, and every request needs SWARM_BRIDGE_TOKEN.
 */
const http = require("node:http");
const https = require("node:https");
const crypto = require("node:crypto");
const net = require("node:net");
const dns = require("node:dns");
const { pipeline } = require("node:stream");

let bridgeLib;
const lib = () => (bridgeLib ||= import("../bridge/swarm-bridge.mjs"));

/* Loopback, private, link-local and carrier-grade ranges, and local names. The
   same rules as isPrivateHost in bridge/agent-browser.mjs: change both. */
function isPrivateHost(host) {
  let h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "").replace(/\.$/, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local")) return true;
  if (h.includes(":")) {
    try { h = new URL("http://[" + h + "]").hostname.slice(1, -1); } catch { return true; }   // one spelling per address
    const v4 = h.match(/^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);           // an IPv4 address in IPv6 clothes
    if (!v4) return /^::[0-9a-f]{0,4}$/.test(h) || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h);
    const [a, b] = [parseInt(v4[1], 16), parseInt(v4[2], 16)];
    h = [a >> 8, a & 255, b >> 8, b & 255].join(".");
  }
  return net.isIP(h) === 4 && /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h);
}
/* A public name can point to a private address. This runs as the connection's
   own lookup, so the address that was checked is the one connected to. */
const checkedLookup = (lookup) => (hostname, options, cb) => lookup(hostname, { ...options, all: true }, (err, list) => {
  if (err) return cb(err);
  if (!list.length || list.some((a) => isPrivateHost(a.address))) return cb(Object.assign(new Error("private address"), { code: "EPRIVATE" }));
  if (options.all) cb(null, list); else cb(null, list[0].address, list[0].family);
});

function createCloudHandler(opts = {}) {
  const env = opts.env || process.env;
  const allowLoopback = !!opts.allowLoopbackForTests;   // only the test suite passes this
  const lookup = allowLoopback ? undefined : checkedLookup(opts.lookup || dns.lookup);

  return async function handler(req, res) {
    const B = await lib();
    const cors = () => {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Swarm-Token");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Expose-Headers", "*");
    };
    const send = (code, obj) => { if (res.headersSent) return res.end(); cors(); res.statusCode = code; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(obj)); };
    if (req.method === "OPTIONS") { cors(); res.statusCode = 204; return res.end(); }

    const url = new URL(req.url, "https://cloud.invalid");
    const route = String(url.searchParams.get("path") || url.pathname.replace(/^\/(api\/bridge|v1)\/?/, "")).replace(/^\/+|\/+$/g, "");

    const TOKEN = env.SWARM_BRIDGE_TOKEN || "";
    if (TOKEN.length < 16) return send(503, { ok: false, error: "The cloud bridge is not set up: add SWARM_BRIDGE_TOKEN (16+ characters) to this Vercel project's environment variables." });
    const got = Buffer.from(String(req.headers["x-swarm-token"] || "")), want = Buffer.from(TOKEN);
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return send(401, { ok: false, error: "Bad or missing access token." });

    const creds = B.discoverCredentials("/nonexistent-home", env);
    const allowed = new Set(B.DEFAULT_ALLOWED_HOSTS.filter((h) => allowLoopback || !isPrivateHost(h)));
    String(env.SWARM_ALLOW_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean).forEach((h) => { if (allowLoopback || !isPrivateHost(h)) allowed.add(h); });

    if (route === "hello") {
      return send(200, {
        ok: true, version: B.VERSION, cloud: true, native: false, platform: "vercel",
        allowCli: false, allowSandbox: false,
        providers: Object.keys(creds.found), searchProviders: Object.keys(creds.search),
        cli: Object.entries(creds.found).map(([p, v]) => ({ provider: p, source: "Vercel " + v.source, preview: B.redact(v.key) })),
        searchCli: Object.entries(creds.search).map(([p, v]) => ({ provider: p, source: "Vercel " + v.source, preview: B.redact(v.key) })),
        clis: [], localServers: [], continue: null, beacon: null,
        allowed: Array.from(allowed)
      });
    }

    if (route === "proxy" && req.method === "POST") {
      let payload;
      try {
        const raw = typeof req.body === "string" ? req.body
          : Buffer.isBuffer(req.body) ? req.body.toString("utf8")
          : req.body && typeof req.body === "object" ? JSON.stringify(req.body)
          : await new Promise((resolve, reject) => { let b = ""; req.on("data", (c) => { b += c; if (b.length > 25e6) { reject(new Error("too large")); req.destroy(); } }); req.on("end", () => resolve(b)); req.on("error", reject); });
        payload = JSON.parse(raw);
      } catch { return send(400, { ok: false, error: "Body was not JSON." }); }
      let target;
      try { target = new URL(payload.target); } catch { return send(400, { ok: false, error: "Bad target URL." }); }
      if (target.protocol !== "https:" && !(allowLoopback && target.protocol === "http:")) return send(400, { ok: false, error: "The cloud bridge only speaks https." });
      if (!allowLoopback && isPrivateHost(target.hostname)) return send(403, { ok: false, error: "Private and loopback addresses are not reachable from the cloud bridge. Local model servers need the Mac app." });
      if (!allowed.has(target.hostname)) return send(403, { ok: false, error: "Host not allow-listed: " + target.hostname + ". Add it to SWARM_ALLOW_HOSTS in Vercel if you meant it." });

      const headers = Object.assign({}, payload.headers || {});
      for (const k of Object.keys(headers)) if (/^(host|content-length|connection|x-forwarded-.*|x-real-ip)$/i.test(k)) delete headers[k];
      const credFor = (name, table) => {
        if (!name || !table[name]) return {};
        const hosts = B.CREDENTIAL_HOSTS[name] || [];
        if (!hosts.includes(target.hostname)) return { error: "The " + name + " credential is only sent to " + (hosts.join(", ") || "its own provider") + "." };
        return { key: table[name].key };
      };
      const m = credFor(payload.credential, creds.found);
      if (m.error) return send(403, { ok: false, error: m.error });
      if (m.key) {
        if (payload.credential === "anthropic") { headers["x-api-key"] = m.key; headers["anthropic-version"] = headers["anthropic-version"] || "2023-06-01"; }
        else headers.Authorization = "Bearer " + m.key;
      }
      const sc = credFor(payload.searchCredential, creds.search);
      if (sc.error) return send(403, { ok: false, error: sc.error });
      if (sc.key) {
        const n = payload.searchCredential;
        if (n === "serper") headers["X-API-KEY"] = sc.key; else if (n === "brave") headers["X-Subscription-Token"] = sc.key; else if (n === "exa") headers["x-api-key"] = sc.key; else headers.Authorization = "Bearer " + sc.key;
      }

      const client = target.protocol === "http:" ? http : https;
      let up;
      try {
        up = client.request({ hostname: target.hostname, port: target.port || (target.protocol === "http:" ? 80 : 443), path: target.pathname + target.search, method: payload.method || "POST", headers, lookup });
      } catch (e) { return send(400, { ok: false, error: B.unsendable(e) }); }
      await new Promise((resolve) => {
        up.on("response", (r) => {
          if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
            up.destroy(); send(502, { ok: false, error: B.redirectError(target, r.headers.location) }); return resolve();
          }
          cors();
          const h = Object.assign({}, r.headers);
          delete h["content-encoding"]; delete h["content-length"]; delete h["transfer-encoding"]; delete h["connection"]; delete h["access-control-allow-origin"]; delete h.location;
          try { res.writeHead(r.statusCode || 502, Object.assign(h, { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "*", "Cache-Control": "no-store" })); }
          catch { up.destroy(); send(502, { ok: false, error: "The provider's answer had headers that could not be passed on." }); return resolve(); }
          pipeline(r, res, () => resolve());          // streams through, SSE included, no faster than the client reads
        });
        up.on("error", (e) => {
          // Once the answer has begun, a clean end would pass a cut-off reply off as a whole one.
          if (res.headersSent) res.destroy();
          else if (e.code === "EPRIVATE") send(403, { ok: false, error: "Private and loopback addresses are not reachable from the cloud bridge, and " + target.hostname + " points to one." });
          else send(502, { ok: false, error: "Upstream failed: " + e.message });
          resolve();
        });
        res.on("close", () => { if (!res.writableFinished) up.destroy(); resolve(); });
        if (payload.body) up.write(typeof payload.body === "string" ? payload.body : JSON.stringify(payload.body));
        up.end();
      });
      return;
    }

    return send(404, { ok: false, error: "Not available in the cloud bridge. CLI agents, sandboxes, skills folders and local model servers need the Mac app (or the local bridge)." });
  };
}

module.exports = createCloudHandler();
module.exports.createCloudHandler = createCloudHandler;
module.exports.isPrivateHost = isPrivateHost;
module.exports.config = { maxDuration: 300 };
