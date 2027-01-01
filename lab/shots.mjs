import { start, demo, shot, errors } from "./lib.mjs";
const L = await start(), only = process.env.ONLY ? new RegExp(process.env.ONLY) : null, W = { phone: { width: 390, height: 844 }, desk: { width: 1440, height: 900 } };
const views = process.env.VIEWS?.split(",") || ["orchestrator", "board", "swarm", "tasks", "dod", "router", "artifacts", "memory", "activity", "usage", "trace", "workflows", "providers", "studio"];
const light = process.env.LIGHT || "frost";
for (const dev of ["phone", "desk"]) for (const mode of ["dark", "light"]) {
  const p = await L.open({ viewport: W[dev], deviceScaleFactor: 1, hasTouch: dev === "phone", isMobile: dev === "phone" });
  await p.evaluate((l) => { if (l) SWARM.applySkin(SWARM.themeSkin(l), false); SWARM.render(); }, mode === "light" ? light : "");
  const snap = async (n, o) => { const name = `${dev}-${mode}-${n}`; if (!only || only.test(name)) { await p.waitForTimeout(150); await shot(p, name, o); } };
  await p.evaluate(() => { SWARM.state.layout = "simple"; SWARM.render(); }); await snap("empty");
  await p.evaluate(demo, { live: true }); await p.evaluate(() => { SWARM.state.layout = "simple"; SWARM.render(); }); await snap("live");
  await p.evaluate(demo, { live: false }); await snap("done");
  await p.evaluate(demo, { live: true });
  for (const v of views) { await p.evaluate((v) => { SWARM.state.layout = "advanced"; SWARM.state.view = v; SWARM.render(); }, v); await snap(v); }
  await p.evaluate(() => { SWARM.state.view = "board"; SWARM.state.boardMode = "nodes"; SWARM.render(); }); await snap("graph");
  await p.context().close();
}
console.log("@@ERR " + JSON.stringify(errors)); await L.stop();
