// pfterm's /vnc tunnel: WebSocket <-> the desktop's loopback VNC port, behind the same token.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";

const PFTERM = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bridge", "pfterm.py");
const TOKEN = "vnc-test-token-0123456789";
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
// Status of a raw WebSocket upgrade request (fetch refuses Upgrade headers).
const upgradeStatus = (url) => new Promise((resolve) => {
  const req = http.request(url, { headers: { Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13" } });
  req.on("response", (r) => { resolve(r.statusCode); r.resume(); });
  req.on("upgrade", (r, sock) => { resolve(r.statusCode); sock.destroy(); });
  req.on("error", (e) => resolve("error " + e.message)); req.end();
});
let echo, echoPort, pf, base;

async function startPfterm(vncPort) {
  const port = await freePort();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vnc-test-"));
  const proc = spawn("python3", [PFTERM, "--host", "127.0.0.1", "--port", String(port), "--root", root, "--vnc-port", String(vncPort)], { env: { ...process.env, PFTERM_TOKEN: TOKEN }, stdio: "ignore" });
  const url = "http://127.0.0.1:" + port;
  for (let i = 0; i < 100; i++) { if (await fetch(url + "/health").then((r) => r.ok).catch(() => false)) break; await new Promise((r) => setTimeout(r, 100)); }
  return { proc, url, ws: "ws://127.0.0.1:" + port };
}
const open = (url, protocols) => new Promise((resolve, reject) => {
  const ws = new WebSocket(url, protocols); ws.binaryType = "arraybuffer";
  ws.onopen = () => resolve(ws); ws.onerror = () => reject(new Error("WebSocket failed")); ws.onclose = (e) => reject(new Error("closed " + e.code));
});
const nextMessage = (ws) => new Promise((resolve) => { ws.onmessage = (e) => resolve(new Uint8Array(e.data)); });

before(async () => {
  // A fake "VNC server" that greets like RFB and then echoes.
  echo = net.createServer((s) => { s.write("RFB 003.008\n"); s.on("data", (d) => s.write(d)); }).listen(0, "127.0.0.1");
  await new Promise((r) => echo.once("listening", r));
  echoPort = echo.address().port;
  pf = await startPfterm(echoPort);
  base = pf.ws;
});
after(() => { pf?.proc.kill("SIGKILL"); echo?.close(); });

test("bytes flow both ways, and the 'binary' subprotocol is accepted", async () => {
  const ws = await open(base + "/vnc?token=" + TOKEN, ["binary"]);
  assert.equal(ws.protocol, "binary");
  assert.equal(new TextDecoder().decode(await nextMessage(ws)), "RFB 003.008\n");
  const big = new Uint8Array(200000).map((_, i) => i & 255);
  const got = []; let n = 0;
  const done = new Promise((resolve) => { ws.onmessage = (e) => { const b = new Uint8Array(e.data); got.push(b); n += b.length; if (n >= big.length) resolve(); }; });
  ws.send(big); await done;
  const all = new Uint8Array(n); let o = 0; for (const b of got) { all.set(b, o); o += b.length; }
  assert.deepEqual(all, big, "200 KB round-trips byte for byte");
  ws.close();
});

test("a wrong token is refused before anything is tunnelled", async () => {
  await assert.rejects(open(base + "/vnc?token=wrong-token-0123456789", ["binary"]));
  assert.equal(await upgradeStatus(pf.url + "/vnc?token=wrong-token-0123456789"), 401);
});

test("with no VNC server the tunnel answers 502, not a hang", async () => {
  const dead = await startPfterm(await freePort());
  try {
    assert.equal(await upgradeStatus(dead.url + "/vnc?token=" + TOKEN), 502);
  } finally { dead.proc.kill("SIGKILL"); }
});

test("against a real x11vnc on :5999 (when one is running here), the RFB greeting arrives", async (t) => {
  const up = await new Promise((r) => { const s = net.connect(5999, "127.0.0.1", () => { s.destroy(); r(true); }).on("error", () => r(false)); });
  if (!up) return t.skip("no VNC server on 127.0.0.1:5999");
  const real = await startPfterm(5999);
  try {
    const ws = await open(real.ws + "/vnc?token=" + TOKEN, ["binary"]);
    assert.match(new TextDecoder().decode(await nextMessage(ws)), /^RFB 003\.00\d\n$/);
    ws.close();
  } finally { real.proc.kill("SIGKILL"); }
});

test("swarm-desktop.sh install succeeds without an X server running (it starts nothing)", { skip: process.platform !== "linux" }, () => {
  // Stand-ins for every tool it looks for, so nothing real is installed or started.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "desk-install-"));
  const bin = path.join(tmp, "bin");
  fs.mkdirSync(bin);
  for (const n of ["Xvfb", "x11vnc", "xdotool", "import", "xprop", "xfwm4", "xfce4-terminal", "dpkg", "chromium", "xdg-mime", "gio"]) fs.writeFileSync(path.join(bin, n), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  for (const n of ["apt-get", "sudo"]) fs.writeFileSync(path.join(bin, n), "#!/bin/sh\necho 'the test must not install' >&2; exit 9\n", { mode: 0o755 });
  const script = path.join(path.dirname(PFTERM), "swarm-desktop.sh");
  const r = spawnSync("bash", [script, "install"], { env: { PATH: bin + path.delimiter + "/usr/bin:/bin", HOME: tmp, SWARM_DISPLAY: "57" }, encoding: "utf8", timeout: 30000 });
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /DESKTOP_INSTALLED\s*$/);
});
