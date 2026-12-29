/*
 * Hands the page its pairing with the built-in bridge. The main process only
 * answers for the app's own origin, so any other page shown in the window
 * (the OpenRouter sign-in, briefly) gets nothing.
 */
const { contextBridge, ipcRenderer } = require("electron");

const native = ipcRenderer.sendSync("swarm:native");
if (native) contextBridge.exposeInMainWorld("swarmNative", Object.freeze({
  ...native,
  notify: ({ kind, title, body } = {}) => ipcRenderer.send("swarm:notify", { kind: String(kind), title: String(title), body: String(body || "") }),
  setBusy: ({ active, waiting, agents, cost, unknown } = {}) => ipcRenderer.send("swarm:busy", { active: !!active, waiting: Number(waiting) || 0, agents: Number(agents) || 0, cost: Number(cost) || 0, unknown: !!unknown }),
  // Menu commands and opened files. One listener; asking for it tells the shell the page is ready.
  onCommand: (fn) => {
    ipcRenderer.removeAllListeners("swarm:command");
    ipcRenderer.on("swarm:command", (_e, cmd) => fn(cmd));
    ipcRenderer.send("swarm:ready");
  }
}));
