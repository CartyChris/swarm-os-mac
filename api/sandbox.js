/*
 * SWARM OS cloud sandbox: gives the hosted web app a real Linux machine.
 *
 * POST /api/sandbox {action, ...}
 *   unlock {code}          → sets a signed, HttpOnly cookie for 12 hours
 *   create {minutes}       → {name, bridge, bridgeToken, timeoutMs}
 *   status {name}          → {status}            (fails unless it is running)
 *   shell  {name}          → {url, token}        (Vercel's PTY WebSocket)
 *   extend {name, minutes} → {remainingMs}
 *   stop   {name}          → {}
 *
 * create starts a Vercel Sandbox (Firecracker microVM), writes pfterm.py into
 * it and runs it on an exposed port with a fresh random token, so the page
 * talks to it exactly as it talks to a local pfterm: PTY over WebSocket/SSE
 * plus /fs/* confined to /vercel/sandbox/project.
 *
 * Who may use it: anyone holding SWARM_SANDBOX_CODE (or SWARM_BRIDGE_TOKEN
 * when no separate code is set). The code is checked once, then a cookie
 * signed with it stands in. Requests must come from this site (Origin check),
 * and only sandboxes this route created (name prefix) can be touched.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const PORT = 8080;
const ROOT = "/vercel/sandbox/project";
const PREFIX = "swarmos-";
const COOKIE = "swarm_sbx";
const COOKIE_TTL_S = 12 * 3600;
const MIN_MINUTES = 5, MAX_MINUTES = 45;

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();
const sign = (secret, msg) => crypto.createHmac("sha256", secret).update(msg).digest("base64url");
const clampMinutes = (m, dflt) => Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, Math.round(Number(m) || dflt)));

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return "";
}

function cookieValid(secret, value, now) {
  const [exp, mac] = String(value || "").split(".");
  if (!exp || !mac || !/^\d+$/.test(exp) || Number(exp) * 1000 < now) return false;
  const want = Buffer.from(sign(secret, "unlock." + exp)), got = Buffer.from(mac);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

function readJson(req, limit = 16384) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error("Request too large."), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on("end", () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); } catch { reject(Object.assign(new Error("Body is not JSON."), { code: 400 })); } });
    req.on("error", reject);
  });
}

function sameOrigin(req) {
  const origin = String(req.headers.origin || "");
  if (!origin) return false;
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim().toLowerCase();
  try { return new URL(origin).host.toLowerCase() === host; } catch { return false; }
}

function createSandboxHandler(opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || Date.now;
  const loadSdk = opts.sdk ? async () => opts.sdk : async () => require("@vercel/sandbox");
  const fetchImpl = opts.fetch || globalThis.fetch;
  const healthWaitMs = opts.healthWaitMs ?? 30000;
  const pftermSource = () => opts.pfterm ?? fs.readFileSync(path.join(__dirname, "..", "bridge", "pfterm.py"));
  const failures = new Map();          // ip → {n, until}: best effort, per instance
  const creates = new Map();           // ip → [timestamps]

  const ipOf = (req) => String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "?").split(",")[0].trim();
  const getBox = async (Sandbox, name) => {
    if (typeof name !== "string" || !name.startsWith(PREFIX) || !/^[a-z0-9-]{9,64}$/.test(name)) throw Object.assign(new Error("Unknown sandbox."), { code: 404 });
    try { return await Sandbox.get({ name }); } catch { throw Object.assign(new Error("That sandbox no longer exists."), { code: 404 }); }
  };

  return async function handler(req, res) {
    const send = (code, obj, headers = {}) => {
      if (res.headersSent) return res.end();
      res.statusCode = code;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "no-store");
      for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      res.end(JSON.stringify(obj));
    };
    if (req.method !== "POST") return send(405, { ok: false, error: "POST only." }, { Allow: "POST" });
    if (!sameOrigin(req)) return send(403, { ok: false, error: "Cross-site requests are refused." });

    const secret = String(env.SWARM_SANDBOX_CODE || env.SWARM_BRIDGE_TOKEN || "");
    if (secret.length < 8) return send(503, { ok: false, error: "The cloud sandbox is not set up: add SWARM_SANDBOX_CODE (8+ characters) or SWARM_BRIDGE_TOKEN to this Vercel project's environment variables." });

    let body;
    try { body = await readJson(req); } catch (e) { return send(e.code || 400, { ok: false, error: e.message }); }
    const action = String(body.action || "");
    const ip = ipOf(req);

    if (action === "unlock") {
      const f = failures.get(ip);
      if (f && f.n >= 5 && f.until > now()) return send(429, { ok: false, error: "Too many wrong codes. Try again in a few minutes." });
      if (!crypto.timingSafeEqual(sha(body.code || ""), sha(secret))) {
        const n = (f && f.until > now() ? f.n : 0) + 1;
        failures.set(ip, { n, until: now() + 10 * 60000 });
        return send(401, { ok: false, error: "That access code is wrong." });
      }
      failures.delete(ip);
      const exp = Math.floor(now() / 1000) + COOKIE_TTL_S;
      const cookie = `${COOKIE}=${exp}.${sign(secret, "unlock." + exp)}; Path=/api/sandbox; Max-Age=${COOKIE_TTL_S}; HttpOnly; Secure; SameSite=Strict`;
      return send(200, { ok: true, expiresAt: exp * 1000 }, { "Set-Cookie": cookie });
    }

    if (!cookieValid(secret, readCookie(req, COOKIE), now())) return send(401, { ok: false, error: "The cloud sandbox is locked: enter the access code first." });

    try {
      const { Sandbox } = await loadSdk();
      switch (action) {
        case "create": {
          const recent = (creates.get(ip) || []).filter((t) => t > now() - 3600000);
          if (recent.length >= 6) return send(429, { ok: false, error: "Six sandboxes in an hour is the limit. Reuse or stop one first." });
          creates.set(ip, [...recent, now()]);
          const minutes = clampMinutes(body.minutes, 30);
          const bridgeToken = crypto.randomBytes(24).toString("base64url");
          const name = PREFIX + crypto.randomBytes(8).toString("hex");
          const box = await Sandbox.create({ name, ports: [PORT], timeout: minutes * 60000, resources: { vcpus: 2 } });
          try {
            await box.runCommand({ cmd: "mkdir", args: ["-p", ROOT] });
            await box.writeFiles([{ path: "/vercel/sandbox/pfterm.py", content: Buffer.from(pftermSource()) }]);
            await box.runCommand({ cmd: "python3", args: ["/vercel/sandbox/pfterm.py", "--host", "0.0.0.0", "--port", String(PORT), "--root", ROOT], cwd: ROOT, env: { PFTERM_TOKEN: bridgeToken }, detached: true });
            let bridge = String(box.domain(PORT));
            if (!/^https?:\/\//.test(bridge)) bridge = "https://" + bridge;
            bridge = bridge.replace(/\/+$/, "");
            const deadline = now() + healthWaitMs;
            for (;;) {
              const ok = await fetchImpl(bridge + "/health").then((r) => r.ok).catch(() => false);
              if (ok) break;
              if (now() > deadline) throw new Error("The sandbox started but its terminal server did not answer.");
              await new Promise((r) => setTimeout(r, 500));
            }
            return send(200, { ok: true, name, bridge, bridgeToken, timeoutMs: minutes * 60000 });
          } catch (e) {
            await Promise.resolve(box.stop()).catch(() => {});
            throw e;
          }
        }
        case "status": {
          const box = await getBox(Sandbox, body.name);
          const status = String(box.status || "unknown");
          if (status !== "running") return send(410, { ok: false, status, error: "The sandbox is " + status + "." });
          return send(200, { ok: true, status });
        }
        case "shell": {
          const box = await getBox(Sandbox, body.name);
          const { url, token } = await box.openInteractive();
          return send(200, { ok: true, url, token });
        }
        case "extend": {
          const box = await getBox(Sandbox, body.name);
          const ms = clampMinutes(body.minutes, 15) * 60000;
          await box.extendTimeout(ms);
          return send(200, { ok: true, remainingMs: ms });
        }
        case "stop": {
          const box = await getBox(Sandbox, body.name);
          await box.stop();
          return send(200, { ok: true });
        }
        default:
          return send(400, { ok: false, error: "Unknown action." });
      }
    } catch (e) {
      const code = e.code >= 400 && e.code < 600 ? e.code : 502;
      return send(code, { ok: false, error: String(e.message || e).slice(0, 300) });
    }
  };
}

module.exports = createSandboxHandler();
module.exports.createSandboxHandler = createSandboxHandler;
module.exports.config = { maxDuration: 60 };
