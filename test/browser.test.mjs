/*
 * The agent browser, against a real Chrome: the bridge launches it with its
 * own profile, an agent reads the page as numbered elements, clicks and types
 * by number, and private addresses stay blocked unless allowed — redirects
 * included. Skips if no Chrome is installed.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { startBridge, findChrome, resolveCdpUrl } from "../bridge/swarm-bridge.mjs";
import { AgentBrowser, isPrivateHost } from "../bridge/agent-browser.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "swarm-browser-test-"));
const home = path.join(tmp, "home");
fs.mkdirSync(home, { recursive: true });
const env = { PATH: process.env.PATH, HOME: home, CHROME_PATH: process.env.CHROME_PATH || "" };
const CHROME = findChrome(env, () => null) || findChrome({ ...env, CHROME_PATH: "" }, (b) => { try { return fs.realpathSync("/usr/bin/" + b); } catch { return null; } });

const PAGE = `<!doctype html><html><head><title>Agent test</title></head><body>
<h1>Hello agent</h1>
<p id="out">nothing yet</p>
<button onclick="document.getElementById('out').textContent='clicked!'">Press me</button>
<form onsubmit="event.preventDefault(); document.getElementById('out').textContent='searched: ' + this.q.value">
  <label for="q">Search</label><input id="q" name="q" placeholder="type here">
</form>
<a href="/two">Second page</a>
<div style="height:3000px"></div><p>bottom</p>
</body></html>`;
for (const k of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"]) delete process.env[k];   // Chrome would send WebSockets there
let server, port, on, off, inner, innerPort;
/* Answers a WebSocket handshake and notes who got through. */
const wsHits = [], sockets = (name, s) => s.on("upgrade", (q, k) => { wsHits.push(name + " " + q.url); k.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + crypto.createHash("sha1").update(q.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64") + "\r\n\r\n"); });
const SOCKETS = (p, q) => `<title>Sockets</title><p id="o"></p><script>const say=(n)=>(x)=>{o.textContent+=n+" "+x+"; "}, W="const w=new WebSocket(U);w.onopen=()=>P('open');w.onerror=()=>P('refused')";
for (const [n, u] of [["literal","ws://127.0.0.1:${q}/page"],["name","ws://inside.test:${q}/name"],["public","ws://public.test:${p}/public"]]) new Function("U","P",W)(u, say(n));
const k=new Worker(URL.createObjectURL(new Blob(["const U='ws://127.0.0.1:${q}/worker',P=postMessage.bind(self);"+W]))); k.onmessage=(e)=>say("worker")(e.data)</script>`;
const OPENER = (p) => `<title>Opener</title><p id="o">quiet</p>
<a target="_blank" href="http://127.0.0.1:${p}/secret?link">private link</a><a target="_blank" href="http://inside.test:${p}/secret?name">private name</a><a target="_blank" href="http://public.test:${p}/redirect2">redirected</a>
<button onclick="window.open('http://127.0.0.1:${p}/secret?noopener','_blank','noopener')">no opener</button><button onclick="const w=window.open('about:blank');w.location='http://127.0.0.1:${p}/secret?blank'">blank first</button>
<button onclick="written()">written</button>
<form target="_blank" method="post" action="http://127.0.0.1:${p}/secret?form"><button>post it</button></form><a target="_blank" href="http://public.test:${p}/two">public link</a><script>function written(){const w=window.open("");w.document.write('<img src="http://127.0.0.1:${p}/secret?written"><script>fetch("http://127.0.0.1:${p}/secret?fetched",{mode:"no-cors"}).then(()=>"reached",()=>"refused").then((x)=>{opener.document.getElementById("o").textContent=x})<'+'/script>');w.document.close()}</script>`;
const secretHits = [];
const WITH_FETCH = (p) => `<title>Fetcher</title><p id="o">waiting</p><img src="http://127.0.0.1:${p}/secret?img"><iframe src="http://127.0.0.1:${p}/secret?frame"></iframe>
<iframe src="http://other.test:${p}/inner"></iframe><script>fetch("http://127.0.0.1:${p}/secret?fetch",{mode:"no-cors"}).then(()=>"reached",()=>"refused").then((x)=>{document.getElementById("o").textContent="fetch "+x})</script>`;
const DNS = { "public.test": "93.184.216.34", "other.test": "93.184.216.34", "inside.test": "10.1.2.3" };
before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/two") { res.writeHead(200, { "Content-Type": "text/html" }); return res.end("<title>Two</title><p>Page two</p>"); }
    if (req.url === "/redirect") { res.writeHead(302, { Location: "http://127.0.0.1:" + port + "/secret" }); return res.end(); }
    if (req.url === "/fetcher") { res.writeHead(200, { "Content-Type": "text/html" }); return res.end(WITH_FETCH(port)); }
    if (req.url === "/redirect2") { res.writeHead(302, { Location: "http://127.0.0.1:" + port + "/secret?redirected" }); return res.end(); }
    if (req.url === "/sockets") { res.writeHead(200, { "Content-Type": "text/html" }); return res.end(SOCKETS(port, innerPort)); }
    if (req.url === "/opener") { res.writeHead(200, { "Content-Type": "text/html" }); return res.end(OPENER(port)); }
    if (req.url === "/inner") { res.writeHead(200, { "Content-Type": "text/html" }); return res.end(`<script>fetch("http://127.0.0.1:${port}/secret?inner",{mode:"no-cors"}).catch(()=>{})</script>`); }
    if (req.url.startsWith("/secret?")) secretHits.push(req.url);
    if (req.url.startsWith("/secret")) { res.writeHead(200, { "Content-Type": "text/html" }); return res.end("<title>Secret</title>router admin"); }
    res.writeHead(200, { "Content-Type": "text/html" }); res.end(PAGE);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port; sockets("public", server);
  inner = http.createServer((q, s) => s.end("router")); sockets("private", inner); await new Promise((r) => inner.listen(0, "127.0.0.1", r)); innerPort = inner.address().port;
  off = await startBridge({ port: 0, token: "browser-test-token", home, env, quiet: true });
  // "public.test" resolves to this machine inside the test browser only, so a
  // redirect from a public-looking host to 127.0.0.1 can be exercised offline.
  // The address check gets the same made-up names from browserLookup.
  on = await startBridge({ port: 0, token: "browser-test-token", home, env, quiet: true, allowBrowser: true, chromeArgs: ["--host-resolver-rules=MAP *.test 127.0.0.1",
    // Chrome sorts addresses by itself: only the first server counts as the internet, and its page as one that may ask for more.
    "--ip-address-space-overrides=127.0.0.1:" + port + "=public", "--unsafely-treat-insecure-origin-as-secure=http://public.test:" + port],
    browserLookup: async (h) => { if (!DNS[h]) throw new Error("ENOTFOUND"); return [{ address: DNS[h], family: 4 }]; } });
});
after(async () => { await on?.close(); await off?.close(); server?.close(); inner?.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });   // Chrome may still be writing its profile

const call = (b, body) => fetch(b.url + "/v1/browser", { method: "POST", headers: { "X-Swarm-Token": "browser-test-token", "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));
const act = (action, args) => call(on, { op: "act", action, args });

test("private-host check covers loopback, private ranges and local names", () => {
  for (const h of ["localhost", "127.0.0.1", "10.0.0.8", "192.168.1.1", "172.20.1.1", "169.254.1.1", "printer.local", "::1", "100.64.0.1"]) assert.equal(isPrivateHost(h), true, h);
  for (const h of ["example.com", "8.8.8.8", "172.32.0.1", "public.test"]) assert.equal(isPrivateHost(h), false, h);
  for (const h of ["localhost.", "127.0.0.1.", "printer.local.", "::", "0.1.2.3", "100.127.0.1", "169.254.169.254", "::ffff:127.0.0.1", "[::ffff:7f00:1]", "::ffff:10.0.0.8", "0:0:0:0:0:ffff:c0a8:0101", "0:0:0:0:0:0:0:1", "64:ff9b::7f00:1", "fe80::1", "fe90::1", "febf::1", "fe80::1%eth0", "fc00::1", "fdab:1::2"]) assert.equal(isPrivateHost(h), true, h);
  for (const h of ["example.com.", "100.128.0.1", "::ffff:8.8.8.8", "[::ffff:808:808]", "2606:4700::1111", "fcbarcelona.com", "fd.example", "2001:db8::fe80"]) assert.equal(isPrivateHost(h), false, h);
});

test("the agent browser is refused unless allowed", async () => {
  const r = await call(off, { op: "start" });
  assert.equal(r.status, 403);
  assert.match(r.error, /--allow-browser/);
});

test("headless Chrome: open, read numbered elements, click and type by number, scroll, go back", { skip: !CHROME && "no Chrome found" }, async () => {
  const s = await call(on, { op: "start", mode: "headless", allowLocal: true });
  assert.equal(s.status, 200, s.error);
  assert.equal(s.running, true);
  const o = await act("open", { url: "http://127.0.0.1:" + port + "/" });
  assert.equal(o.status, 200, o.error);
  assert.equal(o.result.title, "Agent test");
  const snap = (await act("snapshot")).result;
  assert.match(snap.text, /Hello agent/);
  const btn = snap.elements.find((e) => e.tag === "button" && /Press me/.test(e.name));
  const input = snap.elements.find((e) => e.tag === "input");
  const link = snap.elements.find((e) => e.tag === "a");
  assert.ok(btn && input && link, JSON.stringify(snap.elements));
  assert.equal(input.name, "Search", "an input is named by its label");
  await act("click", { index: btn.i });
  assert.match((await act("text")).result.text, /clicked!/);
  await act("type", { index: input.i, text: "swarm os", submit: true });
  assert.match((await act("text")).result.text, /searched: swarm os/);
  const sc = (await act("scroll", { direction: "down" })).result;
  assert.ok(sc.y > 0, "the page scrolled");
  const nav = (await act("click", { index: link.i })).result;
  assert.equal(nav.title, "Two");
  const back = (await act("back")).result;
  assert.equal(back.title, "Agent test");
  // The live view: a JPEG frame arrives through the long poll.
  const f = await call(on, { op: "frame", since: 0, waitMs: 4000 });
  assert.ok(f.seq > 0 && /^\/9j\//.test(f.data), "no screencast frame");
  const shot = (await act("screenshot")).result;
  assert.match(shot.image, /^\/9j\//);
});

test("local addresses are blocked unless allowed, redirects included", { skip: !CHROME && "no Chrome found" }, async () => {
  const s = await call(on, { op: "start", mode: "headless", allowLocal: false });
  assert.equal(s.status, 200, s.error);
  const direct = await act("open", { url: "http://127.0.0.1:" + port + "/secret" });
  assert.equal(direct.status, 500);
  assert.match(direct.error, /blocked/i);
  const redirected = await act("open", { url: "http://public.test:" + port + "/redirect" });
  assert.equal(redirected.status, 500, "a redirect to 127.0.0.1 must not load: " + JSON.stringify(redirected));
  assert.match(redirected.error, /Blocked/);
  const txt = (await act("text")).result.text;
  assert.ok(!/router admin/.test(txt), "the private page's content reached the agent");
  assert.match((await act("open", { url: "file:///etc/passwd" })).error, /Only http and https/);
});

test("names are looked up first: one that points to a private address, or to nothing, is not opened", async () => {
  const b = new AgentBrowser({ lookup: async (h) => { if (h === "gone.test") throw new Error("ENOTFOUND"); return h === "mixed.test" ? [{ address: "93.184.216.34" }, { address: "::ffff:7f00:1" }] : [{ address: DNS[h] }]; } });
  await b._checkAddress("public.test");
  await assert.rejects(b._checkAddress("inside.test"), /inside\.test points to a private address/);
  await assert.rejects(b._checkAddress("mixed.test"), /private address/);
  await assert.rejects(b._checkAddress("gone.test"), /could not be looked up/);
  b.allowLocal = true; await b._checkAddress("inside.test");
});

test("a public page cannot reach private addresses with fetch, images or frames either", { skip: !CHROME && "no Chrome found" }, async () => {
  assert.equal((await call(on, { op: "start", mode: "headless", allowLocal: false })).status, 200);
  const inside = await act("open", { url: "http://inside.test:" + port + "/secret" });
  assert.equal(inside.status, 500); assert.match(inside.error, /private address/);
  const o = await act("open", { url: "http://public.test:" + port + "/fetcher" });
  assert.equal(o.status, 200, o.error);
  await new Promise((r) => setTimeout(r, 500));
  assert.match((await act("text")).result.text, /fetch refused/);
  assert.deepEqual(secretHits, []);
});

test("a public page cannot reach private addresses with a WebSocket, from the page or a worker; public ones still work", { skip: !CHROME && "no Chrome found" }, async () => {
  const look = async (allowLocal) => {
    assert.equal((await call(on, { op: "start", mode: "headless", allowLocal })).status, 200); wsHits.length = 0;
    assert.equal((await act("open", { url: "http://public.test:" + port + "/sockets" })).status, 200);
    let t = ""; for (let i = 0; i < 50 && t.split(";").length < 5; i++) { await new Promise((r) => setTimeout(r, 100)); t = (await act("text")).result.text; }
    return { said: t.trim().split(/;\s*/).filter(Boolean).sort(), hits: [...wsHits].sort() };
  };
  assert.deepEqual(await look(false), { said: ["literal refused", "name refused", "public open", "worker refused"], hits: ["public /public"] });
  // The same page with local addresses allowed: the sockets really were there to be reached.
  assert.deepEqual(await look(true), { said: ["literal open", "name open", "public open", "worker open"], hits: ["private /name", "private /page", "private /worker", "public /public"] });
  assert.deepEqual((await look(false)).hits, ["public /public"], "switched off again");
});

test("a new tab cannot reach private addresses either, and a public one opens where the agent looks", { skip: !CHROME && "no Chrome found" }, async () => {
  assert.equal((await call(on, { op: "start", mode: "headless", allowLocal: false })).status, 200); secretHits.length = 0;
  const press = async (name) => { await act("open", { url: "http://public.test:" + port + "/opener" }); const e = (await act("snapshot")).result.elements.find((x) => x.name === name); assert.ok(e, name); await act("click", { index: e.i }); await new Promise((r) => setTimeout(r, 300)); return (await act("info")).result.title; };
  for (const name of ["private link", "private name", "no opener", "blank first", "post it"]) assert.equal(await press(name), "Opener", name);
  assert.equal(await press("written"), "Opener"); assert.match((await act("text")).result.text, /^refused/);
  assert.notEqual(await press("redirected"), "Secret");
  assert.deepEqual(secretHits, []);
  assert.equal(await press("public link"), "Two");
  assert.equal((await act("back")).result.title, "Opener");
});

test("a remote CDP endpoint (http /json/version) connects the same way; stop closes it", { skip: !CHROME && "no Chrome found" }, async () => {
  // Use the bridge-launched Chrome as the "remote" browser.
  const { launchChrome } = await import("../bridge/swarm-bridge.mjs");
  const remote = await launchChrome({ executable: CHROME, headless: true, profileDir: path.join(tmp, "remote-profile") });
  try {
    const httpUrl = "http://127.0.0.1:" + new URL(remote.wsUrl).port;
    const ws = await resolveCdpUrl(httpUrl);
    assert.match(ws, /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\//);
    const b = await AgentBrowser.connect(ws, { allowLocal: true });
    const info = await b.open("http://127.0.0.1:" + port + "/two");
    assert.equal(info.title, "Two");
    await b.close();
    const viaBridge = await call(on, { op: "start", cdpUrl: httpUrl, allowLocal: true });
    assert.equal(viaBridge.mode, "remote");
    assert.equal((await act("open", { url: "http://127.0.0.1:" + port + "/" })).result.title, "Agent test");
    assert.equal((await call(on, { op: "stop" })).stopped, true);
    assert.equal((await act("info")).status, 409);
  } finally {
    const gone = remote.proc.exitCode !== null || remote.proc.signalCode !== null ? null : new Promise((r) => remote.proc.once("exit", r));
    try { remote.proc.kill("SIGKILL"); } catch { /* gone */ }
    await gone;   // its profile is deleted with the test folder
  }
});
