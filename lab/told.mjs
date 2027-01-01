import { start, demo, shot, errors } from "./lib.mjs";
const L = await start();
for (const [dev, v] of [["phone", { width: 390, height: 844 }], ["desk", { width: 1280, height: 800 }]]) for (const l of ["", "frost"]) {
  const p = await L.open({ viewport: v, deviceScaleFactor: 1, hasTouch: dev === "phone", isMobile: dev === "phone" });
  await p.evaluate((l) => { if (l) SWARM.applySkin(SWARM.themeSkin(l), false); }, l); await p.evaluate(demo, { live: true });
  await p.evaluate(() => { const S = SWARM.state, sid = S.currentSessionId; S.layout = "simple"; SWARM.RUN.active = true; SWARM.RUN.tell = () => {}; SWARM.RUN.sid = sid; const m = SWARM.currentSession().messages.at(-1); m.added = [{ id: "a", text: "Keep the edits of the last seven days when the phone is offline", read: true }, { id: "b", text: "And name it Field Sync", read: false }]; SWARM.CHATX.queue.push({ id: "q1", sid, text: "Write the manual in Spanish as well, please, with pictures", attachments: [] }); SWARM.render(); });
  await p.waitForTimeout(300); await shot(p, `${dev}-${l ? "light" : "dark"}-told`); await p.context().close();
}
console.log("@@ERR " + JSON.stringify(errors)); await L.stop();
