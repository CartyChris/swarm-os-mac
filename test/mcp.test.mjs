/*
 * The bridge's MCP endpoint, spoken to the way Claude Code / Codex / Gemini
 * CLI speak to it: JSON-RPC over POST /mcp with a bearer token.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBridge } from "../bridge/swarm-bridge.mjs";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-mcp-"));
const ws = path.join(home, "work");
let on, off;

const rpc = async (b, msg, { token = "mcp-token", origin } = {}) => {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  if (token) headers.Authorization = "Bearer " + token;
  if (origin) headers.Origin = origin;
  const r = await fetch(b.url + "/mcp", { method: "POST", headers, body: typeof msg === "string" ? msg : JSON.stringify(msg) });
  const text = await r.text();
  let body = null; try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: r.status, body };
};
let n = 0;
const call = (b, name, args) => rpc(b, { jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } }).then((r) => r.body.result);
const textOf = (res) => JSON.parse(res.content[0].text);

before(async () => {
  const env = { PATH: process.env.PATH, HOME: home };
  on = await startBridge({ port: 0, token: "mcp-token", home, env, quiet: true, allowTerminal: true, terminalRoot: ws, detectLocalServers: async () => [] });
  off = await startBridge({ port: 0, token: "mcp-token", home, env, quiet: true, detectLocalServers: async () => [] });
});
after(async () => { await on?.close(); await off?.close(); fs.rmSync(home, { recursive: true, force: true }); });

test("initialize, notifications and tools/list follow the protocol", async () => {
  const init = await rpc(on, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.protocolVersion, "2025-06-18");
  assert.equal(init.body.result.serverInfo.name, "swarm-os");
  assert.ok(init.body.result.capabilities.tools);
  // An unknown version gets one the server supports.
  const old = await rpc(on, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
  assert.match(old.body.result.protocolVersion, /^\d{4}-\d{2}-\d{2}$/);
  const note = await rpc(on, { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(note.status, 202);
  const list = await rpc(on, { jsonrpc: "2.0", id: 3, method: "tools/list" });
  const names = list.body.result.tools.map((t) => t.name);
  for (const t of ["swarm_status", "swarm_save_progress", "swarm_read_progress", "swarm_run_command", "swarm_write_file", "swarm_read_file", "swarm_list_files"]) assert.ok(names.includes(t), t);
  assert.ok(!names.includes("swarm_browser"), "browser tool listed while the browser is off");
  for (const t of list.body.result.tools) { assert.equal(t.inputSchema.type, "object"); assert.ok(t.description.length > 20); assert.ok(t.annotations); }
  const bad = await rpc(on, { jsonrpc: "2.0", id: 4, method: "nope/nothing" });
  assert.equal(bad.body.error.code, -32601);
  const parse = await rpc(on, "{not json");
  assert.equal(parse.body.error.code, -32700);
  assert.equal((await rpc(on, [{ jsonrpc: "2.0", id: 5, method: "ping" }])).status, 400);
  assert.deepEqual((await rpc(on, { jsonrpc: "2.0", id: 6, method: "ping" })).body.result, {});
});

test("refused without the token, from a web origin, and for GET", async () => {
  assert.equal((await rpc(on, { jsonrpc: "2.0", id: 1, method: "ping" }, { token: "" })).status, 401);
  assert.equal((await rpc(on, { jsonrpc: "2.0", id: 1, method: "ping" }, { token: "wrong-token" })).status, 401);
  assert.equal((await rpc(on, { jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://evil.example" })).status, 403);
  const g = await fetch(on.url + "/mcp", { headers: { Authorization: "Bearer mcp-token" } });
  assert.equal(g.status, 405);
});

test("shell and files work inside the workspace and nowhere else", async () => {
  const r = await call(on, "swarm_run_command", { command: "echo $((6*7)); pwd" });
  const out = textOf(r);
  assert.equal(out.exitCode, 0);
  assert.match(out.stdout, /^42\n/);
  assert.equal(fs.realpathSync(out.stdout.trim().split("\n")[1]), fs.realpathSync(ws));
  const failed = await call(on, "swarm_run_command", { command: "exit 3" });
  assert.equal(failed.isError, true); assert.equal(textOf(failed).exitCode, 3);
  const slow = await call(on, "swarm_run_command", { command: "sleep 5", timeout_sec: 1 });
  assert.equal(textOf(slow).timedOut, true);
  assert.equal(textOf(await call(on, "swarm_write_file", { path: "notes/plan.md", content: "héllo ✓" })).bytes, Buffer.byteLength("héllo ✓"));
  assert.equal(textOf(await call(on, "swarm_read_file", { path: "notes/plan.md" })).content, "héllo ✓");
  assert.ok(textOf(await call(on, "swarm_list_files", { path: "notes" })).items.some((i) => i.name === "plan.md" && i.kind === "file"));
  const esc = await call(on, "swarm_read_file", { path: "../../etc/passwd" });
  assert.equal(esc.isError, true); assert.match(esc.content[0].text, /leaves the workspace/);
  fs.symlinkSync("/etc", path.join(ws, "etc-link"));
  const viaLink = await call(on, "swarm_read_file", { path: "etc-link/hostname" });
  assert.equal(viaLink.isError, true); assert.match(viaLink.content[0].text, /through a link/);
  const cwdEsc = await call(on, "swarm_run_command", { command: "pwd", cwd: "../.." });
  assert.equal(cwdEsc.isError, true);
});

test("progress notes are shared between CLI agents and the app", async () => {
  await call(on, "swarm_save_progress", { agent: "claude-code", task: "Port the parser", done: "lexer.ts written", next: "write parser.ts", files: ["src/lexer.ts"] });
  const p = await fetch(on.url + "/v1/progress", { method: "POST", headers: { "X-Swarm-Token": "mcp-token", "Content-Type": "application/json" }, body: JSON.stringify({ agent: "SWARM coder", task: "Port the parser", done: "tests drafted", next: "run them" }) });
  assert.equal(p.status, 200);
  const notes = textOf(await call(on, "swarm_read_progress", { filter: "parser" }));
  assert.deepEqual(notes.map((x) => [x.agent, x.source]), [["SWARM coder", "app"], ["claude-code", "mcp"]]);
  const viaApp = await (await fetch(on.url + "/v1/progress?limit=1", { headers: { "X-Swarm-Token": "mcp-token" } })).json();
  assert.equal(viaApp.notes.length, 1);
  assert.equal((await fetch(on.url + "/v1/progress")).status, 401);
  const st = textOf(await call(on, "swarm_status", {}));
  assert.equal(st.shell, true); assert.equal(st.recentProgress.length, 2);
});

test("with the terminal off, the shell tools do not exist", async () => {
  const names = (await rpc(off, { jsonrpc: "2.0", id: 1, method: "tools/list" })).body.result.tools.map((t) => t.name);
  assert.deepEqual(names.sort(), ["swarm_read_progress", "swarm_save_progress", "swarm_status"]);
  const r = await call(off, "swarm_run_command", { command: "id" });
  assert.equal(r.isError, true); assert.match(r.content[0].text, /Allow Terminal/);
});

test("a file cannot be written through a dangling link out of the workspace", async () => {
  const outside = path.join(home, "outside"); fs.mkdirSync(outside);
  fs.symlinkSync(path.join(outside, "new"), path.join(ws, "dangling"));
  fs.symlinkSync(path.join(outside, "newdir"), path.join(ws, "dangling-dir"));
  for (const p of ["dangling", "dangling-dir/x.txt"]) {
    const r = await call(on, "swarm_write_file", { path: p, content: "ESC" });
    assert.equal(r.isError, true, p); assert.match(r.content[0].text, /through a link/);
  }
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("swarm_run_command stops with its client, and with the bridge", { skip: process.platform === "win32" }, async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const pidIn = async (f) => { for (let i = 0; i < 60; i++) { try { const n = Number(fs.readFileSync(path.join(ws, f), "utf8")); if (n) return n; } catch { /* not yet */ } await wait(50); } throw new Error("no " + f); };
  const gone = async (pid) => { for (let i = 0; i < 60; i++) { try { process.kill(pid, 0); if (/^State:\sZ/m.test(fs.readFileSync("/proc/" + pid + "/status", "utf8"))) return true; } catch (e) { if (e.code === "ESRCH") return true; } await wait(50); } return false; };
  const ctl = new AbortController();
  const run = (b, command, signal) => fetch(b.url + "/mcp", { method: "POST", signal, headers: { Authorization: "Bearer mcp-token" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "swarm_run_command", arguments: { command } } }) }).catch(() => {});
  run(on, "sleep 300 & echo $! > left.pid; wait", ctl.signal);
  const left = await pidIn("left.pid"); ctl.abort();
  assert.equal(await gone(left), true, "the command outlived its client");
  const b = await startBridge({ port: 0, token: "mcp-token", home, env: { PATH: process.env.PATH, HOME: home }, quiet: true, allowTerminal: true, terminalRoot: ws, detectLocalServers: async () => [] });
  run(b, "sleep 300 & echo $! > closed.pid; wait");
  const closed = await pidIn("closed.pid"); await b.close();
  assert.equal(await gone(closed), true, "the command outlived the bridge");
});
