import { start, demo, errors } from "./lib.mjs"; import { pace } from "../test/pace.mjs";
const med = (a) => a.slice().sort((x, y) => x - y)[a.length >> 1], r = {};
const L = await start();
{ const t = []; for (let i = 0; i < 7; i++) { const ctx = await L.browser.newContext({ serviceWorkers: "block" }); await ctx.route((u) => u.hostname !== "127.0.0.1", (x) => x.abort()); const p = await ctx.newPage(); await p.addInitScript(() => { const iv = setInterval(() => { if (window.SWARM?.state.ready) { window.__ready = performance.now(); clearInterval(iv); } }, 1); }); await p.goto(L.base + "/"); await p.waitForFunction(() => window.__ready); t.push(await p.evaluate(() => window.__ready)); await ctx.close(); } r.start_ms = med(t); }
{ const t = [], k = []; for (let i = 0; i < 5; i++) { const ctx = await L.browser.newContext({ serviceWorkers: "block" }); const p = await ctx.newPage(); let bytes = 0; p.on("response", async (x) => { if (!x.url().includes("127.0.0.1")) bytes += Number(x.headers()["content-length"] || 0); }); await p.addInitScript(() => { const iv = setInterval(() => { if (window.SWARM?.state.ready) { window.__ready = performance.now(); clearInterval(iv); } }, 1); }); await p.goto(L.base + "/"); await p.waitForFunction(() => window.__ready); t.push(await p.evaluate(() => window.__ready)); k.push(bytes); await ctx.close(); } r.start_online_ms = med(t); r.outside_kb = Math.round(med(k) / 1024); }
const p = await L.open(); r.pace = await pace(p);
const time = (n = 9) => p.evaluate((n) => { const a = []; for (let i = 0; i < n; i++) { const t = performance.now(); SWARM.render(); document.body.offsetHeight; a.push(performance.now() - t); } return a.sort((x, y) => x - y)[n >> 1]; }, n);
await p.evaluate(demo, { agents: 6, live: false, messages: 150 }); for (const l of ["simple", "advanced"]) { await p.evaluate((l) => { SWARM.state.layout = l; SWARM.state.view = "orchestrator"; SWARM.render(); }, l); r["chat300_" + l] = await time(); }
for (const n of [12, 48]) { await p.evaluate(demo, { agents: n, live: true, messages: 3 });
  await p.evaluate(() => { SWARM.state.layout = "simple"; SWARM.render(); }); r[`simple_${n}_agents`] = await time();
  await p.evaluate(() => { SWARM.state.layout = "advanced"; });
  for (const v of ["swarm", "tasks", "dod", "activity"]) { await p.evaluate((v) => { SWARM.state.view = v; SWARM.render(); }, v); r[`${v}_${n}_agents`] = await time(); }
  for (const m of ["kanban", "nodes", "table"]) { await p.evaluate((m) => { SWARM.state.view = "board"; SWARM.state.boardMode = m; SWARM.render(); }, m); r[`board_${m}_${n}_agents`] = await time(); }
}
r.heap_mb = await p.evaluate(() => Math.round(performance.memory.usedJSHeapSize / 1048576));
for (const k in r) console.log("@@PERF " + k + " " + Number(r[k]).toFixed(1)); console.log("@@ERR " + JSON.stringify(errors)); await L.stop();
