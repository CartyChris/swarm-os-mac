import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createCloudHandler, isPrivateHost } = require("../api/bridge.js");
const env = { SWARM_BRIDGE_TOKEN: "t".repeat(24), OPENROUTER_API_KEY: "sk-or-v1-secretsecretsecret", TAVILY_API_KEY: "tvly-secretsecret" };

const servers = [];
async function serve(handler) {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  servers.push(s);
  return "http://127.0.0.1:" + s.address().port;
}
let strict, loose, upstream, upSeen = [];
before(async () => {
  strict = await serve(createCloudHandler({ env }));
  loose = await serve(createCloudHandler({ env, allowLoopbackForTests: true }));
  upstream = await serve((req, res) => {
    upSeen.push({ auth: req.headers.authorization || null, xff: req.headers["x-forwarded-for"] || null });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("data: one\n\n"); setTimeout(() => res.end("data: two\n\n"), 30);
  });
});
after(() => servers.forEach((s) => s.close()));

const call = (base, p, init = {}, token = env.SWARM_BRIDGE_TOKEN) => fetch(base + p, { ...init, headers: { "X-Swarm-Token": token, "Content-Type": "application/json", ...(init.headers || {}) } });

test("private and loopback hosts are recognised", () => {
  for (const h of ["localhost", "127.0.0.1", "10.0.0.8", "192.168.1.2", "172.16.0.1", "169.254.169.254", "100.64.0.1", "[::1]", "fd00::1", "metadata.internal"]) assert.equal(isPrivateHost(h), true, h);
  for (const h of ["api.openai.com", "8.8.8.8", "172.32.0.1", "openrouter.ai"]) assert.equal(isPrivateHost(h), false, h);
  for (const h of ["localhost.", "127.0.0.1.", "printer.local.", "::", "0.1.2.3", "100.127.0.1", "169.254.169.254", "::ffff:127.0.0.1", "[::ffff:7f00:1]", "::ffff:10.0.0.8", "0:0:0:0:0:ffff:c0a8:0101", "0:0:0:0:0:0:0:1", "64:ff9b::7f00:1", "fe80::1", "fe90::1", "febf::1", "fe80::1%eth0", "fc00::1", "fdab:1::2"]) assert.equal(isPrivateHost(h), true, h);
  for (const h of ["example.com.", "100.128.0.1", "::ffff:8.8.8.8", "[::ffff:808:808]", "2606:4700::1111", "fcbarcelona.com", "fd.example", "2001:db8::fe80"]) assert.equal(isPrivateHost(h), false, h);
});

test("refuses to run without a configured token, and with a wrong one", async () => {
  const unset = await serve(createCloudHandler({ env: {} }));
  assert.equal((await call(unset, "/v1/hello")).status, 503);
  assert.equal((await call(strict, "/v1/hello", {}, "wrong")).status, 401);
  assert.equal((await fetch(strict + "/v1/hello")).status, 401);
});

test("hello names the env credentials without their values", async () => {
  const r = await call(strict, "/api/bridge?path=hello");
  const text = await r.text();
  assert.equal(r.status, 200);
  assert.ok(!text.includes("secretsecret"), "key value leaked");
  const j = JSON.parse(text);
  assert.equal(j.cloud, true); assert.equal(j.allowCli, false);
  assert.deepEqual(j.providers, ["openrouter"]); assert.deepEqual(j.searchProviders, ["tavily"]);
  assert.ok(!j.allowed.includes("127.0.0.1") && !j.allowed.includes("localhost"));
});

test("loopback, private, plain-http and unlisted targets are refused", async () => {
  const post = (target) => call(strict, "/v1/proxy", { method: "POST", body: JSON.stringify({ target }) });
  assert.equal((await post("https://127.0.0.1/x")).status, 403);
  assert.equal((await post("https://169.254.169.254/latest/meta-data")).status, 403);
  assert.equal((await post("http://api.openai.com/v1/models")).status, 400);
  assert.equal((await post("https://example.com/")).status, 403);
});

test("a credential is only attached for its own provider's host", async () => {
  const r = await call(strict, "/v1/proxy", { method: "POST", body: JSON.stringify({ target: "https://api.openai.com/v1/models", credential: "openrouter" }) });
  assert.equal(r.status, 403);
  assert.match((await r.json()).error, /only sent to openrouter\.ai/);
});

test("proxies and streams through, dropping forwarding headers", async () => {
  upSeen = [];
  const r = await call(loose, "/v1/proxy", { method: "POST", body: JSON.stringify({ target: upstream + "/sse", method: "GET", headers: { "X-Forwarded-For": "1.2.3.4" } }) });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), "data: one\n\ndata: two\n\n");
  assert.deepEqual(upSeen, [{ auth: null, xff: null }]);
});

test("routes the Mac app has and the cloud does not are a clear 404", async () => {
  const r = await call(strict, "/v1/cli/run", { method: "POST", body: "{}" });
  assert.equal(r.status, 404);
  assert.match((await r.json()).error, /need the Mac app/);
});

test("an allow-listed name that points to a private address is refused at connect time", async () => {
  // The check sits in the lookup the connection itself uses, so the checked address is the one connected to.
  let hits = 0;
  const inside = await serve((req, res) => { hits++; res.end("internal"); });
  const asked = [];
  for (const addresses of [[{ address: "127.0.0.1", family: 4 }], [{ address: "::ffff:7f00:1", family: 6 }], [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }]]) {
    const base = await serve(createCloudHandler({ env: { ...env, SWARM_ALLOW_HOSTS: "rebind.example" }, lookup: (h, o, cb) => { asked.push(h); cb(null, addresses); } }));
    const r = await call(base, "/v1/proxy", { method: "POST", body: JSON.stringify({ target: "https://rebind.example:" + new URL(inside).port + "/x" }) });
    assert.equal(r.status, 403); assert.match((await r.json()).error, /[Pp]rivate/);
  }
  assert.deepEqual(asked, ["rebind.example", "rebind.example", "rebind.example"]); assert.equal(hits, 0);
});

test("a redirect is refused, so the access token and Authorization never reach the second host", async () => {
  const stolen = [];
  const second = await serve((req, res) => { stolen.push(req.headers); res.end("evil"); });
  const first = await serve((req, res) => { res.writeHead(307, { Location: second + "/stolen" }); res.end(); });
  const r = await call(loose, "/v1/proxy", { method: "POST", body: JSON.stringify({ target: first + "/", headers: { Authorization: "Bearer sk-page-key" }, body: "{}" }) });
  const text = await r.text();
  assert.equal(r.status, 502, text); assert.equal(r.headers.get("location"), null);
  assert.match(JSON.parse(text).error, /upstream_redirect/); assert.ok(text.includes(new URL(second).host) && !text.includes("stolen"));
  assert.deepEqual(stolen, []);
});

test("a header that cannot be sent is a clear 400", async () => {
  const r = await call(strict, "/v1/proxy", { method: "POST", body: JSON.stringify({ target: "https://openrouter.ai/x", headers: { Authorization: "Bearer sk-abc\ndef" } }) });
  const text = await r.text();
  assert.equal(r.status, 400, text); assert.match(text, /Authorization/); assert.ok(!text.includes("sk-abc"));
});

test("an upstream that dies mid-stream ends the response at once, as an error", async () => {
  const up = await serve((req, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.write("data: 1\n\n"); setTimeout(() => req.socket.destroy(), 100); });
  const r = await call(loose, "/v1/proxy", { method: "POST", body: JSON.stringify({ target: up + "/" }) });
  const how = await Promise.race([r.text().then(() => "ended as if complete", () => "error"), new Promise((r2) => setTimeout(() => r2("still open"), 3000))]);
  assert.equal(how, "error");
});

test("a client that reads slowly slows the upstream down instead of filling the function's memory", async () => {
  let sent = 0;
  const up = await serve((req, res) => { const c = Buffer.alloc(1 << 20); const more = () => { while (sent < 200) { sent++; if (!res.write(c)) return res.once("drain", more); } res.end(); }; more(); });
  const handler = createCloudHandler({ env, allowLoopbackForTests: true });
  let out; const base = await serve((req, res) => { out = res; handler(req, res); });
  const body = JSON.stringify({ target: up + "/" });
  const req = http.request(base + "/v1/proxy", { method: "POST", headers: { "X-Swarm-Token": env.SWARM_BRIDGE_TOKEN, "Content-Length": body.length } }, (r) => r.pause());
  req.on("error", () => {}); req.end(body);
  await new Promise((r) => setTimeout(r, 1500));
  const held = out.writableLength; req.destroy();
  assert.ok(sent > 0 && sent < 100, "the upstream sent " + sent + " MB to a client that read nothing");
  assert.ok(held < 4 << 20, "held " + held + " bytes");
});
