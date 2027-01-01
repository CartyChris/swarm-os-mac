import { start, demo, shot, errors } from "./lib.mjs";
const L = await start(), only = process.env.ONLY ? new RegExp(process.env.ONLY) : null, W = { phone: { width: 390, height: 844 }, desk: { width: 1440, height: 900 } };
const views = process.env.VIEWS?.split(",") || ["orchestrator", "board", "swarm", "tasks", "dod", "router", "artifacts", "memory", "activity", "usage", "trace", "workflows", "providers", "studio"];
const SWARM_REPLAY = process.env.NEW !== "0";
const light = process.env.LIGHT || "frost";
for (const dev of ["phone", "desk"]) for (const mode of ["dark", "light"]) {
  const p = await L.open({ viewport: W[dev], deviceScaleFactor: 1, hasTouch: dev === "phone", isMobile: dev === "phone" });
  await p.evaluate((l) => { if (l) SWARM.applySkin(SWARM.themeSkin(l), false); SWARM.render(); }, mode === "light" ? light : "");
  const snap = async (n, o) => { const name = `${dev}-${mode}-${n}`; if (!only || only.test(name)) { await p.waitForTimeout(150); await shot(p, name, o); } };
  await p.evaluate(() => { SWARM.state.layout = "simple"; SWARM.render(); }); await snap("empty");
  await p.evaluate(demo, { live: true }); await p.evaluate(() => { SWARM.state.layout = "simple"; SWARM.render(); }); await snap("live");
  await p.evaluate(() => { SWARM.state.stripOpen = true; SWARM.render(); }); await snap("live-open"); await p.evaluate(() => { SWARM.state.stripOpen = false; });
  await p.evaluate(demo, { live: false }); await snap("done");
  await p.evaluate(async () => { const S = SWARM.state, sw = S.swarms[0], sid = S.currentSessionId; sw.agents[8].needs = [1, 6, 7].map((i) => ({ name: "x", agentId: "agent_" + i })); sw.fixes = [{ round: 1, open: ["The conflict screen fits a 390 px phone", "queue.html: start is not defined"], result: "fixed" }]; sw.dod.criteria.forEach((c) => { c.status = "met"; });
    const a = await SWARM.addArtifact({ name: "queue.html", language: "html", content: "<!doctype html><html><body><h1>Queue</h1><p>Three edits wait to be sent.</p></body></html>", sessionId: sid, swarmId: sw.id }); const b = await SWARM.addArtifact({ name: "sync.json", language: "json", content: "{a:1}", sessionId: sid, swarmId: sw.id }); await SWARM.artifactCheck(a); await SWARM.artifactCheck(b); const m = S.sessions[0].messages.at(-1); m.artifactIds = [a.id, b.id]; m.dod = sw.dod; SWARM.render(); });
  await snap("fixed");
  await p.evaluate(() => { const b = document.querySelector('[data-dock-open="sync.json"]'); b.click(); }); await p.waitForTimeout(300); await snap("dock-json"); await p.evaluate(() => document.querySelector('[data-dock-open="queue.html"]')?.click()); await p.waitForTimeout(500); await snap("dock-html"); await p.evaluate(() => document.querySelector('[data-dock="close"]')?.click());
  if (SWARM_REPLAY) { await p.evaluate(() => { SWARM.state.layout = "advanced"; SWARM.state.view = "board"; SWARM.state.boardMode = "kanban"; SWARM.render(); }); await p.click('[data-action="replay-open"]'); await p.click("#replayPlay"); await p.evaluate(() => { const s = document.querySelector("#replayAt"); s.value = 450; s.dispatchEvent(new Event("input", { bubbles: true })); }); await snap("replay"); await p.evaluate(() => { SWARM.state.boardMode = "nodes"; SWARM.render(); }); await snap("replay-graph"); await p.evaluate(() => { document.querySelector('[data-action="replay-close"]').click(); SWARM.state.layout = "simple"; SWARM.render(); }); }
  await p.evaluate(demo, { live: true });
  for (const v of views) { await p.evaluate((v) => { SWARM.state.layout = "advanced"; SWARM.state.view = v; SWARM.render(); }, v); await snap(v); }
  await p.evaluate(() => { SWARM.state.view = "board"; SWARM.state.boardMode = "nodes"; SWARM.render(); }); await snap("graph");
  await p.evaluate(() => { SWARM.state.view = "providers"; SWARM.render(); const h = [...document.querySelectorAll("h3")].find((x) => x.textContent === "Run controls"); h?.scrollIntoView(); }); await snap("controls");
  await p.evaluate(() => { SWARM.state.view = "dod"; SWARM.render(); const h = [...document.querySelectorAll("h3")].find((x) => x.textContent === "How this is enforced"); h?.scrollIntoView(); }); await snap("enforced");
  await p.context().close();
}
console.log("@@ERR " + JSON.stringify(errors)); await L.stop();
