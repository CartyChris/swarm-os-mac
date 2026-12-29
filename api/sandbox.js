/*
 * SWARM OS cloud sandbox: gives the hosted web app a real Linux machine.
 *
 * POST /api/sandbox {action, ...}
 *   unlock {code}          → sets a signed, HttpOnly cookie for 12 hours
 *   create {minutes, keep, vcpus}
 *                          → {name, bridge, bridgeToken, ports, keep, timeoutMs}
 *   resume {name, minutes} → same shape; restarts a kept sandbox
 *   status {name}          → {status}            (fails unless it is running)
 *   shell  {name}          → {url, token}        (Vercel's PTY WebSocket)
 *   extend {name, minutes} → {remainingMs}
 *   stop   {name}          → {}             (a kept sandbox saves its disk)
 *   destroy {name}         → {}             (deletes it and its snapshots)
 *
 * create starts a Vercel Sandbox (Firecracker microVM), writes pfterm.py into
 * it and runs it on an exposed port with a fresh random token, so the page
 * talks to it exactly as it talks to a local pfterm: PTY over WebSocket/SSE
 * plus /fs/* confined to /vercel/sandbox/project, and /vnc for the desktop
 * (VNC itself listens on loopback inside the machine, never on a public port).
 *
 * Vercel sandboxes keep their disk by default, which bills for snapshot
 * storage, so a sandbox is throwaway unless the user asked to keep it.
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
const PORTS = [PORT, 3000, 5173, 8000];          // the bridge, then dev-server previews
const KEEP_MS = 14 * 86400000;                    // a kept disk expires after two weeks unused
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
    if (i > 0 && part.slice(0, i).trim() === name) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return ""; }   // broken encoding: not our cookie
    }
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
  // Both limits live in this instance's memory. Vercel may run several, each with its own count, so they
  // slow guessing down but do not cap it: the access code's length is the real protection.
  const failures = new Map();          // ip → {n, until}
  const creates = new Map();           // ip → [timestamps]

  const ipOf = (req) => String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "?").split(",")[0].trim();
  const domainOf = (box, port) => { const d = String(box.domain(port)); return (/^https?:\/\//.test(d) ? d : "https://" + d).replace(/\/+$/, ""); };

  // Start pfterm with a fresh token and wait until it is that pfterm answering.
  const startBridge = async (box) => {
    const bridgeToken = crypto.randomBytes(24).toString("base64url");
    await box.runCommand({ cmd: "mkdir", args: ["-p", ROOT] });
    await box.writeFiles([{ path: "/vercel/sandbox/pfterm.py", content: Buffer.from(pftermSource()) }]);
    // A sandbox that is already running still holds the port with the old token.
    await box.runCommand({ cmd: "sh", args: ["-c", "pkill -f '[p]fterm\\.py' && sleep 0.5 || true"] });
    await box.runCommand({ cmd: "python3", args: ["/vercel/sandbox/pfterm.py", "--host", "0.0.0.0", "--port", String(PORT), "--root", ROOT], cwd: ROOT, env: { PFTERM_TOKEN: bridgeToken }, detached: true });
    const bridge = domainOf(box, PORT);
    const deadline = now() + healthWaitMs;
    for (;;) {
      const ok = await fetchImpl(bridge + "/fs/list?max=1", { headers: { "x-pfterm-token": bridgeToken } }).then((r) => r.ok).catch(() => false);
      if (ok) break;
      if (now() > deadline) throw new Error("The sandbox started but its terminal server did not answer.");
      await new Promise((r) => setTimeout(r, 500));
    }
    const ports = {};
    for (const p of PORTS) { try { ports[p] = domainOf(box, p); } catch { /* port not routed */ } }
    return { bridge, bridgeToken, ports };
  };

  // Creating and resuming both start a machine that bills.
  const startAllowed = (ip) => {
    const recent = (creates.get(ip) || []).filter((t) => t > now() - 3600000);
    if (recent.length >= 10) return false;
    creates.set(ip, [...recent, now()]);
    return true;
  };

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
          if (!startAllowed(ip)) return send(429, { ok: false, error: "Ten sandbox starts in an hour is the limit. Reuse or stop one first." });
          const minutes = clampMinutes(body.minutes, 30);
          const keep = body.keep === true;
          const name = PREFIX + crypto.randomBytes(8).toString("hex");
          const box = await Sandbox.create({
            name, ports: PORTS, timeout: minutes * 60000, resources: { vcpus: body.vcpus === 4 ? 4 : 2 }, persistent: keep,
            ...(keep ? { snapshotExpiration: KEEP_MS, keepLastSnapshots: { count: 1, expiration: KEEP_MS, deleteEvicted: true } } : {}),
          });
          try {
            return send(200, { ok: true, name, keep, ...(await startBridge(box)), timeoutMs: minutes * 60000 });
          } catch (e) {
            // Nothing of value is on it yet: stop the billing and leave no disk behind.
            await Promise.resolve(box.stop()).catch(() => {});
            await Promise.resolve(box.delete?.({ deleteOrphanSnapshots: true })).catch(() => {});
            throw e;
          }
        }
        case "resume": {
          const box = await getBox(Sandbox, body.name);
          const running = box.status === "running";
          if (!running && !box.persistent) return send(410, { ok: false, error: "That sandbox was not kept, so its disk is gone." });
          if (!running && !startAllowed(ip)) return send(429, { ok: false, error: "Ten sandbox starts in an hour is the limit. Try again later." });
          const minutes = clampMinutes(body.minutes, 30);
          if (!running) await box.update({ timeout: minutes * 60000, resources: { vcpus: body.vcpus === 4 ? 4 : 2 } });
          try {
            const started = await startBridge(box);
            const left = box.expiresAt ? new Date(box.expiresAt).getTime() - now() : 0;
            return send(200, { ok: true, name: body.name, keep: !!box.persistent, ...started, timeoutMs: left > 0 ? left : minutes * 60000 });
          } catch (e) {
            // The disk is the user's work: stop (which saves it), never delete.
            await Promise.resolve(box.stop()).catch(() => {});
            throw e;
          }
        }
        case "status": {
          const box = await getBox(Sandbox, body.name);
          const status = String(box.status || "unknown");
          if (status !== "running") return send(410, { ok: false, status, keep: !!box.persistent, error: "The sandbox is " + status + "." });
          return send(200, { ok: true, status, keep: !!box.persistent });
        }
        case "shell":
        case "extend": {
          const box = await getBox(Sandbox, body.name);
          // Calling into a stopped kept sandbox would silently start (and bill) it again.
          if (box.status !== "running") return send(410, { ok: false, error: "The sandbox is " + String(box.status || "gone") + "." });
          if (action === "shell") { const { url, token } = await box.openInteractive(); return send(200, { ok: true, url, token }); }
          const ms = clampMinutes(body.minutes, 15) * 60000;
          await box.extendTimeout(ms);
          return send(200, { ok: true, remainingMs: ms });
        }
        case "stop": {
          const box = await getBox(Sandbox, body.name);
          if (box.status === "running") await box.stop();
          return send(200, { ok: true });
        }
        case "destroy": {
          const box = await getBox(Sandbox, body.name);
          await box.delete({ deleteOrphanSnapshots: true });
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
