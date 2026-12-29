// Cloud sandbox route (api/sandbox.js) against a stub of the @vercel/sandbox SDK.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createSandboxHandler } = require("../api/sandbox.js");

function stubSdk() {
  const boxes = new Map();
  const log = [];
  class Box {
    constructor(p) { this.name = p.name; this.params = p; this.persistent = p.persistent !== false; this.status = "running"; this.commands = []; this.files = []; }
    // Like the real SDK, calling into a stopped persistent sandbox resumes it.
    async runCommand(c) { if (this.status !== "running") { this.status = "running"; log.push(["resume", this.name]); } this.commands.push(c); return { exitCode: 0 }; }
    async update(p) { log.push(["update", this.name, p]); }
    async delete(o) { this.status = "deleted"; boxes.delete(this.name); log.push(["delete", this.name, o]); }
    async writeFiles(f) { this.files.push(...f); }
    domain(port) { return `sb-${this.name}-${port}.vercel.run`; }
    async openInteractive() { return { url: "wss://pty.example/" + this.name, token: "pty-token" }; }
    async extendTimeout(ms) { log.push(["extend", this.name, ms]); }
    async stop() { this.status = "stopped"; log.push(["stop", this.name]); }
  }
  const Sandbox = {
    async create(p) { const b = new Box(p); boxes.set(p.name, b); log.push(["create", p]); return b; },
    async get({ name }) { const b = boxes.get(name); if (!b) throw new Error("not found"); return b; },
  };
  return { sdk: { Sandbox }, boxes, log };
}

async function serve(opts) {
  const handler = createSandboxHandler(opts);
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = "";
  const call = async (body, { origin = base, raw = false, method = "POST" } = {}) => {
    const headers = { "Content-Type": "application/json" };
    if (origin) headers.Origin = origin;
    if (cookie) headers.Cookie = cookie;
    const r = await fetch(base + "/api/sandbox", { method, headers, body: method === "POST" ? (raw ? body : JSON.stringify(body)) : undefined });
    const set = r.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: r.status, json: await r.json(), setCookie: set };
  };
  return { call, close: () => server.close(), setCookie: (c) => { cookie = c; } };
}

const ENV = { SWARM_SANDBOX_CODE: "open-sesame-123" };

test("refuses when not configured, cross-site, or not POST", async () => {
  const s = await serve({ env: {}, ...stubSdk() });
  try {
    assert.equal((await s.call({ action: "create" })).status, 503);
  } finally { s.close(); }
  const t = await serve({ env: ENV, ...stubSdk() });
  try {
    assert.equal((await t.call({ action: "unlock", code: ENV.SWARM_SANDBOX_CODE }, { origin: "https://evil.example" })).status, 403);
    assert.equal((await t.call({ action: "unlock", code: ENV.SWARM_SANDBOX_CODE }, { origin: "" })).status, 403);
    assert.equal((await t.call(null, { method: "GET" })).status, 405);
    assert.equal((await t.call("{not json", { raw: true })).status, 400);
  } finally { t.close(); }
});

test("unlock gates every action; wrong codes are rate limited; forged cookies fail", async () => {
  const { sdk, log } = stubSdk();
  const s = await serve({ env: ENV, sdk, fetch: async () => ({ ok: true }) });
  try {
    assert.equal((await s.call({ action: "create" })).status, 401);
    assert.equal(log.length, 0, "nothing created while locked");
    s.setCookie("swarm_sbx=99999999999.forged");
    assert.equal((await s.call({ action: "create" })).status, 401);
    s.setCookie("");
    for (let i = 0; i < 5; i++) assert.equal((await s.call({ action: "unlock", code: "wrong" })).status, 401);
    assert.equal((await s.call({ action: "unlock", code: ENV.SWARM_SANDBOX_CODE })).status, 429, "locked out after 5 misses even with the right code");
  } finally { s.close(); }

  const t = await serve({ env: ENV, sdk, fetch: async () => ({ ok: true }) });
  try {
    const u = await t.call({ action: "unlock", code: ENV.SWARM_SANDBOX_CODE });
    assert.equal(u.status, 200);
    assert.match(u.setCookie, /HttpOnly/); assert.match(u.setCookie, /SameSite=Strict/); assert.match(u.setCookie, /Secure/);
  } finally { t.close(); }
});

test("cookie expires", async () => {
  let clock = Date.now();
  const s = await serve({ env: ENV, ...stubSdk(), now: () => clock, fetch: async () => ({ ok: true }) });
  try {
    await s.call({ action: "unlock", code: ENV.SWARM_SANDBOX_CODE });
    assert.equal((await s.call({ action: "status", name: "swarmos-0000000000000000" })).status, 404);
    clock += 13 * 3600 * 1000;
    assert.equal((await s.call({ action: "status", name: "swarmos-0000000000000000" })).status, 401);
  } finally { s.close(); }
});

test("create starts pfterm with a fresh token and waits for health; lifecycle actions work", async () => {
  const { sdk, boxes, log } = stubSdk();
  let healthCalls = 0; const tokens = [];
  const fetchStub = async (url, o) => { healthCalls++; assert.match(url, /^https:\/\/sb-swarmos-[0-9a-f]{16}-8080\.vercel\.run\/fs\/list\?max=1$/); tokens.push(o.headers["x-pfterm-token"]); return { ok: healthCalls >= 2 }; };
  const s = await serve({ env: ENV, sdk, fetch: fetchStub, pfterm: "print('pfterm')" });
  try {
    await s.call({ action: "unlock", code: ENV.SWARM_SANDBOX_CODE });
    const c = await s.call({ action: "create", minutes: 500 });
    assert.equal(c.status, 200, JSON.stringify(c.json));
    const { name, bridge, bridgeToken, timeoutMs } = c.json;
    assert.match(name, /^swarmos-[0-9a-f]{16}$/);
    assert.equal(bridge, `https://sb-${name}-8080.vercel.run`);
    assert.ok(bridgeToken.length >= 24);
    assert.equal(timeoutMs, 45 * 60000, "minutes are clamped");
    assert.equal(healthCalls, 2);
    assert.equal(tokens[1], bridgeToken, "health is checked with the new token, so an old bridge cannot pass for it");
    assert.equal(c.json.keep, false);
    assert.deepEqual(Object.keys(c.json.ports), ["3000", "5173", "8000", "8080"]);
    const box = boxes.get(name);
    assert.deepEqual(box.params.ports, [8080, 3000, 5173, 8000]);
    assert.equal(box.params.persistent, false, "throwaway unless asked: a kept disk bills");
    assert.equal(box.params.resources.vcpus, 2);
    assert.equal(box.files[0].path, "/vercel/sandbox/pfterm.py");
    const run = box.commands.find((x) => x.cmd === "python3");
    assert.equal(run.detached, true);
    assert.equal(run.env.PFTERM_TOKEN, bridgeToken, "token passed by env, not argv");
    assert.ok(!run.args.includes(bridgeToken));
    assert.deepEqual(run.args.slice(-2), ["--root", "/vercel/sandbox/project"]);

    assert.deepEqual((await s.call({ action: "status", name })).json, { ok: true, status: "running", keep: false });
    assert.deepEqual((await s.call({ action: "shell", name })).json, { ok: true, url: "wss://pty.example/" + name, token: "pty-token" });
    assert.equal((await s.call({ action: "extend", name, minutes: 15 })).json.remainingMs, 15 * 60000);
    assert.equal((await s.call({ action: "stop", name })).status, 200);
    assert.equal((await s.call({ action: "status", name })).status, 410);
    assert.equal((await s.call({ action: "resume", name })).status, 410, "a throwaway sandbox cannot come back");
    assert.equal((await s.call({ action: "shell", name })).status, 410);
    assert.ok(log.some((l) => l[0] === "stop" && l[1] === name));
    // Only sandboxes this route made can be touched.
    assert.equal((await s.call({ action: "stop", name: "someone-elses-box" })).status, 404);
    assert.equal((await s.call({ action: "nope" })).status, 400);
  } finally { s.close(); }
});

test("a sandbox whose terminal never answers is stopped, not leaked", async () => {
  const { sdk, log } = stubSdk();
  const s = await serve({ env: ENV, sdk, fetch: async () => ({ ok: false }), healthWaitMs: 0, pfterm: "" });
  try {
    await s.call({ action: "unlock", code: ENV.SWARM_SANDBOX_CODE });
    const c = await s.call({ action: "create" });
    assert.equal(c.status, 502);
    assert.match(c.json.error, /did not answer/);
    assert.ok(log.some((l) => l[0] === "stop"), "stopped after failure");
  } finally { s.close(); }
});

test("a kept sandbox: saved on stop, resumed with a new token, and deleted with its snapshots", async () => {
  const { sdk, boxes, log } = stubSdk();
  const s = await serve({ env: ENV, sdk, fetch: async () => ({ ok: true }), pfterm: "" });
  try {
    await s.call({ action: "unlock", code: ENV.SWARM_SANDBOX_CODE });
    const c = await s.call({ action: "create", keep: true, vcpus: 4 });
    assert.equal(c.json.keep, true);
    const { name, bridgeToken } = c.json, box = boxes.get(name);
    assert.equal(box.params.persistent, true);
    assert.equal(box.params.resources.vcpus, 4);
    assert.equal(box.params.keepLastSnapshots.count, 1, "one snapshot, not a growing pile");
    assert.ok(box.params.snapshotExpiration > 0);

    await s.call({ action: "stop", name });
    // Status, shell and extend must not wake it.
    for (const action of ["status", "shell", "extend"]) assert.equal((await s.call({ action, name })).status, 410, action);
    assert.ok(!log.some((l) => l[0] === "resume"));

    const r = await s.call({ action: "resume", name, minutes: 20 });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.notEqual(r.json.bridgeToken, bridgeToken);
    assert.equal(r.json.timeoutMs, 20 * 60000);
    assert.equal(log.find((l) => l[0] === "update")[2].timeout, 20 * 60000);
    assert.ok(log.some((l) => l[0] === "resume"));
    assert.ok(box.commands.some((x) => x.cmd === "sh" && /pkill/.test(x.args[1])), "the old bridge is stopped first");

    assert.equal((await s.call({ action: "destroy", name })).status, 200);
    assert.deepEqual(log.find((l) => l[0] === "delete")[2], { deleteOrphanSnapshots: true });
    assert.equal((await s.call({ action: "resume", name })).status, 404);
    assert.equal((await s.call({ action: "destroy", name: "someone-elses-box" })).status, 404);
  } finally { s.close(); }
});

test("a failed resume stops the sandbox but never deletes the user's disk", async () => {
  const { sdk, log } = stubSdk();
  let up = true;
  const s = await serve({ env: ENV, sdk, fetch: async () => ({ ok: up }), healthWaitMs: 0, pfterm: "" });
  try {
    await s.call({ action: "unlock", code: ENV.SWARM_SANDBOX_CODE });
    const { name } = (await s.call({ action: "create", keep: true })).json;
    await s.call({ action: "stop", name });
    up = false;
    assert.equal((await s.call({ action: "resume", name })).status, 502);
    assert.ok(!log.some((l) => l[0] === "delete"));
    assert.equal(log.filter((l) => l[0] === "stop").length, 2);
  } finally { s.close(); }
});

test("a cookie with broken percent-encoding is a locked 401, not a crash", async () => {
  const s = await serve({ env: ENV, ...stubSdk() });
  try {
    s.setCookie("swarm_sbx=%");
    const r = await s.call({ action: "create" });
    assert.equal(r.status, 401); assert.match(r.json.error, /locked/);
  } finally { s.close(); }
});
