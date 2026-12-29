/*
 * The terminal: the bridge starts pfterm.py on 127.0.0.1 and the page talks to
 * it directly. These run the real pfterm with the system python3.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { startBridge } from "../bridge/swarm-bridge.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-term-test-"));
const home = path.join(tmp, "home");
const root = path.join(tmp, "work");
fs.mkdirSync(home, { recursive: true });
const env = { PATH: process.env.PATH, HOME: home, SHELL: "/bin/bash", LANG: "C.UTF-8" };
let on, off, term;

const call = (b, p, body) => fetch(b.url + p, { method: "POST", headers: { "X-Swarm-Token": "term-test-token", "Content-Type": "application/json" }, body: JSON.stringify(body) });
const strip = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "").replace(/\r/g, "");

before(async () => {
  off = await startBridge({ port: 0, token: "term-test-token", home, env, quiet: true });
  on = await startBridge({ port: 0, token: "term-test-token", home, env, quiet: true, allowTerminal: true, terminalRoot: root });
});
after(async () => { await on?.close(); await off?.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test("the terminal is refused unless the bridge was started with it allowed", async () => {
  const r = await call(off, "/v1/terminal", { op: "start" });
  assert.equal(r.status, 403);
  assert.match((await r.json()).error, /--allow-terminal/);
  const h = await (await fetch(on.url + "/v1/hello", { headers: { "X-Swarm-Token": "term-test-token" } })).json();
  assert.equal(h.allowTerminal, true);
  assert.equal(h.terminalRoot, root);
});

test("start returns a loopback URL and a token, and the token never appears in argv", async () => {
  const r = await call(on, "/v1/terminal", { op: "start" });
  const j = await r.json();
  assert.equal(r.status, 200, j.error);
  assert.match(j.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(j.token.length >= 32);
  term = j;
  assert.equal(await (await fetch(j.url + "/health")).text(), "ok");
  // A second start reuses the running one.
  const again = await (await call(on, "/v1/terminal", { op: "start" })).json();
  assert.equal(again.url, j.url);
  if (process.platform === "linux") {
    const args = execFileSync("ps", ["-eo", "args"], { encoding: "utf8" }).split("\n").filter((l) => l.includes("pfterm.py") && l.includes(String(new URL(j.url).port)));
    assert.equal(args.length, 1, "pfterm process not found");
    assert.ok(!args[0].includes(j.token), "the token leaked into argv");
  }
  assert.equal((await fetch(j.url + "/fs/list?token=wrong-token-0000000")).status, 401);
});

test("WebSocket: a real shell computes 6*7 and reports its exit code", async () => {
  const out = await new Promise((resolve, reject) => {
    const ws = new WebSocket(term.url.replace(/^http/, "ws") + "/pty?token=" + encodeURIComponent(term.token));
    ws.binaryType = "arraybuffer";
    let buf = "", exit = null;
    const t = setTimeout(() => { ws.close(); reject(new Error("timed out: " + strip(buf).slice(-300))); }, 15000);
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "start", command: "bash", args: ["--noprofile", "--norc", "-i"], env: ["PS1=$ ", "TERM=xterm-256color"], cols: 100, rows: 30 }));
      ws.send(new TextEncoder().encode("echo $((6*7))\n"));
      setTimeout(() => ws.send(new TextEncoder().encode("exit 3\n")), 600);
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") { try { const m = JSON.parse(ev.data); if (m.type === "exit") { exit = m.code; clearTimeout(t); try { ws.close(); } catch { /* closing */ } resolve({ text: strip(buf), exit }); } } catch { /* text */ } return; }
      buf += new TextDecoder().decode(ev.data);
    };
    ws.onclose = () => { clearTimeout(t); resolve({ text: strip(buf), exit }); };   // the exit message settles it first
    ws.onerror = () => { clearTimeout(t); reject(new Error("ws error")); };
  });
  assert.match(out.text, /^42$/m, out.text);
  assert.equal(out.exit, 3);
});

test("SSE fallback: fast typing arrives in order", async () => {
  const q = "?token=" + encodeURIComponent(term.token);
  const { id } = await (await fetch(term.url + "/s" + q, { method: "POST", body: JSON.stringify({ command: "bash", args: ["--noprofile", "--norc", "-i"], env: ["PS1=$ "], cols: 80, rows: 24 }) })).json();
  assert.ok(id);
  const ac = new AbortController();
  const res = await fetch(term.url + "/s/" + id + "/out" + q, { signal: ac.signal });
  const reader = res.body.getReader();
  let text = "", raw = "";
  const reading = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += new TextDecoder().decode(value);
      const events = raw.split("\n\n"); raw = events.pop();
      for (const ev of events) { const d = ev.split("\n").find((l) => l.startsWith("data: ")); if (d) text += Buffer.from(d.slice(6), "base64").toString("utf8"); }
      if (/abcdefghij\s*\n.*abcdefghij/s.test(strip(text))) break;
    }
  })();
  for (const ch of "echo abcdefghij\n") await fetch(term.url + "/s/" + id + "/in" + q, { method: "POST", body: ch });
  await Promise.race([reading, new Promise((r) => setTimeout(r, 8000))]);
  ac.abort();
  assert.match(strip(text), /^abcdefghij$/m, strip(text).slice(-200));
  assert.equal((await fetch(term.url + "/s/" + id + q, { method: "DELETE" })).status, 200);
});

test("files: text and binary round-trip byte for byte, escapes are refused, deletes work", async () => {
  const q = "?token=" + encodeURIComponent(term.token);
  const bin = crypto.randomBytes(70000);
  const w = await fetch(term.url + "/fs/write" + q, { method: "POST", body: JSON.stringify({ files: [{ path: "a/notes.md", b64: Buffer.from("# Héllo ✓\n").toString("base64") }, { path: "blob.bin", b64: bin.toString("base64") }] }) });
  assert.deepEqual(await w.json(), { written: 2 });
  const r = await (await fetch(term.url + "/fs/read" + q, { method: "POST", body: JSON.stringify({ paths: ["a/notes.md", "blob.bin"] }) })).json();
  assert.equal(Buffer.from(r.files[0].b64, "base64").toString("utf8"), "# Héllo ✓\n");
  assert.ok(Buffer.from(r.files[1].b64, "base64").equals(bin));
  assert.ok(fs.existsSync(path.join(root, "a", "notes.md")), "files land under the terminal root");
  const esc = await fetch(term.url + "/fs/write" + q, { method: "POST", body: JSON.stringify({ files: [{ path: "../escape.txt", b64: "eA==" }] }) });
  assert.equal(esc.status, 400);
  assert.ok(!fs.existsSync(path.join(tmp, "escape.txt")));
  const list = await (await fetch(term.url + "/fs/list" + q)).json();
  assert.deepEqual(list.files.map((f) => f.path).sort(), ["a/notes.md", "blob.bin"]);
  await fetch(term.url + "/fs/write" + q, { method: "POST", body: JSON.stringify({ files: [], delete: ["blob.bin"] }) });
  assert.ok(!fs.existsSync(path.join(root, "blob.bin")));
});

test("a stream's connection is never reused for the next request", async () => {
  // The SSE reply has no length. Without "Connection: close" a client can send its next request down it, garbled.
  const q = "?token=" + encodeURIComponent(term.token);
  const { id } = await (await fetch(term.url + "/s" + q, { method: "POST", body: JSON.stringify({ command: "bash", args: ["-c", "echo done"] }) })).json();
  const out = await fetch(term.url + "/s/" + id + "/out" + q, { signal: AbortSignal.timeout(8000) });
  assert.equal(out.headers.get("connection"), "close");
  assert.match(await out.text(), /event: exit/, "the stream ends by itself once the shell has exited");
  const refused = await fetch(term.url + "/fs/write?token=wrong-token-0000000", { method: "POST", body: "{}" });
  assert.deepEqual([refused.status, refused.headers.get("connection")], [401, "close"]);
});

test("deleting a session never lets it swallow the next request (its descriptor number is reused)", async () => {
  // It was closed while its reader thread still used it; the next connection got the number, and lost its first bytes.
  const q = "?token=" + encodeURIComponent(term.token);
  const big = JSON.stringify({ files: [{ path: "reuse.bin", b64: Buffer.alloc(70000, 7).toString("base64") }] });
  for (let round = 1; round <= 60; round++) {
    const { id } = await (await fetch(term.url + "/s" + q, { method: "POST", body: JSON.stringify({ command: "bash", args: ["--norc", "-i"] }) })).json();
    const ac = new AbortController();
    const out = await fetch(term.url + "/s/" + id + "/out" + q, { signal: ac.signal });
    out.body.getReader().read().catch(() => {});
    await (await fetch(term.url + "/s/" + id + "/in" + q, { method: "POST", body: "echo hi\n" })).arrayBuffer();
    ac.abort();
    await (await fetch(term.url + "/s/" + id + q, { method: "DELETE" })).arrayBuffer();
    const w = await fetch(term.url + "/fs/write" + q, { method: "POST", body: big, signal: AbortSignal.timeout(5000) })
      .then((r) => r.json(), (e) => ({ error: e.name }));
    assert.deepEqual(w, { written: 1 }, "round " + round);
  }
  await fetch(term.url + "/fs/write" + q, { method: "POST", body: JSON.stringify({ files: [], delete: ["reuse.bin"] }) });
});

test("a large paste arrives complete while the program echoes it back (input and output flow together)", async () => {
  // Writing all the input before reading any output deadlocked: the program could not echo, so it stopped reading.
  // A raw-mode reader, because how a shell's line editor copes with a flood differs between systems.
  const data = Buffer.from(Array.from({ length: 1500 }, (_, i) => "line " + i + " " + "y".repeat(60)).join("\n"));
  const reader = "import os,tty\ntty.setraw(0); os.write(1,b'READY'); got=b''\n" +
    "while len(got)<" + data.length + ":\n d=os.read(0,4096); got+=d; os.write(1,d)\nopen('paste.bin','wb').write(got)";
  const file = path.join(root, "paste.bin");
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(term.url.replace(/^http/, "ws") + "/pty?token=" + encodeURIComponent(term.token));
    ws.binaryType = "arraybuffer";
    let seen = "", sent = false;
    const t = setTimeout(() => { ws.close(); reject(new Error("the paste stalled")); }, 20000);
    ws.onopen = () => ws.send(JSON.stringify({ type: "start", command: "python3", args: ["-c", reader], cols: 100, rows: 30 }));
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") { if (ev.data.includes('"exit"')) { clearTimeout(t); ws.close(); resolve(); } return; }
      if (!sent && (seen += new TextDecoder().decode(ev.data)).includes("READY")) { sent = true; ws.send(data); }
    };
    ws.onerror = () => { clearTimeout(t); reject(new Error("ws error")); };
  });
  const got = fs.readFileSync(file);
  assert.equal(got.length, data.length);
  assert.ok(got.equals(data), "the bytes arrived unchanged and in order");
  fs.rmSync(file);
});

test("SSE: output nobody reads is capped, with one note where the oldest was dropped", async () => {
  const q = "?token=" + encodeURIComponent(term.token);
  const { id } = await (await fetch(term.url + "/s" + q, { method: "POST", body: JSON.stringify({ command: "bash", args: ["-c", "head -c 9000000 /dev/zero | tr '\\0' x; echo LAST; echo done > flood.done"] }) })).json();
  for (let i = 0; i < 200 && !fs.existsSync(path.join(root, "flood.done")); i++) await new Promise((r) => setTimeout(r, 50));
  fs.rmSync(path.join(root, "flood.done"));
  const out = await (await fetch(term.url + "/s/" + id + "/out" + q, { signal: AbortSignal.timeout(15000) })).text();
  const text = out.split("\n\n").filter((e) => e.startsWith("data: ")).map((e) => Buffer.from(e.slice(6), "base64").toString("latin1")).join("");
  assert.ok(text.length > 3e6 && text.length < 4.3e6, "kept " + text.length + " bytes");
  assert.equal(text.split("earlier output was dropped").length - 1, 1);
  assert.match(text.slice(0, 200), /earlier output was dropped/); assert.match(text, /LAST\r\n$/);
});

test("the idle reaper counts output as activity", () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bridge", "pfterm.py");
  const py = "import sys, time, importlib.util as u\nm = u.module_from_spec(u.spec_from_file_location('pfterm', sys.argv[1])); m.__spec__.loader.exec_module(m)\n" +
    "s = m.Session({'command': '/bin/sh', 'args': ['-c', 'sleep 0.5; echo hi; sleep 3']}, '/tmp'); s.touched = 0; time.sleep(1.5)\nprint('active' if time.time() - s.touched < 60 else 'idle'); s.end()";
  const r = spawnSync("python3", ["-c", py, script], { encoding: "utf8" });
  assert.equal(r.stdout.trim(), "active", r.stderr);
});

test("stop ends pfterm", async () => {
  assert.deepEqual(await (await call(on, "/v1/terminal", { op: "stop" })).json(), { ok: true, stopped: true });
  await new Promise((r) => setTimeout(r, 300));
  await assert.rejects(fetch(term.url + "/health", { signal: AbortSignal.timeout(1500) }));
});

test("stopping while pfterm is still starting leaves no pfterm behind", async () => {
  // No delay: the stop arrives while start is still probing Python / picking a port, before pfterm exists.
  const starting = call(on, "/v1/terminal", { op: "start" });
  await call(on, "/v1/terminal", { op: "stop" });
  const r = await (await starting).json();
  await new Promise((r2) => setTimeout(r2, 500));
  const left = spawnSync("pgrep", ["-f", "pfterm.py.*" + root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")], { encoding: "utf8" }).stdout.trim();
  assert.equal(left, "", "a pfterm survived the stop: " + left + " (start said " + JSON.stringify(r) + ")");
});

test("pfterm answers at once even when reverse DNS stalls (macOS getfqdn)", async () => {
  const { spawn } = await import("node:child_process");
  const net = await import("node:net");
  const port = await new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bridge", "pfterm.py");
  // Patch getfqdn to stall for 20 s, then run pfterm as __main__.
  const boot = "import socket,time,runpy,sys; socket.getfqdn=lambda *a,**k:(time.sleep(20),'x')[1]; sys.argv=[sys.argv[1]]+sys.argv[2:]; runpy.run_path(sys.argv[0], run_name='__main__')";
  const proc = spawn("python3", ["-c", boot, script, "--host", "127.0.0.1", "--port", String(port), "--root", root], { env: { ...process.env, PFTERM_TOKEN: "x".repeat(24) }, stdio: "ignore" });
  try {
    const t0 = Date.now(); let ok = false;
    while (Date.now() - t0 < 5000 && !ok) { ok = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) }).then((r) => r.ok).catch(() => false); if (!ok) await new Promise((r) => setTimeout(r, 100)); }
    assert.ok(ok, "pfterm did not answer within 5 s while getfqdn stalled");
  } finally { proc.kill("SIGKILL"); }
});
